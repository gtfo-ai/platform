/**
 * `pipeline.outbound` duty **`notify_personal`** — one personal notification sent, or not, and why
 * (BD-036, TD-039 decisions 4–6, S-31.5).
 *
 * The wake-up is the row's id and nothing else a row cannot answer, because the recovery pass
 * re-enqueues a row with nothing but the row. The shape is WP-15d's: **transaction / no transaction
 * / transaction** — the row and the task are read, the channel is opened and called outside every
 * transaction (`events/open-transaction.ts` refuses otherwise), and the outcome is written in a
 * transaction of its own.
 *
 * ## The re-checks, in order, each with the `skipped` reason it records
 *
 *  1. The row is still `pending` (a retry beside the recovery's re-enqueue finds it ended and stops),
 *     and not **held**: a row whose `held_until` is still ahead is left for the job that starts
 *     then (quiet hours, S-31.6).
 *  2. **The owner is unchanged** — `owner_changed`. Owning the task is the grant (BD-035's
 *     2026-11-30 amendment), so the project's visibility is not re-checked.
 *  3. **The account is active** — `account_inactive`.
 *  4. **The person still wants this class on this channel** — `disabled`; and the channel is still
 *     live and buildable — `channel_unavailable`.
 *  5. **The condition still holds** — `no_longer_waiting`: the task is still escalated; the
 *     question still open; the approval still pending; the reminder's aggregate still waiting; for
 *     `qa_waiting` and `ready_to_merge`, the task is still at that stage, **in the same attempt**.
 *  5b. **The channel may still address people here** — `workspace_mismatch`: the port's
 *     `recipientScopeRefusal` (Slack DM: its stored workspace is no longer the organisation's),
 *     asked through `reachPerson`, which a person's own *Send test* asks too.
 *  6. **There is an address** — `email_unverified`, `no_address` or `unreachable`, by what the
 *     channel addresses a person by (`capabilities().recipientKind`), never by its provider id, so
 *     a provider slice adds no branch here.
 *
 * ## Quiet hours at send — re-held once, then sent (TD-039 amendment B, S-31.6)
 *
 * After the re-checks 2–5 pass (so a question answered overnight is `no_longer_waiting` and never
 * held again), the person's **current** window is read. If the send now falls inside it — the
 * person moved the window after the decision, or set one — the row records the window's new end
 * (`holdUntil`) and, after that transaction commits, one `notify_personal` is enqueued with
 * `startAfter` = that end and the mark `re_held`. A wake-up that carries the mark **sends anyway**,
 * and so does one on a row the recovery pass has re-enqueued (`recovery_attempted_at` set — the
 * recovery's job carries nothing but the row id): a message is re-held at most once by its own
 * job and never by the recovery's, so moving the window cannot postpone it indefinitely. A lost
 * re-hold wake-up is the recovery pass's, measured from the new `held_until`.
 *
 * ## Ending it, and the retry policy it lives under
 *
 * `pipeline.outbound` retries a provider outage for about five hours (`PROVIDER_JOB_RETRY`). A
 * provider's **refusal** of the recipient (`forbidden`) ends the row at once — `skipped:
 * unreachable`, and the address is marked so — and any other refusal another try does not fix
 * (`IntegrationError.retryable` false) ends it `failed: provider_refused` at the third try
 * (`PERMANENT_FAILURE_TRIES`); the last try of an outage ends it `failed: retries_exhausted` and
 * rethrows, so the job is still on the failed-jobs list. **A notification failure never escalates a
 * task** (TD-039 decision 5): this duty is listed only in `JOB_EXHAUSTION`, and the row's status is
 * the record.
 *
 * **The recovery pass waits out the retries** (`recovery/personal-notification.ts`): it re-enqueues
 * a row with no outcome ten minutes after its moment — a duplicate of a job still retrying sends
 * under the same idempotency key, so the person is told at most once — and ends it `failed:
 * stranded` only once that attempt is older than `pipeline.outbound`'s whole retry window, so an
 * outage is ended by this duty's own last try (`retries_exhausted`), never cut short. A send that
 * lands after a `stranded` ending replaces it with `delivered` (the store's `finish`).
 */
import type { DomainEvent, Id, IsoDateTime, PersonalNotificationClass } from '@platform/contracts';
import { isBefore } from '@platform/domain';
import { composeSecretRedactors } from '../integrations/redaction.js';
import {
  integrationsForProject,
  noRunScopedSecrets,
  type PipelineIntegrationsPort,
} from '../pipeline/integrations.js';
import { permanentRefusalOf } from '../pipeline/job-escalation.js';
import type { PersonalNotificationData } from '../pipeline/jobs.js';
import type { PipelineStore, StoredTask } from '../pipeline/store.js';
import type { SecretRedactor } from '../ports/integrations/audit.js';
import { IntegrationError } from '../ports/integrations/common.js';
import { PERMANENT_FAILURE_TRIES } from '../ports/job-queues.js';
import type { JobContext, Jobs } from '../ports/jobs.js';
import { isLastTry } from '../ports/jobs.js';
import type { Logger } from '../ports/logger.js';
import { silentLogger } from '../ports/logger.js';
import type { Transaction } from '../ports/transaction.js';
import type { UnitOfWork } from '../ports/unit-of-work.js';
import { taskPageUrl } from './approval-text.js';
import { APPROVAL_DETAIL } from './handlers.js';
import { reachPerson, sendPersonalMessage } from './personal-channel.js';
import { enqueuePersonalNotification, eventPositionOf } from './personal-decide.js';
import type {
  PersonalNotificationOptions,
  PersonalNotificationReason,
  StoredPersonalNotification,
} from './personal-ports.js';
import { renderPersonalNotification } from './personal-render.js';
import { heldUntilForStoredWindow } from './quiet-hours.js';
import { isStillWaiting } from './waiting.js';

/**
 * How far before its `held_until` a wake-up is still the one that was due (S-31.6): pg-boss fires a
 * `startAfter` job by the database's clock, and the duty reads the process's.
 */
export const HELD_CLOCK_TOLERANCE_MS = 5_000;

export interface PersonalDutyOptions {
  readonly unitOfWork: UnitOfWork;
  readonly store: PipelineStore;
  readonly integrations: PipelineIntegrationsPort;
  readonly personalNotifications: PersonalNotificationOptions;
  readonly clock: { now(): string };
  /** `APP_BASE_URL` — the one link a message carries. */
  readonly baseUrl: string;
  /** The organisation's IANA zone (`TZ`, Q38): a quiet window with no zone of its own (S-31.6). */
  readonly timezone: string;
  /** Where a re-held row's one wake-up is enqueued, after its transaction commits (S-31.6). */
  readonly jobs: Jobs;
  readonly logger?: Logger;
}

/** What the cause event says that no row holds: the stage and attempt, the aggregate, the words. */
interface CauseFacts {
  readonly stage: { readonly id: string; readonly attempt: number } | null;
  readonly questionId: Id | null;
  readonly approvalId: Id | null;
  readonly detail: string | null;
}

const NO_FACTS: CauseFacts = { stage: null, questionId: null, approvalId: null, detail: null };

const factsOf = (event: DomainEvent | null): CauseFacts => {
  if (event === null) {
    return NO_FACTS;
  }
  switch (event.type) {
    case 'task.escalated':
      return { ...NO_FACTS, detail: event.payload.blocker_brief };
    case 'task.question.asked':
      return {
        ...NO_FACTS,
        questionId: event.payload.question.id as Id,
        detail: event.payload.question.text,
      };
    case 'task.approval.requested':
      return {
        ...NO_FACTS,
        approvalId: event.payload.approval.id as Id,
        detail: APPROVAL_DETAIL[event.payload.approval.kind],
      };
    case 'task.stage.entered':
      return { ...NO_FACTS, stage: { id: event.payload.stage, attempt: event.payload.attempt } };
    default:
      return NO_FACTS;
  }
};

/** The stage a stage class waits at, when the event could not be read back. */
const STAGE_OF_CLASS: Partial<Record<PersonalNotificationClass, string>> = {
  qa_waiting: 'qa',
  ready_to_merge: 'ready_for_merge',
};

/**
 * Whether the person is still being waited on (re-check 5). Reads inside the caller's transaction.
 * Where the cause could not be read back — an event the log no longer answers, or a reminder the
 * recovery re-enqueued without its aggregate — the task's own state is the answer: still escalated,
 * still waiting for answers or for an approval, still at the stage.
 */
export const stillWaitingFor = async (
  store: Pick<PipelineStore, 'questions' | 'approvals' | 'tasks'>,
  tx: Transaction,
  input: {
    readonly notificationClass: PersonalNotificationClass;
    readonly stored: StoredTask;
    readonly facts: CauseFacts;
    readonly reminderOf: { readonly aggregate: 'question' | 'approval'; readonly id: Id } | null;
  },
): Promise<boolean> => {
  const { task } = input.stored;
  switch (input.notificationClass) {
    case 'escalation':
      return task.state === 'needs_human';
    case 'question':
      return input.facts.questionId === null
        ? task.state === 'waiting_answers'
        : isStillWaiting(store, tx, { aggregate: 'question', id: input.facts.questionId });
    case 'approval':
      return input.facts.approvalId === null
        ? task.state === 'waiting_approval'
        : isStillWaiting(store, tx, { aggregate: 'approval', id: input.facts.approvalId });
    case 'reminder':
      return input.reminderOf === null
        ? task.state === 'waiting_answers' || task.state === 'waiting_approval'
        : isStillWaiting(store, tx, input.reminderOf, 'reminder');
    case 'qa_waiting':
    case 'ready_to_merge': {
      const stage = input.facts.stage?.id ?? STAGE_OF_CLASS[input.notificationClass];
      if (task.currentStage !== stage || stage === undefined) {
        return false;
      }
      // The same attempt: a task that left the stage and came back is a new cause with its own row.
      return input.facts.stage === null || task.stageAttempts[stage] === input.facts.stage.attempt;
    }
  }
};

type Checked =
  | { readonly kind: 'stop'; readonly why: string }
  | { readonly kind: 'skip'; readonly reason: PersonalNotificationReason }
  | { readonly kind: 'held'; readonly heldUntil: IsoDateTime }
  | {
      readonly kind: 'send';
      readonly stored: StoredTask;
      readonly provider: string;
    };

/** Ends the row, only while it is pending; answers whether this call ended it. */
const finish = async (
  options: PersonalDutyOptions,
  row: Pick<StoredPersonalNotification, 'id'>,
  status: 'delivered' | 'skipped' | 'failed' | 'would_have',
  reason: PersonalNotificationReason | null,
): Promise<boolean> =>
  options.unitOfWork.transaction(async (scope) =>
    options.personalNotifications.store.finish(scope.tx, {
      id: row.id,
      status,
      reason,
      at: options.clock.now() as IsoDateTime,
    }),
  );

export const runPersonalNotification = async (
  options: PersonalDutyOptions,
  data: PersonalNotificationData,
  job: Pick<JobContext, 'retries'>,
): Promise<void> => {
  const logger = options.logger ?? silentLogger;
  const personal = options.personalNotifications;
  const id = data.notification_id as Id;

  // Transaction 1: the row itself — is there anything to do?
  const row = await options.unitOfWork.transaction(async (scope) =>
    personal.store.load(scope.tx, id),
  );
  if (row === null || row.status !== 'pending') {
    logger.debug({ notification_id: id }, 'notify_personal: the row is gone or already ended');
    return;
  }
  const clockNow = options.clock.now() as IsoDateTime;
  // pg-boss starts a held job by the database's clock and this reads the process's: a wake-up a
  // few seconds "early" is the job that was due, read as of its moment — never left to recovery.
  const now =
    row.heldUntil !== null &&
    isBefore(clockNow, row.heldUntil) &&
    Date.parse(row.heldUntil) - Date.parse(clockNow) <= HELD_CLOCK_TOLERANCE_MS
      ? row.heldUntil
      : clockNow;
  if (row.heldUntil !== null && isBefore(now, row.heldUntil)) {
    logger.debug(
      { notification_id: id, held_until: row.heldUntil },
      'notify_personal: the row is held until later; the job that starts then sends it',
    );
    return;
  }

  // No transaction: the cause event's own words and facts, read back by position.
  const position = eventPositionOf(row.causeKey);
  const cause = position === null ? null : await personal.readEvent(position);
  const facts = factsOf(cause?.event ?? null);
  const reminderOf =
    data.reminder_of === undefined
      ? null
      : {
          aggregate:
            data.reminder_aggregate === 'approval' ? ('approval' as const) : ('question' as const),
          id: data.reminder_of as Id,
        };

  // Transaction 2: the re-checks.
  const checked = await options.unitOfWork.transaction(async (scope): Promise<Checked> => {
    const tx = scope.tx;
    const stored = await options.store.tasks.load(tx, row.taskId);
    if (stored === null) {
      return { kind: 'stop', why: 'the task is gone' };
    }
    const ownership = await options.store.tasks.ownership(tx, row.taskId);
    if (ownership.ownerUserId !== row.userId) {
      return { kind: 'skip', reason: 'owner_changed' };
    }
    if (!(await personal.store.userActive(tx, row.userId))) {
      return { kind: 'skip', reason: 'account_inactive' };
    }
    const provider = await personal.store.channelProvider(tx, row.channelId);
    if (provider === null) {
      return { kind: 'skip', reason: 'channel_unavailable' };
    }
    const preferences = await personal.store.preferences(tx, row.userId);
    if (
      preferences.some(
        (preference) =>
          preference.notificationClass === row.notificationClass &&
          preference.provider === provider &&
          !preference.enabled,
      )
    ) {
      return { kind: 'skip', reason: 'disabled' };
    }
    const waiting = await stillWaitingFor(options.store, tx, {
      notificationClass: row.notificationClass,
      stored,
      facts,
      reminderOf,
    });
    if (!waiting) {
      return { kind: 'skip', reason: 'no_longer_waiting' };
    }
    // Quiet hours, re-read at send (S-31.6): re-held once by its own job, never by the recovery's.
    const window = await personal.store.quietHours(tx, row.userId);
    const held = heldUntilForStoredWindow(window, options.timezone, now);
    if (held.heldUntil !== null) {
      if (data.re_held !== true && row.recoveryAttemptedAt === null) {
        return (await personal.store.holdUntil(tx, { id, heldUntil: held.heldUntil }))
          ? { kind: 'held', heldUntil: held.heldUntil }
          : { kind: 'stop', why: 'the row ended while it was being re-held' };
      }
      logger.info(
        { notification_id: id, task_id: row.taskId, held_until: held.heldUntil },
        'notify_personal: inside the quiet window again, but this message was already re-held once (or recovered), so it is sent',
      );
    }
    return { kind: 'send', stored, provider };
  });
  if (checked.kind === 'stop') {
    logger.debug({ notification_id: id }, `notify_personal: ${checked.why}`);
    return;
  }
  if (checked.kind === 'held') {
    await enqueuePersonalNotification(options.jobs, { ...data, re_held: true }, checked.heldUntil);
    logger.info(
      { notification_id: id, task_id: row.taskId, held_until: checked.heldUntil },
      'notify_personal: the person’s quiet window moved over this message, so it is held once more until the window ends',
    );
    return;
  }
  if (checked.kind === 'skip') {
    await finish(options, row, 'skipped', checked.reason);
    logger.info(
      { notification_id: id, task_id: row.taskId, reason: checked.reason },
      'notify_personal: not sent, and the row says why',
    );
    return;
  }

  // No transaction: the channel, with its own credentials.
  const opened = await personal.channels.open(row.channelId);
  if (opened === null) {
    await finish(options, row, 'skipped', 'channel_unavailable');
    return;
  }
  // The channel's own scope first (S-31.4's review: a Slack DM channel whose workspace is no
  // longer the organisation's), then the address — one function, shared with the person's test.
  const recipient = await reachPerson({
    channel: opened.channel,
    lookup: async (kind) =>
      options.unitOfWork.transaction(async (scope) =>
        personal.store.recipient(scope.tx, {
          userId: row.userId,
          channelId: row.channelId,
          kind,
        }),
      ),
  });
  if (recipient.kind === 'skip') {
    await finish(options, row, 'skipped', recipient.reason);
    logger.info(
      { notification_id: id, task_id: row.taskId, reason: recipient.reason },
      'notify_personal: the person has no address on this channel, so nothing was sent',
    );
    return;
  }

  const { task } = checked.stored;
  const redactor = await messageRedactor(options, task.projectId, opened.redactor);
  const message = renderPersonalNotification({
    notificationClass: row.notificationClass,
    ticketKey: task.ticket.key,
    ticketTitle: checked.stored.ticketSnapshot?.title ?? null,
    detail: facts.detail,
    taskUrl: taskPageUrl(options.baseUrl, task.id),
    redactor,
    // The channel's own bound, which a provider's framing may make smaller than the port's (S-31.3).
    maxTextChars: opened.channel.capabilities().maxTextChars,
  });
  try {
    const sent = await sendPersonalMessage({
      executor: personal.channels.executor,
      channel: opened.channel,
      redactor: opened.redactor,
      message: { recipient: recipient.address, subject: message.subject, text: message.text },
      mode: task.mode,
      projectId: task.projectId,
      taskId: task.id,
      idempotencyKey: `personal:${row.id}`,
      payload: {
        provider: opened.provider,
        notification_class: row.notificationClass,
        notification_id: row.id,
      },
    });
    const recorded = await finish(options, row, sent.status, null);
    if (!recorded) {
      // Another ending got there first (a duplicate delivery of this row ended it): the person was
      // told — or the executor replayed the first send — and the row keeps the outcome it has.
      logger.info(
        { notification_id: id, task_id: row.taskId, status: sent.status },
        'notify_personal: sent, but the row was already ended by another delivery of it',
      );
    }
  } catch (error) {
    await endFailedSend(options, { row, error, job, logger });
  }
};

/**
 * The redactor a message's untrusted parts go through: the channel's own credentials, and every
 * binding credential of the task's project (TD-012 step 1), over the platform's patterns. A project
 * whose bindings cannot be loaded throws — the job retries — rather than sending a ticket title the
 * platform could not redact with the credentials it holds (rule 20: fail closed on a write).
 */
const messageRedactor = async (
  options: PersonalDutyOptions,
  projectId: Id,
  channelRedactor: SecretRedactor,
): Promise<SecretRedactor> => {
  const bindings = await integrationsForProject(
    options.integrations,
    projectId,
    noRunScopedSecrets(),
  );
  const redactors = [
    bindings.taskManagement?.redactor,
    bindings.git?.redactor,
    bindings.communication?.redactor,
  ].filter((value): value is SecretRedactor => value !== undefined);
  return redactors.length === 0
    ? channelRedactor
    : composeSecretRedactors(channelRedactor, ...redactors);
};

/** A send that threw: an ending, or a retry. */
const endFailedSend = async (
  options: PersonalDutyOptions,
  input: {
    readonly row: StoredPersonalNotification;
    readonly error: unknown;
    readonly job: Pick<JobContext, 'retries'>;
    readonly logger: Logger;
  },
): Promise<void> => {
  const { row, error, job, logger } = input;
  if (error instanceof IntegrationError && error.code === 'forbidden') {
    // The provider refuses this recipient (a person who blocked the bot): another try does not
    // change that, and the address is marked so the person's settings say how to reconnect.
    await options.unitOfWork.transaction(async (scope) =>
      options.personalNotifications.store.markUnreachable(scope.tx, {
        userId: row.userId,
        channelId: row.channelId,
        at: options.clock.now() as IsoDateTime,
      }),
    );
    await finish(options, row, 'skipped', 'unreachable');
    logger.warn(
      { notification_id: row.id, task_id: row.taskId },
      'notify_personal: the provider refused the recipient, so the address is marked unreachable',
    );
    return;
  }
  const tries = (job.retries?.count ?? 0) + 1;
  if (permanentRefusalOf(error) !== null && tries >= PERMANENT_FAILURE_TRIES) {
    await finish(options, row, 'failed', 'provider_refused');
    logger.error(
      { notification_id: row.id, task_id: row.taskId, tries, err: error },
      'notify_personal: the provider refused the message on each try, so it ends failed; a notification failure never escalates a task',
    );
    return;
  }
  if (isLastTry(job)) {
    await finish(options, row, 'failed', 'retries_exhausted');
    logger.error(
      { notification_id: row.id, task_id: row.taskId, tries, err: error },
      'notify_personal: the last try failed, so the row ends failed; a notification failure never escalates a task',
    );
  }
  throw error;
};
