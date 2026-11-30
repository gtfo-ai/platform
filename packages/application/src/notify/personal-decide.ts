/**
 * **Who is told, about what, once** — the personal-notification decision (BD-036 decision 2 and
 * its 2026-11-30 amendment items 1–2, TD-039 decision 5 and amendment A, S-31.5).
 *
 * One function decides, {@link decidePersonalNotifications}, and it has two callers:
 *
 *  - the `notify.personal` handler at TD-005 priority **220** (the notify band), for the four
 *    events amendment A names — `task.escalated`, `task.question.asked`,
 *    `task.approval.requested`, and `task.stage.entered` for the `qa` stage (`qa_waiting`) or for
 *    `ready_for_merge` on a project where a person merges (`ready_to_merge`);
 *  - the `deadline.sweep` job for `reminder`, which has no event (`pipeline/reminders.ts`), in a
 *    transaction of its own **before** the reminder's count.
 *
 * ## The rule, in the order it is asked
 *
 *  1. **The recipient is the task's owner at the cause** (TD-031's `owner_user_id`). A task nobody
 *     owns tells nobody personally; a maintainer who could decide the task's approval is not told
 *     either (Q137, closed by the owner).
 *  2. **Never the person who caused it.** A person who moved their own task into QA does not need
 *     to be told that it is in QA.
 *  3. **One row per channel the person enabled for the class** — a live `notification` channel
 *     (retired ones excluded), on unless `notification_preferences` says off for that class and
 *     provider. Unique on `(user_id, channel_id, cause_key, class)`, so a redelivered event and a
 *     retried sweep write nothing new; `cause_key` is `event:<position>`, or for a reminder
 *     `reminder:<reminderCauseId(aggregate, id, ordinal)>` — so the n-th reminder of an approval is a
 *     row of its own.
 *
 * Each row this call inserted is enqueued as one `notify_personal` duty **after the commit**, so
 * one channel's outage never delays another. A crash between the commit and the enqueue loses no
 * row: the recovery pass's `personal_notification` row finds it (`recovery/personal-notification.ts`).
 *
 * **Quiet hours** (S-31.6, TD-039 amendment B): when the decision's moment falls inside the
 * person's window — read in their own zone, or the organisation's (`TZ`) when they set none — every
 * row gets `held_until` = the window's next end (`quiet-hours.ts`), **whatever the class**
 * (`escalation` included), and its `notify_personal` job is enqueued with `startAfter = held_until`.
 * A stored window that can no longer be read (a zone this runtime's ICU dropped) never throws here —
 * a throw in the cause's transaction would dead-letter the event and escalate the task over a
 * notification — it falls back to the organisation's zone, or holds nothing, and logs.
 *
 * **What the decision does not ask**: whether the person can see the project (BD-035's 2026-11-30
 * amendment: owning the task is the grant), and whether they have an address on the channel (the
 * send asks, and records `skipped` with the reason, so the person's settings can say why).
 *
 * **Every other event is never personal** (the amendment's item 1): started, returned, completed,
 * cancelled, budget and maintenance messages. In particular this is not `decideNotification`: that
 * maps `task.merge.attempted` and the job-escalation path's `notify` duty onto the project
 * channel's `escalation` class, and neither is a `task.escalated`.
 */
import type { DomainEvent, Id, IsoDateTime, PersonalNotificationClass } from '@platform/contracts';
import { QA_STAGE_ID } from '@platform/domain';
import type { EventHandler, HandlerContext } from '../events/handler.js';
import type { OutboundJobData, PersonalNotificationData } from '../pipeline/jobs.js';
import type { ProjectSettingsPort } from '../pipeline/settings.js';
import type { PipelineStore } from '../pipeline/store.js';
import type { Jobs } from '../ports/jobs.js';
import { JOB_QUEUES } from '../ports/jobs.js';
import type { Logger } from '../ports/logger.js';
import { silentLogger } from '../ports/logger.js';
import type { Transaction } from '../ports/transaction.js';
import type { NewPersonalNotification, PersonalNotificationOptions } from './personal-ports.js';
import { heldUntilForStoredWindow } from './quiet-hours.js';

/** TD-005's notify band; technical/02 puts the personal consumer beside the chat one at 220. */
export const PERSONAL_NOTIFY_PRIORITY = 220;

/** The stage a `ready_to_merge` is raised for (TD-039 amendment A). */
export const READY_FOR_MERGE_STAGE = 'ready_for_merge';

/** Exactly the events that may raise a personal notification; `consumption.ts` says so too. */
export const PERSONAL_NOTIFIED_EVENT_TYPES = [
  'task.escalated',
  'task.question.asked',
  'task.approval.requested',
  'task.stage.entered',
] as const satisfies readonly DomainEvent['type'][];

/** One `notify_personal` per row, on `pipeline.outbound`; `startAfter` a held row's `held_until`. */
export const enqueuePersonalNotification = async (
  jobs: Jobs,
  data: PersonalNotificationData,
  startAfter?: IsoDateTime | null,
): Promise<void> => {
  await jobs.enqueue<OutboundJobData>({
    queue: JOB_QUEUES.pipelineOutbound,
    data,
    ...(startAfter === undefined || startAfter === null
      ? {}
      : { startAfter: new Date(startAfter) }),
  });
};

/** What one cause is: the task, the class, its key, and who caused it (`null`: the platform). */
export interface PersonalCause {
  readonly taskId: Id;
  readonly notificationClass: PersonalNotificationClass;
  readonly causeKey: string;
  readonly actorUserId: Id | null;
}

/** The `cause_key` of an event-caused row. */
export const eventCauseKey = (position: number): string => `event:${String(position)}`;

/** The `cause_key` of a reminder: `reminderCauseId`'s name-derived id. */
export const reminderCauseKey = (reminderCauseId: string): string => `reminder:${reminderCauseId}`;

/** The position an `event:<position>` key names, or `null` for a reminder's key. */
export const eventPositionOf = (causeKey: string): number | null => {
  const match = /^event:(\d{1,18})$/.exec(causeKey);
  return match === null ? null : Number(match[1]);
};

/** One row the decision inserted, and until when the person's quiet window holds it. */
export interface DecidedPersonalNotification {
  readonly id: Id;
  /** `startAfter` for its `notify_personal` job; `null` sends now. */
  readonly heldUntil: IsoDateTime | null;
}

/**
 * Decides, inside the caller's transaction, and answers the rows **this call** inserted. Nothing is
 * enqueued here: the caller does that after its commit, each with `startAfter = heldUntil`.
 */
export const decidePersonalNotifications = async (
  options: {
    readonly personal: Pick<PersonalNotificationOptions, 'store'>;
    readonly store: Pick<PipelineStore, 'tasks'>;
    readonly ids: { next(): Id };
    readonly clock: { now(): string };
    /** The organisation's IANA zone (`TZ`, Q38) — a quiet window with no zone of its own is read in it. */
    readonly timezone: string;
    readonly logger?: Logger;
  },
  tx: Transaction,
  cause: PersonalCause,
): Promise<readonly DecidedPersonalNotification[]> => {
  const ownership = await options.store.tasks.ownership(tx, cause.taskId);
  const owner = ownership.ownerUserId;
  if (owner === null || owner === cause.actorUserId) {
    return [];
  }
  const personal = options.personal.store;
  const channels = await personal.liveChannels(tx);
  if (channels.length === 0) {
    return [];
  }
  const preferences = await personal.preferences(tx, owner);
  const off = new Set(
    preferences
      .filter((row) => row.notificationClass === cause.notificationClass && !row.enabled)
      .map((row) => row.provider),
  );
  const at = options.clock.now() as IsoDateTime;
  const window = await personal.quietHours(tx, owner);
  const held = heldUntilForStoredWindow(window, options.timezone, at);
  if (held.fellBack) {
    (options.logger ?? silentLogger).warn(
      { user_id: owner, task_id: cause.taskId, time_zone: window?.timeZone ?? null },
      'notify.personal: the person’s quiet window could not be read as stored, so the organisation’s zone was used (or nothing was held)',
    );
  }
  const rows: NewPersonalNotification[] = channels
    .filter((channel) => !off.has(channel.provider))
    .map((channel) => ({
      id: options.ids.next(),
      userId: owner,
      channelId: channel.id,
      taskId: cause.taskId,
      notificationClass: cause.notificationClass,
      causeKey: cause.causeKey,
      createdAt: at,
      heldUntil: held.heldUntil,
    }));
  if (rows.length === 0) {
    return [];
  }
  const inserted = await personal.record(tx, rows);
  return inserted.map((id) => ({ id, heldUntil: held.heldUntil }));
};

/** The user an event's envelope names as its actor, or `null` for the platform or a provider. */
const actorUserOf = (event: DomainEvent): Id | null =>
  event.actor.kind === 'user' ? (event.actor.user_id as Id) : null;

/**
 * **Who merges at Ready, from the project's settings alone.** The handler runs inside the event's
 * transaction and may not resolve a binding (the open-transaction guard), so it cannot ask the git
 * provider whether the platform could merge; it reads the effective `policies.merge.by` (TD-038),
 * absent being `person`, and a configuration that cannot be read holds the merge for a person, as
 * `whoMerges` does. A project set to `platform` whose provider cannot merge therefore tells its
 * owner nothing at Ready — stated in BACKLOG rather than decided here.
 */
const personMerges = async (
  settings: ProjectSettingsPort,
  projectId: Id,
  tx: Transaction,
): Promise<boolean> => {
  const read = await settings.forProject(projectId, tx);
  if (read.configRefusal !== undefined) {
    return true;
  }
  return (read.config.policies?.merge?.by ?? 'person') !== 'platform';
};

/** The personal class an event raises, before the merge-by check — or `null` (never personal). */
export const personalClassOf = (
  event: DomainEvent,
): { readonly notificationClass: PersonalNotificationClass; readonly taskId: Id } | null => {
  switch (event.type) {
    case 'task.escalated':
      return { notificationClass: 'escalation', taskId: event.payload.task_id as Id };
    case 'task.question.asked':
      return { notificationClass: 'question', taskId: event.payload.task_id as Id };
    case 'task.approval.requested':
      return { notificationClass: 'approval', taskId: event.payload.task_id as Id };
    case 'task.stage.entered':
      if (event.payload.stage === QA_STAGE_ID) {
        return { notificationClass: 'qa_waiting', taskId: event.payload.task_id as Id };
      }
      if (event.payload.stage === READY_FOR_MERGE_STAGE) {
        return { notificationClass: 'ready_to_merge', taskId: event.payload.task_id as Id };
      }
      return null;
    default:
      return null;
  }
};

export interface PersonalNotifyHandlerOptions {
  readonly personalNotifications: Pick<PersonalNotificationOptions, 'store'>;
  readonly store: Pick<PipelineStore, 'tasks'>;
  readonly settings: ProjectSettingsPort;
  readonly jobs: Jobs;
  readonly ids: { next(): Id };
  readonly clock: { now(): string };
  /** The organisation's IANA zone (`TZ`, Q38), for a quiet window that names none (S-31.6). */
  readonly timezone: string;
  readonly logger?: Logger;
}

/** `notify.personal` — decides in the event's transaction, enqueues after its commit. */
export const personalNotifyHandler = (options: PersonalNotifyHandlerOptions): EventHandler => ({
  name: 'notify.personal',
  priority: PERSONAL_NOTIFY_PRIORITY,
  eventTypes: [...PERSONAL_NOTIFIED_EVENT_TYPES],
  handle: async (context: HandlerContext) => {
    const event = context.event.event;
    const raised = personalClassOf(event);
    if (raised === null) {
      return;
    }
    if (
      raised.notificationClass === 'ready_to_merge' &&
      event.type === 'task.stage.entered' &&
      !(await personMerges(options.settings, event.payload.project_id as Id, context.scope.tx))
    ) {
      return;
    }
    const inserted = await decidePersonalNotifications(
      { ...options, personal: options.personalNotifications },
      context.scope.tx,
      {
        taskId: raised.taskId,
        notificationClass: raised.notificationClass,
        causeKey: eventCauseKey(context.event.position),
        actorUserId: actorUserOf(event),
      },
    );
    if (inserted.length === 0) {
      return;
    }
    context.afterCommit(async () => {
      for (const row of inserted) {
        await enqueuePersonalNotification(
          options.jobs,
          { duty: 'notify_personal', notification_id: row.id, task_id: raised.taskId },
          row.heldUntil,
        );
      }
    });
  },
});
