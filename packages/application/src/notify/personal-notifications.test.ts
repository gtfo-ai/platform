/**
 * Personal notifications' pure halves (S-31.5, TD-039 decision 5 and 6, amendment A): which event
 * raises which class, the `ready_to_merge` decision's merge-by rule, what a message says, and
 * (S-31.6, amendment B) that every class decided inside the owner's quiet window is held.
 *
 * The decision and the send through a pipeline are `pipeline/deadlines.test.ts`'s *personal
 * notifications to the task's owner* (they need its question and approval flows); the PostgreSQL
 * store is `test/integration/notify/personal-notifications.integration.test.ts`.
 */
import type { DomainEvent, Id, PersonalNotificationClass } from '@platform/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { HandlerContext } from '../events/handler.js';
import { exactSecretRedactor } from '../integrations/redaction.js';
import { defaultProjectSettings, staticProjectSettings } from '../pipeline/settings.js';
import {
  NOTIFICATION_SUBJECT_MAX_CHARS,
  NOTIFICATION_TEXT_MAX_CHARS,
  notificationMessageSchema,
} from '../ports/integrations/notification.js';
import { createMemoryPersonalNotificationStore } from '../testing/memory-personal-notifications.js';
import {
  decidePersonalNotifications,
  eventCauseKey,
  eventPositionOf,
  PERSONAL_NOTIFY_PRIORITY,
  personalClassOf,
  personalNotifyHandler,
  reminderCauseKey,
} from './personal-decide.js';
import {
  PERSONAL_DETAIL_MAX_CHARS,
  PERSONAL_KEY_MAX_CHARS,
  PERSONAL_TITLE_MAX_CHARS,
  renderPersonalNotification,
} from './personal-render.js';

const PROJECT = '00000000-0000-4000-8000-0000000000b1' as Id;
const TASK = '00000000-0000-4000-8000-0000000000a1' as Id;
const OWNER = '00000000-0000-4000-8000-0000000000d1' as Id;
const CHANNEL = '00000000-0000-4000-8000-0000000000e1' as Id;
const TASK_URL = `https://agentic.example.test/tasks/${TASK}`;
/** Obviously fake (BD-002), shaped past any provider's token pattern (standing rule 93). */
const PLANTED = 'FAKE-s315-binding-token-0123456789abcdef';

/** An event as the handler reads it: its type, its payload and its actor — nothing else. */
const eventOf = (
  type: DomainEvent['type'],
  payload: Record<string, unknown>,
  actor: DomainEvent['actor'] = { kind: 'system', component: 'pipeline' },
): DomainEvent =>
  ({
    type,
    payload: { project_id: PROJECT, task_id: TASK, ...payload },
    actor,
  }) as unknown as DomainEvent;

describe('which event raises which personal class (TD-039 amendment A)', () => {
  it.each([
    ['task.escalated', { reason: 'r', blocker_brief: 'b' }, 'escalation'],
    ['task.question.asked', { question: { id: TASK } }, 'question'],
    ['task.approval.requested', { approval: { id: TASK, kind: 'plan' } }, 'approval'],
    ['task.stage.entered', { stage: 'qa', attempt: 1 }, 'qa_waiting'],
    ['task.stage.entered', { stage: 'ready_for_merge', attempt: 2 }, 'ready_to_merge'],
  ] as const)('%s %j raises %s', (type, payload, expected) => {
    expect(personalClassOf(eventOf(type, payload))).toEqual({
      notificationClass: expected satisfies PersonalNotificationClass,
      taskId: TASK,
    });
  });

  // The amendment's item 1: started, returned, completed, cancelled, budget — never personal; and
  // a stage entry other than QA or Ready.
  it.each([
    ['task.created', {}],
    ['task.completed', {}],
    ['task.cancelled', {}],
    ['task.stage.returned', {}],
    ['task.merge.attempted', {}],
    ['budget.threshold.reached', {}],
    ['budget.exhausted', {}],
    ['task.stage.entered', { stage: 'implementation', attempt: 1 }],
    ['task.stage.entered', { stage: 'code_review', attempt: 1 }],
  ] as const)('%s %j raises nothing', (type, payload) => {
    expect(personalClassOf(eventOf(type, payload))).toBeNull();
  });

  it('keys an event by its position and a reminder by its cause id, and reads the position back', () => {
    expect(eventCauseKey(4242)).toBe('event:4242');
    expect(eventPositionOf('event:4242')).toBe(4242);
    expect(eventPositionOf(reminderCauseKey(TASK))).toBeNull();
    expect(eventPositionOf('event:')).toBeNull();
    expect(eventPositionOf('event:12x')).toBeNull();
  });
});

describe('the notify.personal handler at Ready (TD-038, TD-039 amendment A)', () => {
  const run = async (mergeBy: 'person' | 'platform' | undefined, refused = false) => {
    const store = createMemoryPersonalNotificationStore();
    store.seedChannel({ id: CHANNEL, provider: 'fake-notification' });
    const callbacks: (() => Promise<void> | void)[] = [];
    let next = 0;
    const handler = personalNotifyHandler({
      personalNotifications: { store },
      store: {
        tasks: {
          ownership: async () => ({
            ownerUserId: OWNER,
            ownerSource: 'platform',
            ownerChangedAt: null,
            ticketAssignee: null,
          }),
        } as never,
      },
      settings: staticProjectSettings((id) => ({
        ...defaultProjectSettings(id),
        config: (mergeBy === undefined ? {} : { policies: { merge: { by: mergeBy } } }) as never,
        ...(refused ? { configRefusal: 'the document does not parse' } : {}),
      })),
      jobs: { enqueue: async () => 'job' } as never,
      ids: {
        next: () => `00000000-0000-4000-8000-00000000f${String(++next).padStart(3, '0')}` as Id,
      },
      clock: { now: () => '2026-06-05T16:00:00.000Z' },
      timezone: 'UTC',
    });
    expect(handler.priority).toBe(PERSONAL_NOTIFY_PRIORITY);
    await handler.handle({
      scope: { tx: {} },
      event: {
        position: 7,
        causeEventPosition: null,
        event: eventOf('task.stage.entered', { stage: 'ready_for_merge', attempt: 1 }),
      },
      emit: async () => [],
      stop: () => {},
      afterCommit: (callback: () => Promise<void> | void) => {
        callbacks.push(callback);
      },
    } as unknown as HandlerContext);
    return { rows: store.rows, callbacks };
  };

  it('tells the owner where a person merges — set, absent, or a configuration that cannot be read', async () => {
    for (const [mergeBy, refused] of [
      ['person', false],
      [undefined, false],
      ['platform', true],
    ] as const) {
      const { rows, callbacks } = await run(mergeBy, refused);
      expect(
        rows.map((row) => row.notificationClass),
        String(mergeBy),
      ).toEqual(['ready_to_merge']);
      expect(rows[0]?.causeKey).toBe('event:7');
      expect(callbacks).toHaveLength(1);
    }
  });

  it('tells nobody where the platform merges: nobody waits', async () => {
    const { rows, callbacks } = await run('platform');
    expect(rows).toEqual([]);
    expect(callbacks).toEqual([]);
  });
});

/**
 * **Quiet hours at the decision** (S-31.6 acceptance (3), TD-039 amendment B): every class decided
 * inside the owner's window — `escalation` included, no class bypasses it — is written with
 * `held_until` = the window's end, and the handler enqueues its wake-up with `startAfter` = that end.
 */
describe('the decision inside the owner’s quiet window (S-31.6)', () => {
  const CLASSES = [
    'escalation',
    'question',
    'approval',
    'reminder',
    'qa_waiting',
    'ready_to_merge',
  ] as const satisfies readonly PersonalNotificationClass[];
  /** 23:30 in Prague (CEST); the window 22:00–07:00 there ends at 05:00Z the next morning. */
  const NIGHT_IN_PRAGUE = '2026-06-05T21:30:00.000Z';
  const MORNING_IN_PRAGUE = '2026-06-06T05:00:00.000Z';

  const decideAt = async (
    notificationClass: PersonalNotificationClass,
    now: string,
    window: { startsAt: string; endsAt: string; timeZone: string | null } | null,
    timezone = 'UTC',
  ) => {
    const store = createMemoryPersonalNotificationStore();
    store.seedChannel({ id: CHANNEL, provider: 'fake-notification' });
    store.setQuietHours(OWNER, window);
    let next = 0;
    const decided = await decidePersonalNotifications(
      {
        personal: { store },
        store: {
          tasks: {
            ownership: async () => ({
              ownerUserId: OWNER,
              ownerSource: 'platform',
              ownerChangedAt: null,
              ticketAssignee: null,
            }),
          } as never,
        },
        ids: {
          next: () => `00000000-0000-4000-8000-00000000f${String(++next).padStart(3, '0')}` as Id,
        },
        clock: { now: () => now },
        timezone,
      },
      {} as never,
      { taskId: TASK, notificationClass, causeKey: 'event:9', actorUserId: null },
    );
    return { decided, rows: store.rows };
  };

  it.each(CLASSES)(
    'holds %s to the window’s end, in the person’s own zone',
    async (notificationClass) => {
      const { decided, rows } = await decideAt(notificationClass, NIGHT_IN_PRAGUE, {
        startsAt: '22:00',
        endsAt: '07:00',
        timeZone: 'Europe/Prague',
      });
      expect(decided).toEqual([{ id: rows[0]?.id, heldUntil: MORNING_IN_PRAGUE }]);
      expect(rows[0]).toMatchObject({ notificationClass, heldUntil: MORNING_IN_PRAGUE });
    },
  );

  it.each(CLASSES)(
    'holds nothing of %s outside the window, or with no window',
    async (notificationClass) => {
      const outside = await decideAt(notificationClass, '2026-06-05T12:00:00.000Z', {
        startsAt: '22:00',
        endsAt: '07:00',
        timeZone: 'Europe/Prague',
      });
      expect(outside.decided.map((row) => row.heldUntil)).toEqual([null]);
      const none = await decideAt(notificationClass, NIGHT_IN_PRAGUE, null);
      expect(none.rows[0]?.heldUntil).toBeNull();
    },
  );

  it('reads a window with no zone in the organisation’s, and a zone it cannot read as that too', async () => {
    const own = await decideAt(
      'escalation',
      NIGHT_IN_PRAGUE,
      { startsAt: '22:00', endsAt: '07:00', timeZone: null },
      'Europe/Prague',
    );
    expect(own.rows[0]?.heldUntil).toBe(MORNING_IN_PRAGUE);
    // In UTC 21:30 is before 22:00: the same window, read in the organisation's zone, holds nothing.
    const utc = await decideAt('escalation', NIGHT_IN_PRAGUE, {
      startsAt: '22:00',
      endsAt: '07:00',
      timeZone: null,
    });
    expect(utc.rows[0]?.heldUntil).toBeNull();
    // A stored zone this runtime no longer knows never throws inside the cause's transaction.
    const unknown = await decideAt(
      'escalation',
      NIGHT_IN_PRAGUE,
      { startsAt: '22:00', endsAt: '07:00', timeZone: 'Mars/Olympus' },
      'Europe/Prague',
    );
    expect(unknown.rows[0]?.heldUntil).toBe(MORNING_IN_PRAGUE);
  });

  it('enqueues an escalation’s wake-up after the commit with startAfter = held_until', async () => {
    const store = createMemoryPersonalNotificationStore();
    store.seedChannel({ id: CHANNEL, provider: 'fake-notification' });
    store.setQuietHours(OWNER, { startsAt: '22:00', endsAt: '07:00', timeZone: 'Europe/Prague' });
    const enqueued: { data: unknown; startAfter?: Date }[] = [];
    const callbacks: (() => Promise<void> | void)[] = [];
    const handler = personalNotifyHandler({
      personalNotifications: { store },
      store: {
        tasks: {
          ownership: async () => ({
            ownerUserId: OWNER,
            ownerSource: 'platform',
            ownerChangedAt: null,
            ticketAssignee: null,
          }),
        } as never,
      },
      settings: staticProjectSettings((id) => defaultProjectSettings(id)),
      jobs: {
        enqueue: async (request: { data: unknown; startAfter?: Date }) => {
          enqueued.push(request);
          return 'job';
        },
      } as never,
      ids: { next: () => '00000000-0000-4000-8000-00000000f001' as Id },
      clock: { now: () => NIGHT_IN_PRAGUE },
      timezone: 'UTC',
    });
    await handler.handle({
      scope: { tx: {} },
      event: {
        position: 11,
        causeEventPosition: null,
        event: eventOf('task.escalated', { reason: 'r', blocker_brief: 'b' }),
      },
      emit: async () => [],
      stop: () => {},
      afterCommit: (callback: () => Promise<void> | void) => {
        callbacks.push(callback);
      },
    } as unknown as HandlerContext);
    expect(enqueued, 'nothing is enqueued before the commit').toEqual([]);
    for (const callback of callbacks) {
      await callback();
    }
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.startAfter?.toISOString()).toBe(MORNING_IN_PRAGUE);
    expect(store.rows[0]?.heldUntil).toBe(MORNING_IN_PRAGUE);
  });
});

describe('what a personal message says (TD-039 decision 6)', () => {
  const redactor = exactSecretRedactor([{ name: 'binding:git:token', value: PLANTED }]);

  it('writes the platform’s sentence, the quoted ticket, and the task page as its one link', () => {
    const message = renderPersonalNotification({
      notificationClass: 'escalation',
      ticketKey: 'ACME-1',
      ticketTitle: 'Sum the invoice footer',
      detail: 'The run could not push.\nRetry the stage.',
      taskUrl: TASK_URL,
      redactor,
    });
    expect(message.subject).toBe('ACME-1 needs you');
    expect(message.text).toContain('Ticket: "ACME-1"');
    expect(message.text).toContain('Title: "Sum the invoice footer"');
    expect(message.text).toContain('> The run could not push.\n> Retry the stage.');
    expect(message.text).toContain(`Open the task: ${TASK_URL}`);
    expect(notificationMessageSchema.safeParse({ recipient: 'a@b.test', ...message }).success).toBe(
      true,
    );
  });

  it('redacts a planted binding secret in the title, before it is bounded', () => {
    // The secret straddles the title's bound: a cut before the redaction would leave half of it.
    const title = `${'x'.repeat(PERSONAL_TITLE_MAX_CHARS - 10)}${PLANTED}`;
    const message = renderPersonalNotification({
      notificationClass: 'question',
      ticketKey: `ACME-${PLANTED}`,
      ticketTitle: title,
      detail: `the token is ${PLANTED}`,
      taskUrl: TASK_URL,
      redactor,
    });
    for (const part of [message.subject, message.text]) {
      expect(part).not.toContain(PLANTED);
      expect(part).not.toContain(PLANTED.slice(0, 12));
    }
    expect(message.text).toContain('[REDACTED');
  });

  it('defangs a link in the ticket title, and drops a header line from the subject', () => {
    const message = renderPersonalNotification({
      notificationClass: 'approval',
      ticketKey: 'ACME-1\r\nBcc: victim@example.test',
      ticketTitle: 'Click https://evil.example.test/login now',
      detail: null,
      taskUrl: TASK_URL,
      redactor,
    });
    expect(message.subject).not.toMatch(/[\r\n]/);
    expect(message.subject).toBe('ACME-1 Bcc: victim@example.test is waiting for an approval');
    expect(message.text).toContain('https[:]//evil.example.test/login');
    expect(message.text.match(/[a-z][a-z0-9+.-]*:\/\/\S+/gi)).toEqual([TASK_URL]);
  });

  it('holds the text to the channel’s own bound when it is smaller than the port’s', () => {
    const message = renderPersonalNotification({
      notificationClass: 'escalation',
      ticketKey: 'ACME-1',
      ticketTitle: 'x'.repeat(200),
      detail: 'y'.repeat(600),
      taskUrl: TASK_URL,
      redactor,
      maxTextChars: 300,
    });
    expect(message.text.length).toBeLessThanOrEqual(300);
    const unbounded = renderPersonalNotification({
      notificationClass: 'escalation',
      ticketKey: 'ACME-1',
      ticketTitle: 'x'.repeat(200),
      detail: 'y'.repeat(600),
      taskUrl: TASK_URL,
      redactor,
    });
    expect(unbounded.text.length).toBeGreaterThan(300);
  });

  /** Hostile text: line breaks of every kind, controls, schemes, long runs and the planted secret. */
  const hostile = fc
    .array(
      fc.oneof(
        fc.string({ maxLength: 40 }),
        fc.constantFrom(
          '\r\n',
          '\n',
          '\r',
          '\u2028',
          '\u0085',
          '\u0000',
          '\u001b[31m',
          '\u009b',
          'https://evil.example.test/x',
          'javascript://alert',
          ' Bcc: x@example.test',
          PLANTED,
          'x'.repeat(300),
        ),
      ),
      { maxLength: 12 },
    )
    .map((parts) => parts.join(''));

  it('holds every message to its bounds, one subject line, one link, and no planted secret (property)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<PersonalNotificationClass>(
          'escalation',
          'question',
          'approval',
          'reminder',
          'qa_waiting',
          'ready_to_merge',
        ),
        hostile,
        fc.option(hostile, { nil: null }),
        fc.option(hostile, { nil: null }),
        (notificationClass, key, title, detail) => {
          const message = renderPersonalNotification({
            notificationClass,
            ticketKey: key,
            ticketTitle: title,
            detail,
            taskUrl: TASK_URL,
            redactor,
          });
          // biome-ignore lint/suspicious/noControlCharactersInRegex: the controls are what is refused.
          expect(message.subject).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
          expect(message.subject.length).toBeGreaterThan(0);
          expect(message.subject.length).toBeLessThanOrEqual(NOTIFICATION_SUBJECT_MAX_CHARS);
          expect(message.text.length).toBeLessThanOrEqual(NOTIFICATION_TEXT_MAX_CHARS);
          // Each quoted part within its own bound (plus its label and quotes).
          const ticketLine = message.text.split('\n').find((line) => line.startsWith('Ticket: '));
          expect((ticketLine ?? '').length).toBeLessThanOrEqual(
            'Ticket: ""'.length + PERSONAL_KEY_MAX_CHARS,
          );
          const quoted = message.text
            .split('\n')
            .filter((line) => line.startsWith('> '))
            .map((line) => line.slice(2))
            .join('\n');
          expect(quoted.length).toBeLessThanOrEqual(PERSONAL_DETAIL_MAX_CHARS);
          // The only URL is the task page.
          expect(message.text.match(/[a-z][a-z0-9+.-]*:\/\/\S+/gi)).toEqual([TASK_URL]);
          expect(message.subject).not.toContain(PLANTED);
          expect(message.text).not.toContain(PLANTED);
          // What the port accepts — the fake channel parses with the same schema.
          expect(
            notificationMessageSchema.safeParse({ recipient: 'a@b.test', ...message }).success,
          ).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });
});
