/**
 * WP-56 — three deadlines, one mechanism, asserted as countable effects with an injected clock.
 *
 * Every instant here is **fixed** (rules 2, 42 and 86): the harness clock starts at a known Monday
 * and each case moves it to a named instant, never to "now + n". The calendar is the shipped
 * default — Monday to Friday, 09:00–17:00, UTC, no holidays — unless a case says otherwise, so a
 * `1 working day` question asked at 16:00 on Friday 2026-06-05 is due at **16:00 on Monday
 * 2026-06-08** (one hour on Friday, seven on Monday), and 16:00 on Saturday is the wall-clock day
 * that must *not* expire it.
 *
 * The effects are read back from the aggregate (the question's and the approval's status), from
 * the task's state and its `task.escalated` event, and from the workpad the fake ticket received —
 * never from a return value alone.
 */
import type { DomainEvent, Id, IsoDateTime, Slug } from '@platform/contracts';
import { domainEventSchemasByType } from '@platform/contracts';
import {
  APPROVAL_REMINDER_LIMIT,
  ApprovalPendingError,
  IllegalTransitionError,
  materialiseAutonomy,
} from '@platform/domain';
import { describe, expect, it } from 'vitest';
import { exactSecretRedactor } from '../integrations/redaction.js';
import { sendPersonalMessage } from '../notify/personal-channel.js';
import { personalNotifyHandler } from '../notify/personal-decide.js';
import { HELD_CLOCK_TOLERANCE_MS, runPersonalNotification } from '../notify/personal-duty.js';
import { IMMEDIATE_UNDELIVERED_AFTER_MS } from '../notify/undelivered.js';
import type { CommentRef, TicketRefInput } from '../ports/integrations/task-management.js';
import { type EnqueueRequest, JOB_QUEUES, type JobData, type JobHandler } from '../ports/jobs.js';
import type { Logger } from '../ports/logger.js';
import { recoverDeadlines } from '../recovery/deadline.js';
import {
  PERSONAL_NOTIFICATION_ENDING_AFTER_MS,
  recoverPersonalNotifications,
} from '../recovery/personal-notification.js';
import { runStrandedRecovery } from '../recovery/stranded.js';
import {
  createWorkingCalendar,
  questionTimeoutAt,
  reminderTimeOf,
} from '../scheduling/working-calendar.js';
import {
  createPipelineHarness,
  type HarnessOptions,
  type PipelineHarness,
  shownPlanOf,
} from '../testing/pipeline-harness.js';
import {
  answerTaskQuestion,
  cancelTaskCommand,
  decideTaskApproval,
  handBackTaskCommand,
  pauseTaskCommand,
  resumeTaskCommand,
  retryStageCommand,
  returnToStageCommand,
  reworkStageCommand,
  takeOverTaskCommand,
} from './commands.js';
import { TAKE_OVER_INACTIVITY_TIMEOUT, takeOverDeadline } from './deadline-rules.js';
import {
  DEADLINE_REARM_FLOOR_MS,
  type DeadlineSweepData,
  deadlineArmingHandler,
  deadlineKey,
  deadlineSweepDataSchema,
  deadlineSweepHandler,
} from './deadlines.js';
import { staticPipelineIntegrations } from './integrations.js';
import { approvalReminderAt, reminderCauseId } from './reminders.js';
import { staticProjectSettings } from './settings.js';

const PROJECT = '00000000-0000-4000-8000-0000000000b1' as Id;
const USER = '00000000-0000-4000-8000-0000000000c1' as Id;

/** Friday 2026-06-05, 16:00 UTC — the row's own example (criterion 3). */
const FRIDAY_1600 = '2026-06-05T16:00:00.000Z';
/** Twenty-four wall-clock hours later: the day a calendar that ignored weekends would pick. */
const SATURDAY_1600 = '2026-06-06T16:00:00.000Z';
const MONDAY_1559 = '2026-06-08T15:59:59.999Z';
const MONDAY_1600 = '2026-06-08T16:00:00.000Z';
/**
 * Halfway through the eight working hours between Friday 16:00 and Monday 16:00 — Friday 16–17 and
 * Monday 09–12 — which is when BD-006's reminder fires (WP-84, `reminderTimeOf`).
 */
const MONDAY_1200 = '2026-06-08T12:00:00.000Z';

const TICKET = {
  provider: 'fake-jira',
  key: 'ACME-1',
  url: 'https://jira.example.test/browse/ACME-1',
} as const;

const REFINED_SPEC = {
  goal: 'Show the totals in the invoice footer.',
  user_value: 'Finance can read the invoice without a calculator.',
  in_scope: ['the footer'],
  out_of_scope: [],
  acceptance_criteria: [
    {
      id: 'ac1',
      given: 'an invoice with three lines',
      when: 'it is rendered',
      // biome-ignore lint/suspicious/noThenProperty: it is the published field name
      then: 'the footer shows the sum',
      validation: { kind: 'test', value: 'totals.test.ts' },
    },
  ],
  non_functional: [],
  dependencies: [],
  size: 'M',
  drift: { flag: false, justification: 'in the documented direction' },
  assumptions: [],
  questions: [],
  decision: 'proceed',
  kb_citations: [],
};

const ASKING_SPEC = {
  ...REFINED_SPEC,
  decision: 'ask',
  questions: [{ id: 'q1', text: 'Which currency?', blocking: true }],
};

const PLAN = (size: 'M' | 'XL' = 'M') => ({
  approach: 'Sum the lines in the renderer.',
  alternatives_considered: [],
  affected_modules: ['invoices'],
  files_to_change: [{ path: 'src/totals.ts', change: 'add the sum' }],
  data_changes: [],
  api_changes: [],
  validation_contract: [{ criterion_id: 'ac1', check: { kind: 'test', value: 'totals.test.ts' } }],
  test_plan: ['totals.test.ts'],
  rollout_notes: 'none',
  risks: [],
  estimated_size: size,
  decisions_to_record: [],
  protected_path_changes: [],
});

const NOTES = {
  summary: 'Added the footer sum.',
  deviations_from_plan: [],
  tests_added: ['totals.test.ts'],
  commands_run: [{ command: 'npm test', exit_code: 0, summary: 'green' }],
  known_gaps: [],
  followup_tickets: [],
  mr: {
    url: 'https://git.example.test/acme/api/-/merge_requests/7',
    iid: 7,
    head_sha: 'b'.repeat(40),
    branch: 'agentic/acme-1',
  },
};

const completedRun = (structuredOutput: unknown) =>
  ({ status: 'completed', terminalReason: 'success', structuredOutput }) as const;

const happyRuns = () => ({
  refinement: completedRun(REFINED_SPEC),
  architecture: completedRun(PLAN()),
  implementation: completedRun(NOTES),
  code_review: completedRun({
    verdict: 'approve',
    findings: [],
    summary: 'Reviewed.',
    protected_path_changes_confirmed: [],
  }),
  business_review: completedRun({
    verdict: 'approve',
    criteria: [{ id: 'ac1', status: 'met', evidence: 'test' }],
    scope_creep: [],
    missing: [],
    ux_notes: [],
  }),
});

/** The markdown of every workpad render the fake ticket received, in order. */
interface Workpads {
  readonly renders: string[];
}

const harnessWith = (
  options: HarnessOptions = {},
): { harness: PipelineHarness; workpads: Workpads } => {
  const workpads: Workpads = { renders: [] };
  const harness = createPipelineHarness({
    projectId: PROJECT,
    runs: happyRuns(),
    git: {
      getPipelineStatus: async () => ({
        id: 'pipeline-1',
        head_sha: 'b'.repeat(40),
        status: 'success',
        url: null,
        jobs: [],
        coverage_pct: null,
        finished_at: '2026-06-01T09:30:00.000Z',
      }),
      getMergeRequest: async () => ({
        ref: {
          provider: 'fake-git',
          project_path: 'acme/api',
          iid: 7,
          url: 'https://git.example.test/acme/api/-/merge_requests/7',
          branch: 'agentic/acme-1',
          head_sha: 'b'.repeat(40),
        },
        state: 'opened' as const,
        draft: true,
        title: 'Draft: totals',
        description: '',
        source_branch: 'agentic/acme-1',
        target_branch: 'main',
        head_sha: 'b'.repeat(40),
        mergeable: true,
        has_conflicts: false,
        labels: [],
        reviewers: [],
        web_url: 'https://git.example.test/acme/api/-/merge_requests/7',
      }),
    },
    taskManagement: {
      upsertWorkpad: async (
        ref: TicketRefInput,
        markerId: string,
        markdown: string,
      ): Promise<CommentRef> => {
        workpads.renders.push(markdown);
        return {
          provider: ref.provider,
          ticket_key: ref.key,
          comment_id: 'workpad',
          url: null,
          marker_id: markerId,
        };
      },
    },
    ...options,
  });
  return { harness, workpads };
};

/** Moves the harness clock to a named instant; refuses to move it backwards. */
const moveTo = (harness: PipelineHarness, at: string): void => {
  const delta = Date.parse(at) - harness.clock.epochMs;
  expect(delta, `the clock cannot go back to ${at}`).toBeGreaterThanOrEqual(0);
  harness.clock.advance(delta);
};

const ticketMatched = (): DomainEvent =>
  domainEventSchemasByType['ticket.matched'].parse({
    id: '00000000-0000-4000-9000-000000000001',
    stream_type: 'project',
    stream_id: PROJECT,
    stream_seq: 1,
    correlation_id: null,
    cause_event_id: null,
    actor: { kind: 'integration', integration_id: PROJECT, provider: 'fake-jira' },
    occurred_at: '2026-06-01T09:00:00.000Z',
    type: 'ticket.matched',
    payload: {
      project_id: PROJECT,
      ticket: TICKET,
      rule: 'label:agentic',
      priority: 'High',
      issue_type: 'Story',
      epic: null,
      links: [],
    },
  }) as DomainEvent;

const taskOf = (harness: PipelineHarness) => {
  const stored = harness.store.snapshot()[0];
  expect(stored).toBeDefined();
  return stored as NonNullable<typeof stored>;
};

const eventsOf = <T extends DomainEvent['type']>(harness: PipelineHarness, type: T) =>
  harness.events().filter((event) => event.type === type) as Extract<DomainEvent, { type: T }>[];

/** The deadline timers still **pending** — `drain` takes each one it fires (see `jobs.enqueued`). */
const deadlineJobs = (harness: PipelineHarness) =>
  harness.jobs.enqueued.filter((request) => request.queue === JOB_QUEUES.deadlineSweep);

/** Plays the `deadline.sweep` worker once, now, whatever the queue's `startAfter` says. */
const fireNow = async (harness: PipelineHarness, data: DeadlineSweepData): Promise<void> => {
  const handler = harness.jobs.handlers.get(JOB_QUEUES.deadlineSweep);
  expect(handler, 'the runtime subscribed deadline.sweep').toBeDefined();
  await handler?.({
    id: 'job-fired-early',
    queue: JOB_QUEUES.deadlineSweep,
    data,
    signal: AbortSignal.abort(),
  });
  await harness.drain();
};

/** A task parked on one blocking question asked at 16:00 on Friday. */
const askedOnFriday = async (options: HarnessOptions = {}) => {
  const built = harnessWith({
    ...options,
    runs: { ...happyRuns(), refinement: completedRun(ASKING_SPEC), ...options.runs },
  });
  moveTo(built.harness, FRIDAY_1600);
  await built.harness.publish([ticketMatched()]);
  expect(taskOf(built.harness).task.state).toBe('waiting_answers');
  const [asked] = eventsOf(built.harness, 'task.question.asked');
  expect(asked).toBeDefined();
  const question = (asked as NonNullable<typeof asked>).payload.question;
  return { ...built, question };
};

describe('a question’s deadline (BD-006, PROGRESS backlog 74)', () => {
  it('is written with the question, from questionTimeoutAt on the composed calendar, and armed after commit', async () => {
    const { harness, question } = await askedOnFriday();

    // Criterion (1): the stored row and the event that announced it agree, and both are the
    // calendar's answer for the instant the row stores as `asked_at`.
    const stored = await harness.store.questions.load({ adapter: 'memory' } as never, question.id);
    expect(stored?.askedAt).toBe(FRIDAY_1600);
    expect(stored?.deadlineAt).toBe(MONDAY_1600);
    expect(question.deadline_at).toBe(MONDAY_1600);
    expect(stored?.deadlineAt).toBe(
      questionTimeoutAt(
        createWorkingCalendar(),
        new Date(FRIDAY_1600),
        '1 working day',
      ).toISOString(),
    );

    // …and exactly one expiry timer is armed for it, at the deadline, keyed on the question — plus,
    // since WP-84, exactly one reminder timer, halfway there on the same calendar.
    const armed = deadlineJobs(harness);
    expect(armed).toHaveLength(2);
    expect(armed[0]?.data).toEqual({
      aggregate: 'question',
      id: question.id,
      kind: 'question_timeout',
    });
    expect(armed[0]?.startAfter?.toISOString()).toBe(MONDAY_1600);
    expect(armed[0]?.singletonKey).toBe(`question:${question.id}:question_timeout`);
    expect(armed[1]?.data).toEqual({
      aggregate: 'question',
      id: question.id,
      kind: 'question_reminder',
    });
    expect(armed[1]?.startAfter?.toISOString()).toBe(MONDAY_1200);
    expect(armed[1]?.singletonKey).toBe(`question:${question.id}:question_reminder`);
  });

  it('never enqueues from inside the handler: the timer is armed only by afterCommit', async () => {
    // `Jobs.enqueue` does not join the handler's transaction (TD-004), so a handler that enqueued
    // directly would leave a timer behind a dispatch that rolled back. Driven with a context that
    // collects the afterCommit callbacks, so "nothing yet" and "exactly one, later" are both seen.
    const calls: string[] = [];
    const handler = deadlineArmingHandler({
      jobs: {
        enqueue: async () => {
          calls.push('enqueue');
          return { status: 'enqueued', jobId: 'x' };
        },
      } as never,
      calendar: createWorkingCalendar(),
      // A take-over reads no settings; only an approval's first reminder does (S-27.1).
      settings: {} as never,
      store: {} as never,
    });
    const deferred: (() => Promise<void>)[] = [];
    await handler.handle({
      event: {
        position: 1,
        causeEventPosition: null,
        event: domainEventSchemasByType['task.taken_over'].parse({
          id: '00000000-0000-4000-9000-0000000000a1',
          stream_type: 'task',
          stream_id: '00000000-0000-4000-8000-0000000000d1',
          stream_seq: 4,
          correlation_id: null,
          cause_event_id: null,
          actor: { kind: 'user', user_id: USER },
          occurred_at: FRIDAY_1600,
          type: 'task.taken_over',
          payload: {
            project_id: PROJECT,
            task_id: '00000000-0000-4000-8000-0000000000d1',
            branch: 'agentic/ACME-1',
            session_id: null,
            stage: 'implementation',
          },
        }) as DomainEvent,
      },
      afterCommit: (callback: () => Promise<void>) => {
        deferred.push(callback);
      },
    } as never);
    expect(calls).toEqual([]);
    expect(deferred).toHaveLength(1);
    await deferred[0]?.();
    expect(calls).toEqual(['enqueue']);
  });

  it('arms nothing for a record with no deadline — a row an older build wrote — and says so', async () => {
    const warnings: string[] = [];
    const deferred: unknown[] = [];
    const handler = deadlineArmingHandler({
      jobs: {} as never,
      calendar: createWorkingCalendar(),
      settings: {} as never,
      store: {} as never,
      logger: {
        warn: (_fields: unknown, message: string) => {
          warnings.push(message);
        },
      } as never,
    });
    const { harness, question } = await askedOnFriday();
    const [asked] = eventsOf(harness, 'task.question.asked');
    const undated = {
      ...(asked as NonNullable<typeof asked>),
      payload: {
        ...(asked as NonNullable<typeof asked>).payload,
        question: { ...question, deadline_at: null },
      },
    } as DomainEvent;
    await handler.handle({
      event: { position: 1, causeEventPosition: null, event: undated },
      afterCommit: (callback: () => Promise<void>) => {
        deferred.push(callback);
      },
    } as never);
    expect(deferred).toEqual([]);
    expect(warnings).toEqual(['a question was asked with no deadline, so nothing will expire it']);
  });

  it('expires on Monday and not on Saturday — the boundary and one unit either side of it', async () => {
    const { harness, question } = await askedOnFriday();
    const data: DeadlineSweepData = {
      aggregate: 'question',
      id: question.id,
      kind: 'question_timeout',
    };

    // Saturday 16:00 — a day of wall-clock time. The queue has nothing due…
    moveTo(harness, SATURDAY_1600);
    await harness.drain();
    // …and a timer that fired early anyway (the queue's clock is not this process's) re-validates
    // into "not yet" and re-arms at the deadline rather than expiring.
    await fireNow(harness, data);
    expect((await harness.store.questions.load({} as never, question.id))?.status).toBe('open');
    expect(taskOf(harness).task.state).toBe('waiting_answers');
    expect(deadlineJobs(harness).at(-1)?.startAfter?.toISOString()).toBe(MONDAY_1600);

    // One millisecond before the deadline on Monday: still not expired.
    moveTo(harness, MONDAY_1559);
    await fireNow(harness, data);
    expect((await harness.store.questions.load({} as never, question.id))?.status).toBe('open');
    expect(eventsOf(harness, 'task.question.expired')).toHaveLength(0);

    // At the deadline the queue's own timer is due, and playing the worker expires it.
    moveTo(harness, MONDAY_1600);
    await harness.drain();
    expect(eventsOf(harness, 'task.question.expired')).toHaveLength(1);
    // The saga moved the question on to `escalated` and parked the task with a brief naming it.
    expect((await harness.store.questions.load({} as never, question.id))?.status).toBe(
      'escalated',
    );
    expect(taskOf(harness).task.state).toBe('needs_human');
    const [escalated] = eventsOf(harness, 'task.escalated');
    expect(escalated?.payload.reason).toBe(
      'the question asked at "refinement" was not answered in time',
    );
    expect(escalated?.payload.blocker_brief).toContain('Which currency?');

    // A second fire after the expiry finds nothing owed.
    await fireNow(harness, data);
    expect(eventsOf(harness, 'task.question.expired')).toHaveLength(1);
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(1);
  });

  it('expires nothing when the question was answered before the timer fired (criterion 2)', async () => {
    const { harness, question } = await askedOnFriday();
    harness.script('refinement', completedRun(REFINED_SPEC));
    moveTo(harness, '2026-06-08T10:00:00.000Z');
    await answerTaskQuestion(harness.commands, {
      questionId: question.id,
      answer: 'EUR',
      userId: USER,
      role: 'member',
      channel: 'ticket',
    });
    await harness.drain();

    moveTo(harness, MONDAY_1600);
    await harness.drain();
    // The timer did fire — the queue holds nothing due any more — and it found the question answered.
    expect(
      deadlineJobs(harness).filter(
        (request) => (request.data as DeadlineSweepData).kind === 'question_timeout',
      ),
    ).toEqual([]);
    expect(eventsOf(harness, 'task.question.expired')).toHaveLength(0);
    expect((await harness.store.questions.load({} as never, question.id))?.status).toBe('answered');
    expect(taskOf(harness).task.state).not.toBe('needs_human');
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(0);
  });

  it('counts on the calendar it was composed with: a Monday holiday moves the deadline to Tuesday', async () => {
    const { harness, question } = await askedOnFriday({
      calendar: createWorkingCalendar({
        timezone: 'UTC',
        working_weekdays: [1, 2, 3, 4, 5],
        working_hours: { start: '09:00', end: '17:00' },
        holidays: ['2026-06-08'],
      }),
    });
    expect(question.deadline_at).toBe('2026-06-09T16:00:00.000Z');

    moveTo(harness, MONDAY_1600);
    await harness.drain();
    expect(eventsOf(harness, 'task.question.expired')).toHaveLength(0);
    moveTo(harness, '2026-06-09T16:00:00.000Z');
    await harness.drain();
    expect(eventsOf(harness, 'task.question.expired')).toHaveLength(1);
  });

  it('reads the project’s own question_timeout', async () => {
    const { question } = await askedOnFriday({
      settings: { config: { pipeline: { limits: { question_timeout: '2 working hours' } } } },
    });
    // One hour on Friday, one on Monday.
    expect(question.deadline_at).toBe('2026-06-08T10:00:00.000Z');
  });
});

/** A capturing logger: what a case asserts a named log line with. */
const capturingLogger = () => {
  const lines: { level: string; message: string; fields: unknown }[] = [];
  const at =
    (level: string) =>
    (fields: unknown, message?: string): void => {
      lines.push({ level, message: message ?? '', fields });
    };
  const logger = {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: () => logger,
  };
  return { logger: logger as unknown as Logger, lines };
};

/** The S-27.1 cases' plan approval, requested at 16:00 on Friday. */
const planApprovalRequestedOnFriday = async (options: HarnessOptions = {}) => {
  const built = harnessWith({
    ...options,
    runs: { ...happyRuns(), architecture: completedRun(PLAN('XL')), ...options.runs },
  });
  moveTo(built.harness, FRIDAY_1600);
  await built.harness.publish([ticketMatched()]);
  expect(taskOf(built.harness).task.state).toBe('waiting_approval');
  const [requested] = eventsOf(built.harness, 'task.approval.requested');
  const approval = (requested as NonNullable<typeof requested>).payload.approval;
  return { ...built, approval };
};

/** Thursday 2026-06-11, 16:00 UTC: four working days after the Friday request — past three. */
const THURSDAY_1600 = '2026-06-11T16:00:00.000Z';

describe('an approval waits until a person decides it (BD-006’s 2026-11-07 amendment, S-27.1)', () => {
  it('is requested with no deadline, and arms only its first reminder, at half a question timeout', async () => {
    const { harness, approval } = await planApprovalRequestedOnFriday();
    expect(approval.kind).toBe('plan');
    expect(approval.requested_at).toBe(FRIDAY_1600);
    expect(approval.deadline_at).toBeNull();
    expect(
      (await harness.store.approvals.load({} as never, approval.id))?.approval.deadlineAt,
    ).toBeNull();
    expect(
      deadlineJobs(harness).map((request) => ({
        data: request.data,
        at: request.startAfter?.toISOString(),
      })),
    ).toEqual([
      {
        data: { aggregate: 'approval', id: approval.id, kind: 'approval_reminder' },
        at: MONDAY_1200,
      },
    ]);
  });

  it('is still pending past three working days, and its task still waits for it (criterion 1)', async () => {
    const { harness, approval } = await planApprovalRequestedOnFriday();
    // The old expiry instant, a day past it, and past three working days: nothing expires it.
    for (const at of [MONDAY_1600, '2026-06-09T16:00:00.000Z', THURSDAY_1600]) {
      moveTo(harness, at);
      await harness.drain();
      expect((await harness.store.approvals.load({} as never, approval.id))?.approval.status).toBe(
        'pending',
      );
      expect(taskOf(harness).task.state, at).toBe('waiting_approval');
    }
    expect(eventsOf(harness, 'task.approval.decided')).toHaveLength(0);
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(0);
  });

  it('gives a budget approval no deadline either', async () => {
    const shipped = materialiseAutonomy({
      level: 'autonomous',
      at: '2026-06-01T09:00:00.000Z' as IsoDateTime,
      appliedBy: null,
    });
    const { harness } = harnessWith({
      cost: true,
      settings: {
        autonomy: {
          ...shipped,
          policies: { ...shipped.policies, budget_approval_threshold_usd: 5 },
        },
      },
    });
    // Three finished tasks: an estimate asks only from three (S-28.16).
    harness.cost?.seedHistory(PROJECT, [
      { size: 'M', costUsd: 6 },
      { size: 'M', costUsd: 6 },
      { size: 'M', costUsd: 6 },
    ]);
    moveTo(harness, FRIDAY_1600);
    await harness.publish([ticketMatched()]);
    const [requested] = eventsOf(harness, 'task.approval.requested');
    const approval = (requested as NonNullable<typeof requested>).payload.approval;
    expect(approval.kind).toBe('budget');
    expect(approval.deadline_at).toBeNull();

    moveTo(harness, THURSDAY_1600);
    await harness.drain();
    expect((await harness.store.approvals.load({} as never, approval.id))?.approval.status).toBe(
      'pending',
    );
    expect(taskOf(harness).task.state).toBe('waiting_approval');
  });

  it('settles a queued approval_timeout an earlier build armed, with a named log line (criterion 2)', async () => {
    const { harness, approval } = await planApprovalRequestedOnFriday();
    const { logger, lines } = capturingLogger();
    const sweep = deadlineSweepHandler({
      unitOfWork: harness.memory,
      store: harness.store,
      eventStore: harness.memory.store,
      personalNotifications: harness.personal,
      jobs: harness.jobs,
      calendar: harness.calendar,
      settings: staticProjectSettings(() => harness.settings),
      ids: harness.ids,
      clock: harness.clock,
      redactor: exactSecretRedactor([]),
      logger,
    });
    const data = { aggregate: 'approval', id: approval.id, kind: 'approval_timeout' } as const;
    // It still parses: the strict schema kept the kind, so the job is not skipped as unreadable.
    expect(deadlineSweepDataSchema.safeParse(data).success).toBe(true);
    moveTo(harness, MONDAY_1600);
    const before = deadlineJobs(harness).length;
    await expect(
      sweep({
        id: 'job-old-build',
        queue: JOB_QUEUES.deadlineSweep,
        data,
        signal: AbortSignal.abort(),
      }),
    ).resolves.toBeUndefined();
    expect(lines.map((line) => line.message)).toContain(
      'deadline.sweep: an approval_timeout an earlier build armed was settled: approvals no longer expire',
    );
    expect(lines.map((line) => line.message)).not.toContain(
      'deadline.sweep: a wake-up this build cannot read was skipped',
    );
    // Settled: no re-arm, no event, the approval untouched.
    expect(deadlineJobs(harness).length).toBe(before);
    expect(eventsOf(harness, 'task.approval.decided')).toHaveLength(0);
    expect((await harness.store.approvals.load({} as never, approval.id))?.approval.status).toBe(
      'pending',
    );
  });

  it('settles an approval_timeout even for an approval whose stored deadline an earlier build wrote', async () => {
    const { harness, approval } = await planApprovalRequestedOnFriday();
    const stored = await harness.store.approvals.load({} as never, approval.id);
    // History, as BD-006's amendment item 3 keeps it: a deadline long past, never read as an expiry.
    await harness.memory.transaction(async (scope) =>
      harness.store.approvals.save(scope.tx, {
        ...(stored as NonNullable<typeof stored>),
        approval: { ...(stored as NonNullable<typeof stored>).approval, deadlineAt: MONDAY_1600 },
      }),
    );
    moveTo(harness, THURSDAY_1600);
    await fireNow(harness, { aggregate: 'approval', id: approval.id, kind: 'approval_timeout' });
    expect((await harness.store.approvals.load({} as never, approval.id))?.approval.status).toBe(
      'pending',
    );
    expect(taskOf(harness).task.state).toBe('waiting_approval');
  });
});

describe('approvalReminderAt — the n-th at (n − ½) question timeouts (S-27.1)', () => {
  const calendar = createWorkingCalendar();

  it('reminds a Friday-afternoon request at noon on the next five working days, and never a sixth', () => {
    expect(
      [0, 1, 2, 3, 4, 5, 6].map((n) =>
        approvalReminderAt(calendar, FRIDAY_1600 as IsoDateTime, '1 working day', n),
      ),
    ).toEqual([
      null,
      '2026-06-08T12:00:00.000Z',
      '2026-06-09T12:00:00.000Z',
      '2026-06-10T12:00:00.000Z',
      '2026-06-11T12:00:00.000Z',
      '2026-06-12T12:00:00.000Z',
      null,
    ]);
    expect(APPROVAL_REMINDER_LIMIT).toBe(5);
  });

  it('puts the first where the one reminder of WP-84 was, so nothing moves for it', () => {
    const deadline = questionTimeoutAt(calendar, new Date(FRIDAY_1600));
    expect(approvalReminderAt(calendar, FRIDAY_1600 as IsoDateTime, '1 working day', 1)).toBe(
      reminderTimeOf(calendar, new Date(FRIDAY_1600), deadline)?.toISOString(),
    );
  });

  it('follows the project’s question timeout', () => {
    // Monday 09:00 and four working hours: 11:00, 15:00, Tuesday 11:00, 15:00, Wednesday 11:00.
    expect(
      [1, 2, 3, 4, 5].map((n) =>
        approvalReminderAt(
          calendar,
          '2026-06-08T09:00:00.000Z' as IsoDateTime,
          '4 working hours',
          n,
        ),
      ),
    ).toEqual([
      '2026-06-08T11:00:00.000Z',
      '2026-06-08T15:00:00.000Z',
      '2026-06-09T11:00:00.000Z',
      '2026-06-09T15:00:00.000Z',
      '2026-06-10T11:00:00.000Z',
    ]);
  });
});

describe('BD-006’s reminder before escalation (WP-84, PROGRESS backlog 165)', () => {
  const MONDAY_1159 = '2026-06-08T11:59:59.999Z';
  const WITH_CHAT: HarnessOptions = { communication: {} };

  const reminders = (harness: PipelineHarness) =>
    harness.notifications.rows.filter((row) => row.notificationClass === 'reminder');
  const reminderMessages = (harness: PipelineHarness) =>
    (harness.communication?.messages ?? []).filter((message) =>
      message.markdown.includes('is still waiting for a person'),
    );

  const planApprovalOnFriday = async () => {
    const built = harnessWith({
      ...WITH_CHAT,
      runs: { ...happyRuns(), architecture: completedRun(PLAN('XL')) },
    });
    moveTo(built.harness, FRIDAY_1600);
    await built.harness.publish([ticketMatched()]);
    const [requested] = eventsOf(built.harness, 'task.approval.requested');
    return { ...built, approval: (requested as NonNullable<typeof requested>).payload.approval };
  };

  it('reminds about a question once, halfway to its deadline on the calendar, and counts it', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);

    moveTo(harness, MONDAY_1159);
    await harness.drain();
    expect(reminderMessages(harness)).toHaveLength(0);
    expect((await harness.store.questions.load({} as never, question.id))?.remindersSent).toBe(0);

    moveTo(harness, MONDAY_1200);
    await harness.drain();
    const posted = reminderMessages(harness);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.markdown).toContain('Still unanswered: Which currency?');
    // Text, never buttons: a reminder is never a second control to go stale.
    expect(posted[0]?.approval).toBeUndefined();
    expect((await harness.store.questions.load({} as never, question.id))?.remindersSent).toBe(1);
    expect(reminders(harness)).toHaveLength(1);
    expect(reminders(harness)[0]?.causeEventId).toBe(reminderCauseId('question', question.id));
    // Still open, still waiting: a reminder moves no state and appends no event.
    expect(taskOf(harness).task.state).toBe('waiting_answers');

    // A second fire — a redelivered timer — finds the reminder sent and does nothing.
    await fireNow(harness, { aggregate: 'question', id: question.id, kind: 'question_reminder' });
    expect(reminderMessages(harness)).toHaveLength(1);
    expect((await harness.store.questions.load({} as never, question.id))?.remindersSent).toBe(1);

    // …and the escalation still comes at the deadline, after its reminder.
    moveTo(harness, MONDAY_1600);
    await harness.drain();
    expect(eventsOf(harness, 'task.question.expired')).toHaveLength(1);
    expect(reminderMessages(harness)).toHaveLength(1);
  });

  it('reminds nobody about a question answered before its reminder was due', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);
    harness.script('refinement', completedRun(REFINED_SPEC));
    moveTo(harness, '2026-06-08T10:00:00.000Z');
    await answerTaskQuestion(harness.commands, {
      questionId: question.id,
      answer: 'EUR',
      userId: USER,
      role: 'member',
      channel: 'ticket',
    });
    await harness.drain();

    moveTo(harness, MONDAY_1200);
    await harness.drain();
    await fireNow(harness, { aggregate: 'question', id: question.id, kind: 'question_reminder' });
    expect(reminderMessages(harness)).toHaveLength(0);
    expect(reminders(harness)).toHaveLength(0);
    expect((await harness.store.questions.load({} as never, question.id))?.remindersSent).toBe(0);
  });

  it('reminds nobody about a question answered after the timer fired and before the post', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);
    harness.script('refinement', completedRun(REFINED_SPEC));
    moveTo(harness, MONDAY_1200);
    // The timer fires and enqueues the notification; the answer lands before the duty runs.
    const handler = harness.jobs.handlers.get(JOB_QUEUES.deadlineSweep);
    await handler?.({
      id: 'reminder-fired',
      queue: JOB_QUEUES.deadlineSweep,
      data: { aggregate: 'question', id: question.id, kind: 'question_reminder' },
      signal: AbortSignal.abort(),
    });
    await answerTaskQuestion(harness.commands, {
      questionId: question.id,
      answer: 'EUR',
      userId: USER,
      role: 'member',
      channel: 'ticket',
    });
    await harness.drain();
    // The timer counted what it raised; the duty re-checked the question and posted nothing.
    expect((await harness.store.questions.load({} as never, question.id))?.remindersSent).toBe(1);
    expect(reminderMessages(harness)).toHaveLength(0);
    expect(reminders(harness)).toHaveLength(0);
  });

  it('reminds about a waiting approval five times, at (n − ½) question timeouts, and then is quiet (S-27.1)', async () => {
    const { harness, approval } = await planApprovalOnFriday();
    const sentOf = async () =>
      (await harness.store.approvals.load({} as never, approval.id))?.approval.remindersSent;
    const schedule = [
      '2026-06-08T12:00:00.000Z',
      '2026-06-09T12:00:00.000Z',
      '2026-06-10T12:00:00.000Z',
      '2026-06-11T12:00:00.000Z',
      '2026-06-12T12:00:00.000Z',
    ];
    for (const [index, at] of schedule.entries()) {
      // One millisecond before: the n-th is not due, and nothing moves (the boundary's near side).
      moveTo(harness, new Date(Date.parse(at) - 1).toISOString());
      await harness.drain();
      expect(reminderMessages(harness), `before reminder ${index + 1}`).toHaveLength(index);
      expect(await sentOf()).toBe(index);
      moveTo(harness, at);
      await harness.drain();
      expect(reminderMessages(harness), `reminder ${index + 1}`).toHaveLength(index + 1);
      expect(await sentOf()).toBe(index + 1);
      // The first reminder's cause is unchanged since WP-84; each later one is its own.
      expect(reminders(harness)[index]?.causeEventId).toBe(
        reminderCauseId('approval', approval.id, index + 1),
      );
    }
    expect(reminderCauseId('approval', approval.id, 1)).toBe(
      reminderCauseId('approval', approval.id),
    );
    expect(new Set(reminders(harness).map((row) => row.causeEventId)).size).toBe(5);
    const posted = reminderMessages(harness);
    expect(posted[0]?.markdown).toContain('Still waiting for a decision');
    expect(posted[0]?.approval).toBeUndefined();
    // The reminder row names its approval (what a re-post re-checks) and carries no message
    // address, so the settled-approval edit — which reads only rows with one — never picks it.
    expect(reminders(harness)[0]?.approvalId).toBe(approval.id);
    expect(reminders(harness)[0]?.messageRef).toBeNull();

    // After the fifth: no timer is left, a redelivered one does nothing, and the approval waits.
    expect(deadlineJobs(harness)).toEqual([]);
    await fireNow(harness, { aggregate: 'approval', id: approval.id, kind: 'approval_reminder' });
    moveTo(harness, '2026-06-19T16:00:00.000Z');
    await harness.drain();
    expect(reminderMessages(harness)).toHaveLength(5);
    expect(await sentOf()).toBe(5);
    expect((await harness.store.approvals.load({} as never, approval.id))?.approval.status).toBe(
      'pending',
    );
    expect(taskOf(harness).task.state).toBe('waiting_approval');
  });

  /**
   * S-31.5 (TD-039 decision 5): each reminder of an approval tells the task's owner on a row of its
   * own — keyed by `reminderCauseId(…, ordinal)` — decided before the count, so the second through
   * the fifth are not collapsed onto the first's key; and a redelivered timer writes nothing new.
   */
  it('the n-th approval reminder writes its own row', async () => {
    const { harness, approval } = await planApprovalOnFriday();
    const OWNER = '00000000-0000-4000-8000-0000000000d1' as Id;
    const CHANNEL = '00000000-0000-4000-8000-0000000000e1' as Id;
    const taskId = taskOf(harness).task.id;
    expect(
      await harness.store.tasks.saveOwner({} as never, taskId, {
        expected: { ownerUserId: null, ticketAssignee: null },
        next: {
          ownerUserId: OWNER,
          ownerSource: 'platform',
          ownerChangedAt: FRIDAY_1600 as IsoDateTime,
          ticketAssignee: null,
        },
      }),
    ).toBe(true);
    harness.personal.store.seedChannel({ id: CHANNEL, provider: 'fake-notification' });
    harness.personal.store.seedUser(OWNER, { email: 'owner@example.test', emailVerified: true });
    const personalReminders = () =>
      harness.personal.store.rows.filter((row) => row.notificationClass === 'reminder');
    const schedule = [
      '2026-06-08T12:00:00.000Z',
      '2026-06-09T12:00:00.000Z',
      '2026-06-10T12:00:00.000Z',
      '2026-06-11T12:00:00.000Z',
      '2026-06-12T12:00:00.000Z',
    ];
    for (const [index, at] of schedule.entries()) {
      moveTo(harness, at);
      await harness.drain();
      // One more row per reminder, under the reminder's own ordinal.
      expect(personalReminders(), `reminder ${index + 1}`).toHaveLength(index + 1);
      expect(personalReminders()[index]?.causeKey).toBe(
        `reminder:${reminderCauseId('approval', approval.id, index + 1)}`,
      );
      expect(personalReminders()[index]?.status).toBe('delivered');
    }
    expect(new Set(personalReminders().map((row) => row.causeKey)).size).toBe(5);
    expect(personalReminders().every((row) => row.userId === OWNER)).toBe(true);
    // Each one reached the owner, as the platform's text.
    const sent = harness.personal.channels.delivered;
    expect(sent).toHaveLength(5);
    expect(sent.every((message) => message.recipient === 'owner@example.test')).toBe(true);
    expect(sent[0]?.subject).toBe('ACME-1 is still waiting for you');
    // A redelivered timer after the fifth: no sixth row, no sixth message.
    await fireNow(harness, { aggregate: 'approval', id: approval.id, kind: 'approval_reminder' });
    await harness.drain();
    expect(personalReminders()).toHaveLength(5);
    expect(harness.personal.channels.delivered).toHaveLength(5);
  });

  it('arms the next reminder only after the current one’s count has committed (S-27.1)', async () => {
    const { harness, approval } = await planApprovalOnFriday();
    // What the store held when the next reminder was armed: the count must already read 1.
    const countAtArm: number[] = [];
    const jobs = harness.jobs as { enqueue: PipelineHarness['jobs']['enqueue'] };
    const enqueue = jobs.enqueue.bind(harness.jobs);
    jobs.enqueue = (async (request: EnqueueRequest) => {
      const data = (request.data ?? {}) as unknown as Partial<DeadlineSweepData>;
      if (request.queue === JOB_QUEUES.deadlineSweep && data.kind === 'approval_reminder') {
        countAtArm.push(
          (await harness.store.approvals.load({} as never, approval.id))?.approval
            .remindersSent as number,
        );
      }
      return enqueue(request);
    }) as typeof jobs.enqueue;
    moveTo(harness, MONDAY_1200);
    await harness.drain();
    expect(countAtArm).toEqual([1]);
    const [next] = deadlineJobs(harness);
    expect(next?.data).toEqual({
      aggregate: 'approval',
      id: approval.id,
      kind: 'approval_reminder',
    });
    expect(next?.singletonKey).toBe(`approval:${approval.id}:approval_reminder`);
    expect(next?.startAfter?.toISOString()).toBe('2026-06-09T12:00:00.000Z');
  });

  it('re-arms an approval reminder that fired early at its own instant, counting nothing', async () => {
    const { harness, approval } = await planApprovalOnFriday();
    moveTo(harness, MONDAY_1159);
    await fireNow(harness, { aggregate: 'approval', id: approval.id, kind: 'approval_reminder' });
    expect(reminderMessages(harness)).toHaveLength(0);
    expect(
      (await harness.store.approvals.load({} as never, approval.id))?.approval.remindersSent,
    ).toBe(0);
  });

  it('withholds an approval reminder when the decision lands after the timer fired and before the post', async () => {
    const { harness, approval } = await planApprovalOnFriday();
    moveTo(harness, MONDAY_1200);
    const handler = harness.jobs.handlers.get(JOB_QUEUES.deadlineSweep);
    await handler?.({
      id: 'approval-reminder-fired',
      queue: JOB_QUEUES.deadlineSweep,
      data: { aggregate: 'approval', id: approval.id, kind: 'approval_reminder' },
      signal: AbortSignal.abort(),
    });
    await decideTaskApproval(harness.commands, {
      approvalId: approval.id,
      decision: 'approved',
      userId: USER,
      role: 'maintainer',
      subjectArtifactId: await shownPlanOf(harness, approval.id),
    });
    await harness.drain();
    // The timer counted what it raised; the duty re-checked the approval and posted nothing.
    expect(
      (await harness.store.approvals.load({} as never, approval.id))?.approval.remindersSent,
    ).toBe(1);
    expect(reminderMessages(harness)).toHaveLength(0);
    expect(reminders(harness)).toHaveLength(0);
    // …and the second reminder, armed after the count, finds the approval decided.
    moveTo(harness, '2026-06-09T12:00:00.000Z');
    await harness.drain();
    expect(reminderMessages(harness)).toHaveLength(0);
  });

  /**
   * BACKLOG 1480, the coordinator's ruling: no reminder while the task is paused, a resume goes back
   * to the wait (never past it), the schedule resumes with the pause taken out, and a decision made
   * during the pause is followed when the task is resumed.
   */
  describe('while the task is paused (BACKLOG 1480)', () => {
    const MONDAY_1000 = '2026-06-08T10:00:00.000Z';
    const TUESDAY_1000 = '2026-06-09T10:00:00.000Z';
    const TUESDAY_1200 = '2026-06-09T12:00:00.000Z';
    const sentOf = async (harness: PipelineHarness, id: Id) =>
      (await harness.store.approvals.load({} as never, id))?.approval.remindersSent;

    it('sends no reminder while paused, resumes into the wait, and resumes the schedule with the pause taken out', async () => {
      const { harness, approval } = await planApprovalOnFriday();
      const taskId = taskOf(harness).task.id;
      moveTo(harness, MONDAY_1000);
      await pauseTaskCommand(harness.humanCommands, { taskId, userId: USER });
      expect(taskOf(harness).task.state).toBe('paused');

      // The first reminder's instant passes while the task is paused: the timer settles, silent.
      moveTo(harness, MONDAY_1200);
      await harness.drain();
      expect(reminderMessages(harness)).toHaveLength(0);
      expect(await sentOf(harness, approval.id)).toBe(0);
      expect(deadlineJobs(harness)).toEqual([]);

      // A whole working day later, a resume: back to the wait, the stage not entered.
      moveTo(harness, TUESDAY_1000);
      const runsBefore = harness.specs.length;
      await resumeTaskCommand(harness.humanCommands, { taskId, userId: USER });
      await harness.drain();
      expect(taskOf(harness).task.state).toBe('waiting_approval');
      expect(harness.specs.length).toBe(runsBefore);
      expect((await harness.store.approvals.load({} as never, approval.id))?.approval.status).toBe(
        'pending',
      );
      // Monday 12:00 plus the eight working hours the task spent paused (Mon 10–17, Tue 9–10).
      expect(deadlineJobs(harness).map((job) => [job.data, job.startAfter?.toISOString()])).toEqual(
        [[{ aggregate: 'approval', id: approval.id, kind: 'approval_reminder' }, TUESDAY_1200]],
      );

      moveTo(harness, '2026-06-09T11:59:59.999Z');
      await harness.drain();
      expect(reminderMessages(harness)).toHaveLength(0);
      moveTo(harness, TUESDAY_1200);
      await harness.drain();
      expect(reminderMessages(harness)).toHaveLength(1);
      expect(await sentOf(harness, approval.id)).toBe(1);
      // The count is what was sent, so the cap is still five: the next is the second, a day on.
      expect(deadlineJobs(harness)[0]?.startAfter?.toISOString()).toBe('2026-06-10T12:00:00.000Z');
    });

    it('withholds a reminder raised just before the pause, when it would be posted', async () => {
      const { harness, approval } = await planApprovalOnFriday();
      const taskId = taskOf(harness).task.id;
      moveTo(harness, MONDAY_1200);
      // The timer fires and enqueues the notification; the pause lands before the duty runs.
      await harness.jobs.handlers.get(JOB_QUEUES.deadlineSweep)?.({
        id: 'approval-reminder-before-pause',
        queue: JOB_QUEUES.deadlineSweep,
        data: { aggregate: 'approval', id: approval.id, kind: 'approval_reminder' },
        signal: AbortSignal.abort(),
      });
      await pauseTaskCommand(harness.humanCommands, { taskId, userId: USER });
      await harness.drain();
      expect(await sentOf(harness, approval.id)).toBe(1);
      expect(reminderMessages(harness)).toHaveLength(0);
      expect(reminders(harness)).toHaveLength(0);
    });

    it('follows a decision made while the task was paused, when it is resumed', async () => {
      const { harness, approval } = await planApprovalOnFriday();
      const taskId = taskOf(harness).task.id;
      moveTo(harness, MONDAY_1000);
      await pauseTaskCommand(harness.humanCommands, { taskId, userId: USER });
      moveTo(harness, '2026-06-08T11:00:00.000Z');
      await decideTaskApproval(harness.commands, {
        approvalId: approval.id,
        decision: 'approved',
        userId: USER,
        role: 'maintainer',
        subjectArtifactId: await shownPlanOf(harness, approval.id),
      });
      await harness.drain();
      // Decided, but the task was not waiting: nothing moved yet.
      expect(taskOf(harness).task.state).toBe('paused');
      expect(harness.specs.some((spec) => spec.stage === 'implementation')).toBe(false);

      moveTo(harness, '2026-06-08T11:30:00.000Z');
      await resumeTaskCommand(harness.humanCommands, { taskId, userId: USER });
      await harness.drain();
      expect(taskOf(harness).task.state).not.toBe('waiting_approval');
      expect(taskOf(harness).task.state).not.toBe('paused');
      expect(harness.specs.some((spec) => spec.stage === 'implementation')).toBe(true);
    });

    /**
     * The review of #113: a take-over of a waiting task and a hand-back at Implementation would
     * have skipped the approval; so would a take-over left to time out into `needs_human`. Every
     * human entry is refused while the approval is pending, and the resume goes back to the wait.
     */
    it('refuses a hand-back of a taken-over waiting task, naming the approval', async () => {
      const { harness, approval } = await planApprovalOnFriday();
      const taskId = taskOf(harness).task.id;
      moveTo(harness, MONDAY_1000);
      await takeOverTaskCommand(harness.humanCommands, {
        taskId,
        userId: USER,
        authorName: 'Ada',
        tarball: false,
      });
      await harness.drain();
      expect(taskOf(harness).task.state).toBe('paused');
      const runsBefore = harness.specs.length;
      const handedBack = handBackTaskCommand(harness.humanCommands, {
        taskId,
        userId: USER,
        stage: 'implementation' as Slug,
        summary: 'I wrote the plan myself',
      });
      await expect(handedBack).rejects.toThrow(ApprovalPendingError);
      await expect(handedBack).rejects.toThrow(approval.id);
      await harness.drain();
      expect(taskOf(harness).task.state).toBe('paused');
      expect(harness.specs.length).toBe(runsBefore);
    });

    it('refuses a hand-back after the take-over timed out into needs_human, and resumes into the wait', async () => {
      const { harness, approval } = await planApprovalOnFriday();
      const taskId = taskOf(harness).task.id;
      moveTo(harness, MONDAY_1000);
      await takeOverTaskCommand(harness.humanCommands, {
        taskId,
        userId: USER,
        authorName: 'Ada',
        tarball: false,
      });
      await harness.drain();
      // Five working days with no command from the holder: the take-over escalates.
      moveTo(harness, '2026-06-15T10:00:00.000Z');
      await harness.drain();
      expect(taskOf(harness).task.state).toBe('needs_human');
      expect((await harness.store.approvals.load({} as never, approval.id))?.approval.status).toBe(
        'pending',
      );
      await expect(
        handBackTaskCommand(harness.humanCommands, {
          taskId,
          userId: USER,
          stage: 'implementation' as Slug,
          summary: 'carry on',
        }),
      ).rejects.toThrow(ApprovalPendingError);
      // BACKLOG 1481: a return or a rework is no way round it either.
      await expect(
        returnToStageCommand(harness.humanCommands, {
          taskId,
          userId: USER,
          stage: 'refinement' as Slug,
          reason: 'start again',
        }),
      ).rejects.toThrow(ApprovalPendingError);
      await expect(
        reworkStageCommand(harness.humanCommands, {
          taskId,
          userId: USER,
          stage: 'refinement' as Slug,
          instructions: 'start again',
        }),
      ).rejects.toThrow(ApprovalPendingError);
      expect(taskOf(harness).task.state).toBe('needs_human');
      await resumeTaskCommand(harness.humanCommands, { taskId, userId: USER });
      await harness.drain();
      expect(taskOf(harness).task.state).toBe('waiting_approval');
    });

    it('refuses a retry of the stage while paused, naming the approval', async () => {
      const { harness, approval } = await planApprovalOnFriday();
      const task = taskOf(harness).task;
      moveTo(harness, MONDAY_1000);
      await pauseTaskCommand(harness.humanCommands, { taskId: task.id, userId: USER });
      await expect(
        retryStageCommand(harness.humanCommands, {
          taskId: task.id,
          userId: USER,
          stage: task.currentStage as Slug,
        }),
      ).rejects.toThrow(approval.id);
      expect(taskOf(harness).task.state).toBe('paused');
    });
  });

  it('reminds nobody about an approval a maintainer decided first', async () => {
    const { harness, approval } = await planApprovalOnFriday();
    moveTo(harness, '2026-06-08T09:30:00.000Z');
    await decideTaskApproval(harness.commands, {
      approvalId: approval.id,
      decision: 'approved',
      userId: USER,
      role: 'maintainer',
      subjectArtifactId: await shownPlanOf(harness, approval.id),
    });
    await harness.drain();

    moveTo(harness, MONDAY_1200);
    await harness.drain();
    await fireNow(harness, { aggregate: 'approval', id: approval.id, kind: 'approval_reminder' });
    expect(reminderMessages(harness)).toHaveLength(0);
    expect(
      (await harness.store.approvals.load({} as never, approval.id))?.approval.remindersSent,
    ).toBe(0);
  });

  /**
   * **A re-post re-checks the question** (WP-84 review round 1, backlog 292). A row an earlier
   * attempt recorded and never delivered — planted here as that attempt left it — is re-posted by
   * the recovery pass through the wake-up it rebuilds from the row; for an answered question the
   * duty posts nothing and closes the row withheld (review round 2).
   */
  const repostPass = async (harness: PipelineHarness) => {
    const none = async () => [];
    const marked = new Set<string>();
    await runStrandedRecovery({
      store: {
        strandedBootstraps: none,
        markBootstrapAttempt: async () => {},
        endBootstrap: async () => {},
        strandedAsks: none,
        markAskAttempt: async () => {},
        endAsk: async () => {},
        strandedHistoryRecords: none,
        markHistoryRecordAttempt: async () => {},
        endHistoryRecord: async () => {},
        strandedCurations: none,
        markCurationAttempt: async () => {},
        endCuration: async () => {},
        asksWithEndedRun: none,
      },
      unitOfWork: harness.memory,
      jobs: harness.jobs,
      clock: harness.clock,
      graceMs: 60_000,
      notifications: {
        store: {
          // The memory twin of the SQL predicate (`postgres-notification-repost-store.ts`).
          undeliveredImmediate: async (_tx, query) =>
            harness.notifications.rows.filter(
              (row) =>
                row.deliveredAt === null &&
                row.plannedDelivery === 'immediate' &&
                row.digestDay === null &&
                !marked.has(row.id) &&
                row.createdAt < query.before,
            ),
          markRepostAttempt: async (_tx, mark) => {
            marked.add(mark.id);
          },
          withholdRepost: async (tx, input) =>
            harness.notifications.markWithheld(tx, { ids: [input.id], at: input.at }),
        },
      },
    });
    await harness.drain();
    return marked;
  };

  const plantUndelivered = async (
    harness: PipelineHarness,
    input: {
      readonly cause: string;
      readonly notificationClass: 'question' | 'reminder';
      readonly questionId: Id;
    },
  ) => {
    await harness.memory.transaction(async (scope) =>
      harness.notifications.record(scope.tx, {
        id: input.cause as Id,
        projectId: PROJECT,
        taskId: taskOf(harness).task.id,
        questionId: input.questionId,
        notificationClass: input.notificationClass,
        causeEventId: input.cause as Id,
        title: 'ACME-1 is waiting for an answer',
        detail: 'Which currency?',
        url: null,
        urgent: false,
        plannedDelivery: 'immediate',
        mode: 'normal',
        createdAt: harness.clock.now() as IsoDateTime,
        redactionCount: 0,
      }),
    );
  };
  /**
   * Past the re-post bound: the planted row is the outbound retry window old. It was 16:50, 48
   * minutes after the row; BD-034's follow-ups moved the window to the long provider retry's, so the
   * instant moves with the constant rather than with a remembered number.
   */
  const REPOST_AT = new Date(
    Date.parse('2026-06-05T16:50:00.000Z') - 48 * 60_000 + IMMEDIATE_UNDELIVERED_AFTER_MS,
  ).toISOString();
  const REPOST_AGAIN_AT = new Date(Date.parse(REPOST_AT) + 60 * 60_000).toISOString();
  const QUESTION_CAUSE = '00000000-0000-4000-9000-0000000084a1';
  const REMINDER_CAUSE = '00000000-0000-4000-9000-0000000084a2';
  const plantedMessages = (harness: PipelineHarness) =>
    (harness.communication?.messages ?? []).filter((message) =>
      message.markdown.includes('Which currency?'),
    );

  it('re-posts an undelivered question row while the question is open (the control)', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);
    await plantUndelivered(harness, {
      cause: QUESTION_CAUSE,
      notificationClass: 'question',
      questionId: question.id,
    });
    const before = plantedMessages(harness).length;
    moveTo(harness, REPOST_AT);
    const marked = await repostPass(harness);
    expect(marked.has(QUESTION_CAUSE)).toBe(true);
    expect(plantedMessages(harness).length).toBe(before + 1);
    expect(harness.notifications.rows.find((row) => row.id === QUESTION_CAUSE)?.deliveredAs).toBe(
      'immediate',
    );
  });

  it('sends nothing when the question was answered before the re-post, and closes the row withheld', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);
    await plantUndelivered(harness, {
      cause: QUESTION_CAUSE,
      notificationClass: 'question',
      questionId: question.id,
    });
    harness.script('refinement', completedRun(REFINED_SPEC));
    await answerTaskQuestion(harness.commands, {
      questionId: question.id,
      answer: 'EUR',
      userId: USER,
      role: 'member',
      channel: 'ticket',
    });
    await harness.drain();
    const before = plantedMessages(harness).length;
    moveTo(harness, REPOST_AT);
    const marked = await repostPass(harness);
    // The pass tried once (the mark); the duty re-checked the question and posted nothing.
    expect(marked.has(QUESTION_CAUSE)).toBe(true);
    expect(plantedMessages(harness).length).toBe(before);
    // Round 2: closed as withheld — not sent, and not counted as lost by the gauge.
    expect(harness.notifications.rows.find((row) => row.id === QUESTION_CAUSE)?.deliveredAs).toBe(
      'withheld',
    );
  });

  it('sends nothing when a reminder is re-posted after its question was answered', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);
    await plantUndelivered(harness, {
      cause: REMINDER_CAUSE,
      notificationClass: 'reminder',
      questionId: question.id,
    });
    harness.script('refinement', completedRun(REFINED_SPEC));
    await answerTaskQuestion(harness.commands, {
      questionId: question.id,
      answer: 'EUR',
      userId: USER,
      role: 'member',
      channel: 'ticket',
    });
    await harness.drain();
    const before = plantedMessages(harness).length;
    moveTo(harness, REPOST_AT);
    const marked = await repostPass(harness);
    expect(marked.has(REMINDER_CAUSE)).toBe(true);
    expect(plantedMessages(harness).length).toBe(before);
    // Round 2: closed as withheld — not sent, and not counted as lost by the gauge.
    expect(harness.notifications.rows.find((row) => row.id === REMINDER_CAUSE)?.deliveredAs).toBe(
      'withheld',
    );
  });

  /**
   * **The production link, end to end** (WP-84 review round 2): the `task.question.asked` handler
   * puts `question_id` on the wake-up, the duty records it on the row, and a later attempt of the
   * same wake-up re-checks the question by it. The first post fails (the chat is down), the question
   * is answered, and the job's retry — the handler's own payload, replayed — posts nothing and
   * closes the row withheld.
   */
  it('records the question on the row from the handler’s wake-up, and a retry after the answer posts nothing', async () => {
    let chatDown = true;
    const questionPosts: string[] = [];
    const { harness } = harnessWith({
      communication: {
        // A question goes out through `postQuestion` since WP-88 (backlog 195).
        postQuestion: async (
          thread: { channel: string; thread_id: string },
          _question: unknown,
          body: { markdown?: string },
        ) => {
          if ((body.markdown ?? '').includes('Which currency?')) {
            if (chatDown) {
              throw new Error('chat provider unavailable');
            }
            questionPosts.push(body.markdown ?? '');
          }
          return {
            provider: 'fake-chat',
            channel: thread.channel,
            message_id: `m-${questionPosts.length}`,
            thread_id: thread.thread_id,
            url: null,
          };
        },
      },
      runs: { ...happyRuns(), refinement: completedRun(ASKING_SPEC) },
    });
    // Start the workers, then watch what the outbound worker is handed: the wake-up exactly as the
    // handler built it (the recording queue forgets a job once a worker takes it).
    await harness.drain();
    const outbound = harness.jobs.handlers.get(JOB_QUEUES.pipelineOutbound) as JobHandler;
    const handed: JobData[] = [];
    // The recording queue's map is mutable underneath its read-only type; this test replaces one
    // worker with a wrapper that records what it is handed and then does exactly the same.
    (harness.jobs.handlers as Map<string, JobHandler>).set(
      JOB_QUEUES.pipelineOutbound,
      async (job) => {
        handed.push(job.data as JobData);
        return outbound(job);
      },
    );
    moveTo(harness, FRIDAY_1600);
    await expect(harness.publish([ticketMatched()])).rejects.toThrow(/chat provider unavailable/);
    await harness.drain();
    const [asked] = eventsOf(harness, 'task.question.asked');
    const questionId = (asked as NonNullable<typeof asked>).payload.question.id;

    // The handler's payload carries the question, and the duty recorded it on the row.
    const wakeUp = handed.find(
      (data) => (data as { notification_class?: string }).notification_class === 'question',
    );
    expect((wakeUp as { question_id?: string } | undefined)?.question_id).toBe(questionId);
    const row = harness.notifications.rows.find((entry) => entry.notificationClass === 'question');
    expect(row?.questionId).toBe(questionId);
    expect(row?.deliveredAt).toBeNull();

    harness.script('refinement', completedRun(REFINED_SPEC));
    await answerTaskQuestion(harness.commands, {
      questionId,
      answer: 'EUR',
      userId: USER,
      role: 'member',
      channel: 'ticket',
    });
    await harness.drain();

    chatDown = false;
    await outbound({
      id: 'notify-retry',
      queue: JOB_QUEUES.pipelineOutbound,
      data: wakeUp as never,
      signal: AbortSignal.abort(),
    });
    // The human sees nothing; the row is closed withheld, not left for the gauge.
    expect(questionPosts).toEqual([]);
    const after = harness.notifications.rows.find((entry) => entry.id === row?.id);
    expect(after?.deliveredAs).toBe('withheld');
  });

  it('never re-posts a withheld row on a later pass', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);
    await plantUndelivered(harness, {
      cause: QUESTION_CAUSE,
      notificationClass: 'question',
      questionId: question.id,
    });
    harness.script('refinement', completedRun(REFINED_SPEC));
    await answerTaskQuestion(harness.commands, {
      questionId: question.id,
      answer: 'EUR',
      userId: USER,
      role: 'member',
      channel: 'ticket',
    });
    await harness.drain();
    moveTo(harness, REPOST_AT);
    expect((await repostPass(harness)).has(QUESTION_CAUSE)).toBe(true);
    moveTo(harness, REPOST_AGAIN_AT);
    // A fresh pass — a new mark set — finds nothing: the withheld row is terminal.
    expect((await repostPass(harness)).size).toBe(0);
  });

  it('keeps an answer an answer when a reminder is counted over a stale read', async () => {
    // The lost update the narrow write exists for: a reminder appends no event, so nothing but the
    // statement's own predicate orders it against an answer.
    const { harness, question } = await askedOnFriday();
    const before = await harness.store.questions.load({} as never, question.id);
    await harness.memory.transaction(async (scope) => {
      const answered = { ...(before as NonNullable<typeof before>), status: 'answered' as const };
      await harness.store.questions.save(scope.tx, answered);
    });
    const counted = await harness.memory.transaction(async (scope) =>
      harness.store.questions.recordReminder(scope.tx, { id: question.id, sent: 0 }),
    );
    expect(counted).toBe(false);
    const after = await harness.store.questions.load({} as never, question.id);
    expect(after?.status).toBe('answered');
    expect(after?.remindersSent).toBe(0);
  });
});

describe('a take-over’s inactivity timeout (product/19 §19, PROGRESS backlog 69)', () => {
  /** A task walked to `ready_for_merge` and taken over at 16:00 on Friday. */
  const takenOverOnFriday = async () => {
    const built = harnessWith();
    await built.harness.publish([ticketMatched()]);
    expect(taskOf(built.harness).task.state).toBe('ready_for_merge');
    moveTo(built.harness, FRIDAY_1600);
    await takeOverTaskCommand(built.harness.humanCommands, {
      taskId: taskOf(built.harness).task.id,
      userId: USER,
      authorName: 'Ada',
      tarball: false,
    });
    await built.harness.drain();
    return built;
  };

  /** Five working days of 8 hours from Friday 16:00: 1 h Friday, 8 h × 4 (Mon–Thu), 7 h Friday. */
  const FIVE_WORKING_DAYS_LATER = '2026-06-12T16:00:00.000Z';

  it('escalates after five working days, not five calendar days (criterion 5)', async () => {
    const { harness } = await takenOverOnFriday();
    expect(taskOf(harness).task.state).toBe('paused');
    expect(takeOverDeadline(harness.calendar, FRIDAY_1600 as IsoDateTime)).toBe(
      FIVE_WORKING_DAYS_LATER,
    );
    const armed = deadlineJobs(harness);
    expect(armed.map((request) => request.data)).toEqual([
      { aggregate: 'task', id: taskOf(harness).task.id, kind: 'take_over_inactivity' },
    ]);
    expect(armed[0]?.startAfter?.toISOString()).toBe(FIVE_WORKING_DAYS_LATER);

    const data: DeadlineSweepData = {
      aggregate: 'task',
      id: taskOf(harness).task.id,
      kind: 'take_over_inactivity',
    };
    // Wednesday 16:00 is five *calendar* days; one millisecond before the deadline is the boundary.
    moveTo(harness, '2026-06-10T16:00:00.000Z');
    await fireNow(harness, data);
    moveTo(harness, '2026-06-12T15:59:59.999Z');
    await fireNow(harness, data);
    expect(taskOf(harness).task.state).toBe('paused');
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(0);

    moveTo(harness, FIVE_WORKING_DAYS_LATER);
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('needs_human');
    const escalations = eventsOf(harness, 'task.escalated');
    expect(escalations).toHaveLength(1);
    expect(escalations[0]?.payload.reason).toBe(
      `the take-over was inactive for ${TAKE_OVER_INACTIVITY_TIMEOUT}`,
    );
    expect(escalations[0]?.payload.blocker_brief).toContain('agentic/acme-1');

    // And once: the task is no longer paused, so a later fire owes nothing.
    await fireNow(harness, data);
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(1);

    // The brief says "hand it back", and the escalated task accepts exactly that (backlog 163).
    expect(escalations[0]?.payload.blocker_brief).toContain('Hand it back');
    await handBackTaskCommand(harness.humanCommands, {
      taskId: data.id,
      userId: USER,
      stage: 'code_review' as Slug,
      summary: 'back from holiday',
    });
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('ready_for_merge');
  });

  it('is cancelled by hand-back: the timer fires and finds nobody holding the task', async () => {
    const { harness } = await takenOverOnFriday();
    moveTo(harness, '2026-06-09T11:00:00.000Z');
    await handBackTaskCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
      stage: 'code_review' as Slug,
      summary: 'fixed the rounding by hand',
    });
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('ready_for_merge');

    moveTo(harness, FIVE_WORKING_DAYS_LATER);
    await harness.drain();
    // What is **pending**, on purpose: the timer fired and took itself off, and nothing re-armed it
    // (WP-128 read this one; an absence of an *enqueue* would read `jobs.history`).
    expect(
      deadlineJobs(harness).filter(
        (request) => (request.data as DeadlineSweepData).kind === 'take_over_inactivity',
      ),
    ).toEqual([]);
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(0);
    expect(taskOf(harness).task.state).toBe('ready_for_merge');
  });

  it('resets on the holder’s own command, and not on anybody else’s (WP-44, PROGRESS backlog 167)', async () => {
    const { harness } = await takenOverOnFriday();
    const taskId = taskOf(harness).task.id;
    const WEDNESDAY_1100 = '2026-06-10T11:00:00.000Z' as IsoDateTime;
    // The negative first: a command by somebody who does not hold the task, on Thursday, after
    // the holder's — it must not move the clock past the holder's own activity.
    harness.recordHumanAction({ taskId, userId: USER, at: WEDNESDAY_1100 });
    harness.recordHumanAction({
      taskId,
      userId: '00000000-0000-4000-8000-00000000beef' as Id,
      at: '2026-06-11T11:00:00.000Z' as IsoDateTime,
    });
    const reset = takeOverDeadline(harness.calendar, WEDNESDAY_1100);
    // Five working days from Wednesday 11:00 is the next Wednesday 11:00 — not Thursday's, which
    // is what the bystander's row would have produced.
    expect(reset).toBe('2026-06-17T11:00:00.000Z');

    // The fire at the take-over's own deadline finds a take-over that is not quiet yet.
    moveTo(harness, FIVE_WORKING_DAYS_LATER);
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('paused');
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(0);
    // …and re-armed for the holder's last activity, with no new arming path.
    expect(
      deadlineJobs(harness)
        .filter((request) => (request.data as DeadlineSweepData).kind === 'take_over_inactivity')
        .at(-1)
        ?.startAfter?.toISOString(),
    ).toBe(reset);

    moveTo(harness, '2026-06-17T10:59:59.999Z');
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('paused');

    moveTo(harness, reset);
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('needs_human');
    const brief = eventsOf(harness, 'task.escalated')[0]?.payload.blocker_brief ?? '';
    expect(brief).toContain(`no command from them on this task since ${WEDNESDAY_1100}`);
  });

  it('is not reset by a bystander alone: the take-over’s own deadline still escalates', async () => {
    const { harness } = await takenOverOnFriday();
    const taskId = taskOf(harness).task.id;
    harness.recordHumanAction({
      taskId,
      userId: '00000000-0000-4000-8000-00000000beef' as Id,
      at: '2026-06-10T11:00:00.000Z' as IsoDateTime,
    });
    moveTo(harness, FIVE_WORKING_DAYS_LATER);
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('needs_human');
  });

  it('counts from the take-over the task holds now, not from one that was handed back', async () => {
    const { harness } = await takenOverOnFriday();
    const taskId = taskOf(harness).task.id;
    moveTo(harness, '2026-06-09T11:00:00.000Z');
    await handBackTaskCommand(harness.humanCommands, {
      taskId,
      userId: USER,
      stage: 'code_review' as Slug,
      summary: 'handing it back',
    });
    await harness.drain();
    // Taken again on Wednesday at 10:00: five working days from *then* is the following Wednesday.
    moveTo(harness, '2026-06-10T10:00:00.000Z');
    await takeOverTaskCommand(harness.humanCommands, {
      taskId,
      userId: USER,
      authorName: 'Ada',
      tarball: false,
    });
    await harness.drain();

    // The first take-over's deadline passes: its timer re-validates against the second.
    moveTo(harness, FIVE_WORKING_DAYS_LATER);
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('paused');
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(0);

    moveTo(harness, '2026-06-17T10:00:00.000Z');
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('needs_human');
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(1);
  });
});

describe('the workpad follows state, not the wake-up (criterion 6)', () => {
  const BRANCH_LINE = 'git fetch && git checkout agentic/acme-1';

  it('keeps the branch line on the render the take-over’s own escalation causes', async () => {
    const { harness, workpads } = harnessWith();
    await harness.publish([ticketMatched()]);
    moveTo(harness, FRIDAY_1600);
    await takeOverTaskCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
      authorName: 'Ada',
      tarball: false,
    });
    await harness.drain();
    expect(workpads.renders.at(-1)).toContain(BRANCH_LINE);
    const beforeEscalation = workpads.renders.length;

    moveTo(harness, '2026-06-12T16:00:00.000Z');
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('needs_human');
    // A render was woken by `task.escalated` — a wake-up that carries no branch — and it still
    // tells the person holding the task where their work is, beside the escalation.
    expect(workpads.renders.length).toBeGreaterThan(beforeEscalation);
    const escalated = workpads.renders.at(-1) as string;
    expect(escalated).toContain('**Needs a human**');
    expect(escalated).toContain('**Taken over by a human**');
    expect(escalated).toContain(BRANCH_LINE);
  });

  it('drops the block on the render after a hand-back', async () => {
    const { harness, workpads } = harnessWith();
    await harness.publish([ticketMatched()]);
    const taskId = taskOf(harness).task.id;
    await takeOverTaskCommand(harness.humanCommands, {
      taskId,
      userId: USER,
      authorName: 'Ada',
      tarball: false,
    });
    await harness.drain();
    expect(workpads.renders.at(-1)).toContain(BRANCH_LINE);
    await handBackTaskCommand(harness.humanCommands, {
      taskId,
      userId: USER,
      stage: 'code_review' as Slug,
      summary: 'done by hand',
    });
    await harness.drain();
    expect(workpads.renders.at(-1)).not.toContain('**Taken over by a human**');
  });
});

describe('deadline.sweep re-validation, directly', () => {
  const sweepOf = (harness: PipelineHarness) =>
    deadlineSweepHandler({
      unitOfWork: harness.memory,
      store: harness.store,
      eventStore: harness.memory.store,
      personalNotifications: harness.personal,
      jobs: harness.jobs,
      calendar: harness.calendar,
      settings: staticProjectSettings(() => harness.settings),
      ids: harness.ids,
      clock: harness.clock,
      redactor: exactSecretRedactor([]),
    });

  it('skips a wake-up it cannot read rather than failing it', async () => {
    const { harness } = harnessWith();
    await expect(
      sweepOf(harness)({
        id: 'job-x',
        queue: JOB_QUEUES.deadlineSweep,
        data: { aggregate: 'question', id: 'not-an-id', kind: 'question_timeout', extra: 1 },
        signal: AbortSignal.abort(),
      }),
    ).resolves.toBeUndefined();
    expect(deadlineJobs(harness)).toEqual([]);
  });

  it('re-arms an early fire no sooner than the floor, so two disagreeing clocks cannot spin it', async () => {
    const { harness, question } = await askedOnFriday();
    const before = deadlineJobs(harness).length;
    moveTo(harness, '2026-06-08T15:59:30.000Z');
    const data: DeadlineSweepData = {
      aggregate: 'question',
      id: question.id,
      kind: 'question_timeout',
    };
    await sweepOf(harness)({
      id: 'job-early',
      queue: JOB_QUEUES.deadlineSweep,
      data,
      signal: AbortSignal.abort(),
    });
    const rearmed = deadlineJobs(harness).slice(before);
    expect(rearmed).toHaveLength(1);
    expect(rearmed[0]?.singletonKey).toBe(deadlineKey(data));
    expect(rearmed[0]?.startAfter?.getTime()).toBe(
      Date.parse('2026-06-08T15:59:30.000Z') + DEADLINE_REARM_FLOOR_MS,
    );
  });

  it('settles a question that does not exist', async () => {
    const { harness } = harnessWith();
    await sweepOf(harness)({
      id: 'job-gone',
      queue: JOB_QUEUES.deadlineSweep,
      data: {
        aggregate: 'question',
        id: '00000000-0000-4000-8000-00000000dead',
        kind: 'question_timeout',
      },
      signal: AbortSignal.abort(),
    });
    expect(deadlineJobs(harness)).toEqual([]);
    expect(harness.events()).toEqual([]);
  });
});

describe('what an escalated wait tells a person to do, and that it works (backlog 163)', () => {
  it('names commands the expired question’s task accepts, and not the answer it refuses', async () => {
    const { harness, question } = await askedOnFriday();
    moveTo(harness, MONDAY_1600);
    await harness.drain();
    const brief = eventsOf(harness, 'task.escalated')[0]?.payload.blocker_brief ?? '';
    expect(brief).not.toContain('carry on from where it stopped');
    expect(brief).toContain('can no longer be answered');
    expect(brief).toContain('retry "refinement"');
    // The brief names the retry and no return: since backlog 483 a return out of `needs_human` is
    // accepted (the case below), but the retry is the command that asks afresh, and a brief that
    // offered both would have to explain the difference. Any wording of a return, not one phrase
    // (WP-56 review round 2: "…or return to a stage…" passed).
    expect(brief).not.toMatch(/\breturn\b/i);

    // The promise the old sentence made is refused by the aggregate…
    await expect(
      answerTaskQuestion(harness.commands, {
        questionId: question.id,
        answer: 'EUR',
        userId: USER,
        role: 'member',
        channel: 'ticket',
      }),
    ).rejects.toThrow(IllegalTransitionError);
    // The one the brief does name is accepted, and it asks afresh — a question that can be answered.
    await retryStageCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
      stage: 'refinement' as Slug,
    });
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('waiting_answers');
    expect(eventsOf(harness, 'task.question.asked')).toHaveLength(2);
  });

  it('accepts a return out of the expired question’s escalation too, with the person’s words (backlog 483)', async () => {
    // Until backlog 483 this was refused (`needs_human → returned` is not an edge) and the case
    // above pinned the refusal. The edge is still not in the table: the return leaves the
    // escalation through `task.resumed` and goes back in one aggregate decision.
    const { harness } = await askedOnFriday();
    moveTo(harness, MONDAY_1600);
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('needs_human');

    await returnToStageCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
      stage: 'refinement' as Slug,
      reason: 'The provider is EUR; ask nothing else.',
    });
    expect(taskOf(harness).task.iterationCounters.human_rounds).toBe(1);
    await harness.drain();
    // Refinement ran again — and, scripted to ask, asked a question that can be answered.
    expect(taskOf(harness).task.state).toBe('waiting_answers');
    expect(eventsOf(harness, 'task.question.asked')).toHaveLength(2);
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(1);
  });

  /**
   * An `expired` decision is **history** since S-27.1 (BD-006's 2026-11-07 amendment, item 4):
   * nothing on this build produces one, but an earlier build's may still be dispatched — queued at
   * the upgrade, or replayed — and its task must still end where it said, with a brief that works.
   * Planted here as that build left it: the row `expired`, the decision on the approval's stream.
   */
  const expireAsAnEarlierBuild = async (harness: PipelineHarness, approvalId: Id) => {
    const stored = await harness.store.approvals.load({} as never, approvalId);
    const approval = (stored as NonNullable<typeof stored>).approval;
    const at = harness.clock.now();
    await harness.memory.transaction(async (scope) =>
      harness.store.approvals.save(scope.tx, {
        ...(stored as NonNullable<typeof stored>),
        approval: { ...approval, status: 'expired', decidedAt: at, reason: 'deadline passed' },
      }),
    );
    await harness.publish([
      domainEventSchemasByType['task.approval.decided'].parse({
        id: '00000000-0000-4000-9000-0000000271e1',
        stream_type: 'approval',
        stream_id: approvalId,
        stream_seq: approval.sequence,
        correlation_id: approval.taskId,
        cause_event_id: null,
        actor: { kind: 'system', component: 'pipeline' },
        occurred_at: at,
        type: 'task.approval.decided',
        payload: {
          project_id: approval.projectId,
          task_id: approval.taskId,
          approval_id: approvalId,
          decision: 'expired',
          decided_by_user_id: null,
          reason: 'deadline passed',
        },
      }) as DomainEvent,
    ]);
  };

  it('names a retry for a plan approval an earlier build expired, which is accepted and asks again', async () => {
    const { harness } = harnessWith({
      runs: { ...happyRuns(), architecture: completedRun(PLAN('XL')) },
    });
    moveTo(harness, FRIDAY_1600);
    await harness.publish([ticketMatched()]);
    const [requested] = eventsOf(harness, 'task.approval.requested');
    moveTo(harness, MONDAY_1600);
    await harness.drain();
    // On this build Monday 16:00 expires nothing; the replayed decision is what escalates.
    expect(taskOf(harness).task.state).toBe('waiting_approval');
    await expireAsAnEarlierBuild(harness, requested?.payload.approval.id as Id);
    expect(taskOf(harness).task.state).toBe('needs_human');
    expect(eventsOf(harness, 'task.escalated')[0]?.payload.reason).toBe('the approval expired');
    const brief = eventsOf(harness, 'task.escalated')[0]?.payload.blocker_brief ?? '';
    expect(brief).not.toContain('Approve or reject it in the UI');
    expect(brief).toContain('retry "architecture"');
    // Any wording of a return, not one phrase (WP-56 review round 2: "…or return to a stage…" passed).
    expect(brief).not.toMatch(/\breturn\b/i);

    await expect(
      decideTaskApproval(harness.commands, {
        approvalId: requested?.payload.approval.id as Id,
        decision: 'approved',
        userId: USER,
        role: 'maintainer',
      }),
    ).rejects.toThrow(IllegalTransitionError);
    await retryStageCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
      stage: 'architecture' as Slug,
    });
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('waiting_approval');
    expect(eventsOf(harness, 'task.approval.requested')).toHaveLength(2);
  });

  it('says a budget retry after an earlier build’s expiry carries on without asking again — and it does', async () => {
    const shipped = materialiseAutonomy({
      level: 'autonomous',
      at: '2026-06-01T09:00:00.000Z' as IsoDateTime,
      appliedBy: null,
    });
    const { harness } = harnessWith({
      cost: true,
      settings: {
        autonomy: {
          ...shipped,
          policies: { ...shipped.policies, budget_approval_threshold_usd: 5 },
        },
      },
    });
    // Three finished tasks: an estimate asks only from three (S-28.16).
    harness.cost?.seedHistory(PROJECT, [
      { size: 'M', costUsd: 6 },
      { size: 'M', costUsd: 6 },
      { size: 'M', costUsd: 6 },
    ]);
    moveTo(harness, FRIDAY_1600);
    await harness.publish([ticketMatched()]);
    const [requested] = eventsOf(harness, 'task.approval.requested');
    moveTo(harness, MONDAY_1600);
    await expireAsAnEarlierBuild(harness, requested?.payload.approval.id as Id);
    const stage = taskOf(harness).task.currentStage as Slug;
    const brief = eventsOf(harness, 'task.escalated')[0]?.payload.blocker_brief ?? '';
    expect(brief).toContain(`retry "${stage}"`);
    expect(brief).toContain('without asking for the budget again');

    await retryStageCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
      stage,
    });
    await harness.drain();
    expect(eventsOf(harness, 'task.approval.requested')).toHaveLength(1);
    expect(taskOf(harness).task.state).toBe('ready_for_merge');
  });
});

describe('a finished task owes nobody an answer (re-validation, round 2)', () => {
  it('expires nothing on a task cancelled while it waited', async () => {
    const { harness, question } = await askedOnFriday();
    await cancelTaskCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
    });
    await harness.drain();
    moveTo(harness, MONDAY_1600);
    await harness.drain();
    expect(eventsOf(harness, 'task.question.expired')).toHaveLength(0);
    expect((await harness.store.questions.load({} as never, question.id))?.status).toBe('open');
    expect(taskOf(harness).task.state).toBe('cancelled');
  });

  /**
   * The review of #113: an approval the cancelled task still waited for is **withdrawn** — it can
   * never be decided now, and since no approval expires it would sit in the Inbox for ever.
   */
  it('withdraws the approval of a task cancelled while it waited, so nothing is left pending', async () => {
    const { harness } = harnessWith({
      communication: {},
      runs: { ...happyRuns(), architecture: completedRun(PLAN('XL')) },
    });
    moveTo(harness, FRIDAY_1600);
    await harness.publish([ticketMatched()]);
    const [requested] = eventsOf(harness, 'task.approval.requested');
    const id = requested?.payload.approval.id as Id;
    await cancelTaskCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
    });
    moveTo(harness, MONDAY_1600);
    await harness.drain();
    const stored = await harness.store.approvals.load({} as never, id);
    expect(stored?.approval.status).toBe('expired');
    expect(stored?.approval.reason).toBe('the task was cancelled');
    expect(stored?.approval.decidedByUserId).toBeNull();
    expect(
      eventsOf(harness, 'task.approval.decided').map((event) => [
        event.payload.approval_id,
        event.payload.decision,
        event.payload.reason,
      ]),
    ).toEqual([[id, 'expired', 'the task was cancelled']]);
    // The task stays cancelled — the saga ignores a decision on a finished task — and nobody is
    // reminded about it.
    expect(taskOf(harness).task.state).toBe('cancelled');
    expect(
      harness.notifications.rows.filter((row) => row.notificationClass === 'reminder'),
    ).toHaveLength(0);
  });
});

describe('the recovery row: a lost arm, and a row older than deadlines (backlog 161, 162)', () => {
  const GRACE_MS = 60_000;
  const siteOf = (harness: PipelineHarness) => ({
    store: harness.store.deadlineRecovery,
    settings: staticProjectSettings(() => harness.settings),
    sweep: {
      unitOfWork: harness.memory,
      store: harness.store,
      eventStore: harness.memory.store,
      personalNotifications: harness.personal,
      jobs: harness.jobs,
      calendar: harness.calendar,
      settings: staticProjectSettings(() => harness.settings),
      ids: harness.ids,
      redactor: exactSecretRedactor([]),
    },
  });
  const pass = async (harness: PipelineHarness) => {
    const report = await recoverDeadlines(siteOf(harness), {
      now: harness.clock.now(),
      graceMs: GRACE_MS,
      limit: 50,
      clock: harness.clock,
    });
    await harness.drain();
    return report;
  };
  /** The timer the handler armed, dropped — what a process dying after commit leaves. */
  const dropTimers = (harness: PipelineHarness) => harness.jobs.take(JOB_QUEUES.deadlineSweep);

  it('expires a question whose arming was dropped, once the grace has passed and not before', async () => {
    const { harness, question } = await askedOnFriday();
    // The expiry and (since WP-84) the reminder: both arms lost with the process.
    expect(dropTimers(harness)).toHaveLength(2);

    moveTo(harness, MONDAY_1600);
    await harness.drain();
    expect(await pass(harness)).toEqual({
      found: 0,
      expired: 0,
      backfilled: 0,
      reminderFound: 0,
      reminded: 0,
    });
    expect((await harness.store.questions.load({} as never, question.id))?.status).toBe('open');
    // Inside the grace, where the armed job and this pass would race if the grace were ignored.
    moveTo(harness, '2026-06-08T16:00:30.000Z');
    expect(await pass(harness)).toEqual({
      found: 0,
      expired: 0,
      backfilled: 0,
      reminderFound: 0,
      reminded: 0,
    });
    expect((await harness.store.questions.load({} as never, question.id))?.status).toBe('open');

    moveTo(harness, '2026-06-08T16:01:00.001Z');
    expect(await pass(harness)).toEqual({
      found: 1,
      expired: 1,
      backfilled: 0,
      reminderFound: 0,
      reminded: 0,
    });
    expect((await harness.store.questions.load({} as never, question.id))?.status).toBe(
      'escalated',
    );
    expect(taskOf(harness).task.state).toBe('needs_human');
    // Nothing left for the next pass: the expiry moved the row out of the query.
    expect(await pass(harness)).toEqual({
      found: 0,
      expired: 0,
      backfilled: 0,
      reminderFound: 0,
      reminded: 0,
    });
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(1);
  });

  it('rides the stranded pass as its `deadline` site', async () => {
    const { harness } = await askedOnFriday();
    dropTimers(harness);
    moveTo(harness, '2026-06-08T16:01:00.001Z');
    const none = async () => [];
    const report = await runStrandedRecovery({
      store: {
        strandedBootstraps: none,
        markBootstrapAttempt: async () => {},
        endBootstrap: async () => {},
        strandedAsks: none,
        markAskAttempt: async () => {},
        endAsk: async () => {},
        strandedHistoryRecords: none,
        markHistoryRecordAttempt: async () => {},
        endHistoryRecord: async () => {},
        strandedCurations: none,
        markCurationAttempt: async () => {},
        endCuration: async () => {},
        asksWithEndedRun: none,
      },
      unitOfWork: harness.memory,
      jobs: harness.jobs,
      clock: harness.clock,
      graceMs: GRACE_MS,
      deadlines: siteOf(harness),
    });
    expect(report.find((site) => site.site === 'deadline')).toEqual({
      site: 'deadline',
      found: 1,
      reEnqueued: 0,
      ended: 1,
    });
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('needs_human');
  });

  it('does not touch a question whose timer fired normally', async () => {
    const { harness } = await askedOnFriday();
    moveTo(harness, MONDAY_1600);
    await harness.drain();
    expect(eventsOf(harness, 'task.question.expired')).toHaveLength(1);
    moveTo(harness, '2026-06-08T16:01:00.001Z');
    expect(await pass(harness)).toEqual({
      found: 0,
      expired: 0,
      backfilled: 0,
      reminderFound: 0,
      reminded: 0,
    });
    expect(eventsOf(harness, 'task.question.expired')).toHaveLength(1);
    expect(eventsOf(harness, 'task.escalated')).toHaveLength(1);
  });

  it('escalates a take-over whose timer was dropped', async () => {
    const { harness } = harnessWith();
    await harness.publish([ticketMatched()]);
    moveTo(harness, FRIDAY_1600);
    await takeOverTaskCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
      authorName: 'Ada',
      tarball: false,
    });
    await harness.drain();
    expect(dropTimers(harness)).toHaveLength(1);
    moveTo(harness, '2026-06-12T16:00:30.000Z');
    expect((await pass(harness)).found).toBe(0);
    moveTo(harness, '2026-06-12T16:01:00.001Z');
    expect(await pass(harness)).toEqual({
      found: 1,
      expired: 1,
      backfilled: 0,
      reminderFound: 0,
      reminded: 0,
    });
    expect(taskOf(harness).task.state).toBe('needs_human');
  });

  it('gives a question written before deadlines its first one, counted from the pass — not from when it was asked', async () => {
    const { harness, question } = await askedOnFriday();
    dropTimers(harness);
    const stored = await harness.store.questions.load({} as never, question.id);
    await harness.store.questions.save({} as never, {
      ...(stored as NonNullable<typeof stored>),
      deadlineAt: null,
    });

    // Wednesday: counted from `asked_at` (Friday) the question would be two days overdue.
    const WEDNESDAY_1000 = '2026-06-10T10:00:00.000Z';
    moveTo(harness, WEDNESDAY_1000);
    expect(await pass(harness)).toEqual({
      found: 1,
      expired: 0,
      backfilled: 1,
      reminderFound: 0,
      reminded: 0,
    });
    const backfilled = await harness.store.questions.load({} as never, question.id);
    expect(backfilled?.status).toBe('open');
    expect(backfilled?.deadlineAt).toBe('2026-06-11T10:00:00.000Z');
    const armed = deadlineJobs(harness);
    expect(armed).toHaveLength(1);
    expect(armed[0]?.startAfter?.toISOString()).toBe('2026-06-11T10:00:00.000Z');
    // Once: the column is no longer null. The next pass reminds it (WP-108, backlog 291): halfway
    // through the working time between Friday's question and Thursday's backfilled deadline is
    // Tuesday 13:00, already past — one reminder before the escalation, on the next pass.
    expect(await pass(harness)).toEqual({
      found: 0,
      expired: 0,
      backfilled: 0,
      reminderFound: 1,
      reminded: 1,
    });
    expect((await harness.store.questions.load({} as never, question.id))?.remindersSent).toBe(1);

    moveTo(harness, '2026-06-11T10:00:00.000Z');
    await harness.drain();
    expect((await harness.store.questions.load({} as never, question.id))?.status).toBe(
      'escalated',
    );
  });

  /**
   * Criterion 1 (S-27.1): the approval halves of the overdue sweep and of the backfill are deleted.
   * A pending approval an earlier build gave a deadline — long past — and one with none both stay
   * `pending` through a `deadline.sweep` fire and a recovery pass, and neither gains a deadline.
   */
  it('neither expires nor dates a pending approval, with an old past deadline or with none (criterion 1)', async () => {
    const twoApprovals = async () => {
      const { harness, approval } = await planApprovalRequestedOnFriday();
      dropTimers(harness);
      return { harness, id: approval.id };
    };
    const old = await twoApprovals();
    const stored = await old.harness.store.approvals.load({} as never, old.id);
    await old.harness.store.approvals.save({} as never, {
      ...(stored as NonNullable<typeof stored>),
      approval: { ...(stored as NonNullable<typeof stored>).approval, deadlineAt: MONDAY_1600 },
    });
    const fresh = await twoApprovals();

    for (const { harness, id, deadlineAt } of [
      { ...old, deadlineAt: MONDAY_1600 },
      { ...fresh, deadlineAt: null },
    ]) {
      moveTo(harness, '2026-06-10T10:00:00.000Z');
      await fireNow(harness, { aggregate: 'approval', id, kind: 'approval_timeout' });
      const report = await pass(harness);
      expect(report).toMatchObject({ found: 0, expired: 0, backfilled: 0 });
      const after = await harness.store.approvals.load({} as never, id);
      expect(after?.approval.status, String(deadlineAt)).toBe('pending');
      expect(after?.approval.deadlineAt, String(deadlineAt)).toBe(deadlineAt);
      expect(taskOf(harness).task.state).toBe('waiting_approval');
      expect(eventsOf(harness, 'task.approval.decided')).toHaveLength(0);
      expect(eventsOf(harness, 'task.escalated')).toHaveLength(0);
    }
  });
});

describe('the fourth deadline row: a reminder whose arm was lost (WP-108, PROGRESS backlog 291)', () => {
  const GRACE_MS = 60_000;
  const WITH_CHAT: HarnessOptions = { communication: {} };
  /** Halfway through the working time between Friday 16:00 and Monday 16:00, plus the grace. */
  const PAST_REMINDER_AND_GRACE = '2026-06-08T12:01:00.001Z';
  const siteOf = (harness: PipelineHarness) => ({
    store: harness.store.deadlineRecovery,
    settings: staticProjectSettings(() => harness.settings),
    sweep: {
      unitOfWork: harness.memory,
      store: harness.store,
      eventStore: harness.memory.store,
      personalNotifications: harness.personal,
      jobs: harness.jobs,
      calendar: harness.calendar,
      settings: staticProjectSettings(() => harness.settings),
      ids: harness.ids,
      redactor: exactSecretRedactor([]),
    },
  });
  const pass = async (harness: PipelineHarness) => {
    const report = await recoverDeadlines(siteOf(harness), {
      now: harness.clock.now(),
      graceMs: GRACE_MS,
      limit: 50,
      clock: harness.clock,
    });
    await harness.drain();
    return report;
  };
  const dropTimers = (harness: PipelineHarness) => harness.jobs.take(JOB_QUEUES.deadlineSweep);
  const reminderMessages = (harness: PipelineHarness) =>
    (harness.communication?.messages ?? []).filter((message) =>
      message.markdown.includes('is still waiting for a person'),
    );
  const none = async () => [];
  const strandedPass = (harness: PipelineHarness) =>
    runStrandedRecovery({
      store: {
        strandedBootstraps: none,
        markBootstrapAttempt: async () => {},
        endBootstrap: async () => {},
        strandedAsks: none,
        markAskAttempt: async () => {},
        endAsk: async () => {},
        strandedHistoryRecords: none,
        markHistoryRecordAttempt: async () => {},
        endHistoryRecord: async () => {},
        strandedCurations: none,
        markCurationAttempt: async () => {},
        endCuration: async () => {},
        asksWithEndedRun: none,
      },
      unitOfWork: harness.memory,
      jobs: harness.jobs,
      clock: harness.clock,
      graceMs: GRACE_MS,
      deadlines: siteOf(harness),
    });

  it('reminds a question whose reminder arm was lost, once, after its reminder time and the grace', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);
    expect(dropTimers(harness), 'the expiry and the reminder arm, both lost').toHaveLength(2);

    // Inside the grace after Monday 12:00, where a live timer would still be firing.
    moveTo(harness, '2026-06-08T12:00:30.000Z');
    expect(await pass(harness)).toMatchObject({ reminderFound: 0, reminded: 0 });
    expect(reminderMessages(harness)).toHaveLength(0);

    moveTo(harness, PAST_REMINDER_AND_GRACE);
    expect(await pass(harness)).toEqual({
      found: 0,
      expired: 0,
      backfilled: 0,
      reminderFound: 1,
      reminded: 1,
    });
    const posted = reminderMessages(harness);
    expect(
      posted,
      'the fourth deadline row (backlog 291) did not remind the question whose reminder arm was lost',
    ).toHaveLength(1);
    expect(posted[0]?.markdown).toContain('Still unanswered: Which currency?');
    expect((await harness.store.questions.load({} as never, question.id))?.remindersSent).toBe(1);
    expect(taskOf(harness).task.state).toBe('waiting_answers');

    // Once: the count moved the row out of the read.
    expect(await pass(harness)).toMatchObject({ reminderFound: 0, reminded: 0 });
    expect(reminderMessages(harness)).toHaveLength(1);
  });

  it('reminds a pending approval whose next reminder arm was lost — the first, and a later one (S-27.1)', async () => {
    const { harness } = harnessWith({
      ...WITH_CHAT,
      runs: { ...happyRuns(), architecture: completedRun(PLAN('XL')) },
    });
    moveTo(harness, FRIDAY_1600);
    await harness.publish([ticketMatched()]);
    expect(dropTimers(harness), 'the first reminder’s arm, lost').toHaveLength(1);
    const [requested] = eventsOf(harness, 'task.approval.requested');
    const id = requested?.payload.approval.id as Id;
    const sentOf = async () =>
      (await harness.store.approvals.load({} as never, id))?.approval.remindersSent;

    moveTo(harness, '2026-06-08T12:00:30.000Z');
    expect(await pass(harness)).toMatchObject({ reminderFound: 0, reminded: 0 });
    moveTo(harness, PAST_REMINDER_AND_GRACE);
    expect(await pass(harness)).toMatchObject({ reminderFound: 1, reminded: 1 });
    expect(reminderMessages(harness)).toHaveLength(1);
    expect(await sentOf()).toBe(1);
    // Its second is not due, so a pass finds nothing — and the reminder armed it.
    expect(await pass(harness)).toMatchObject({ reminderFound: 0, reminded: 0 });
    expect(dropTimers(harness), 'the second reminder’s arm, lost too').toHaveLength(1);

    moveTo(harness, '2026-06-09T12:00:30.000Z');
    expect(await pass(harness)).toMatchObject({ reminderFound: 0, reminded: 0 });
    moveTo(harness, '2026-06-09T12:01:00.001Z');
    expect(await pass(harness)).toMatchObject({ reminderFound: 1, reminded: 1 });
    expect(reminderMessages(harness)).toHaveLength(2);
    expect(await sentOf()).toBe(2);
    expect(await pass(harness)).toMatchObject({ reminderFound: 0, reminded: 0 });
  });

  it('reminds nobody about an approval whose five reminders went out', async () => {
    const { harness } = harnessWith({
      ...WITH_CHAT,
      runs: { ...happyRuns(), architecture: completedRun(PLAN('XL')) },
    });
    moveTo(harness, FRIDAY_1600);
    await harness.publish([ticketMatched()]);
    dropTimers(harness);
    const [requested] = eventsOf(harness, 'task.approval.requested');
    const id = requested?.payload.approval.id as Id;
    for (let sent = 0; sent < 5; sent += 1) {
      await harness.memory.transaction(async (scope) =>
        harness.store.approvals.recordReminder(scope.tx, { id, sent }),
      );
    }
    moveTo(harness, '2026-06-19T16:00:00.000Z');
    expect(await pass(harness)).toMatchObject({ reminderFound: 0, reminded: 0 });
    expect(reminderMessages(harness)).toHaveLength(0);
  });

  it('reminds nobody about a question past its deadline: that row is the expiry’s', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);
    dropTimers(harness);
    // Past the deadline but inside the grace: the expiry has not happened yet either, and a
    // "still unanswered" line now would be followed by the escalation a minute later.
    moveTo(harness, '2026-06-08T16:00:30.000Z');
    expect(await pass(harness)).toMatchObject({ reminderFound: 0, reminded: 0 });
    moveTo(harness, '2026-06-08T16:01:00.001Z');
    expect(await pass(harness)).toMatchObject({ expired: 1, reminderFound: 0, reminded: 0 });
    expect(reminderMessages(harness)).toHaveLength(0);
    expect((await harness.store.questions.load({} as never, question.id))?.remindersSent).toBe(0);
  });

  it('reminds nobody past its deadline even when the store answers such a row (review round 1)', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);
    dropTimers(harness);
    moveTo(harness, '2026-06-08T16:00:30.000Z');
    // A store kinder than its contract: it answers the row whose deadline has passed. The pass
    // asks the deadline again and must not remind it.
    const site = siteOf(harness);
    const kinder = {
      ...site,
      store: {
        ...site.store,
        unreminded: async () => [
          {
            aggregate: 'question' as const,
            id: question.id,
            projectId: harness.projectId,
            taskId: taskOf(harness).task.id,
            since: FRIDAY_1600 as IsoDateTime,
            deadlineAt: MONDAY_1600 as IsoDateTime,
          },
        ],
      },
    };
    const report = await recoverDeadlines(kinder, {
      now: harness.clock.now(),
      graceMs: GRACE_MS,
      limit: 50,
      clock: harness.clock,
    });
    await harness.drain();
    expect(report).toMatchObject({ reminderFound: 0, reminded: 0 });
    expect(reminderMessages(harness)).toHaveLength(0);
    expect((await harness.store.questions.load({} as never, question.id))?.remindersSent).toBe(0);
  });

  it('reminds nobody whose reminder already went out on time', async () => {
    const { harness } = await askedOnFriday(WITH_CHAT);
    moveTo(harness, MONDAY_1200);
    await harness.drain();
    expect(reminderMessages(harness)).toHaveLength(1);
    moveTo(harness, PAST_REMINDER_AND_GRACE);
    expect(await pass(harness)).toMatchObject({ reminderFound: 0, reminded: 0 });
    expect(reminderMessages(harness)).toHaveLength(1);
  });

  it('posts one reminder and counts one when a late timer and the pass race (standing rule 9)', async () => {
    const { harness, question } = await askedOnFriday(WITH_CHAT);
    // The timer is armed and has not fired: a worker that was down past the grace.
    moveTo(harness, PAST_REMINDER_AND_GRACE);
    await Promise.all([
      recoverDeadlines(siteOf(harness), {
        now: harness.clock.now(),
        graceMs: GRACE_MS,
        limit: 50,
        clock: harness.clock,
      }),
      fireNow(harness, { aggregate: 'question', id: question.id, kind: 'question_reminder' }),
    ]);
    await harness.drain();
    expect(reminderMessages(harness)).toHaveLength(1);
    expect((await harness.store.questions.load({} as never, question.id))?.remindersSent).toBe(1);
  });

  it('rides the stranded pass as its `deadline_reminder` site', async () => {
    const { harness } = await askedOnFriday(WITH_CHAT);
    dropTimers(harness);
    moveTo(harness, PAST_REMINDER_AND_GRACE);
    const report = await strandedPass(harness);
    expect(
      report.find((site) => site.site === 'deadline_reminder'),
      'the stranded pass reports no deadline_reminder site (backlog 291)',
    ).toEqual({ site: 'deadline_reminder', found: 1, reEnqueued: 1, ended: 0 });
    await harness.drain();
    expect(reminderMessages(harness)).toHaveLength(1);
  });
});

/**
 * **Personal notifications to the task's owner** (S-31.5, BD-036 and its 2026-11-30 amendment,
 * TD-039 decision 5): the `notify.personal` handler decides, the `notify_personal` duty re-checks
 * and sends, and the recovery pass finds a row whose wake-up was lost. Against the harness's memory
 * store and channels, through the harness's own executor.
 */
describe('personal notifications to the task’s owner (S-31.5)', () => {
  const OWNER = '00000000-0000-4000-8000-0000000000d1' as Id;
  const SOMEBODY_ELSE = '00000000-0000-4000-8000-0000000000d2' as Id;
  const CHANNEL = '00000000-0000-4000-8000-0000000000e1' as Id;
  const SECOND_CHANNEL = '00000000-0000-4000-8000-0000000000e2' as Id;

  const own = async (harness: PipelineHarness, owner: Id | null, expected: Id | null = null) => {
    expect(
      await harness.store.tasks.saveOwner({} as never, taskOf(harness).task.id, {
        expected: { ownerUserId: expected, ticketAssignee: null },
        next: {
          ownerUserId: owner,
          ownerSource: owner === null ? null : 'platform',
          ownerChangedAt: owner === null ? null : (FRIDAY_1600 as IsoDateTime),
          ticketAssignee: null,
        },
      }),
    ).toBe(true);
  };

  const seed = (harness: PipelineHarness): void => {
    harness.personal.store.seedChannel({ id: CHANNEL, provider: 'fake-notification' });
    harness.personal.store.seedUser(OWNER, { email: 'owner@example.test', emailVerified: true });
    harness.personal.store.seedUser(SOMEBODY_ELSE, {
      email: 'else@example.test',
      emailVerified: true,
    });
  };

  const handlerOf = (harness: PipelineHarness, timezone = 'UTC') =>
    personalNotifyHandler({
      personalNotifications: harness.personal,
      store: harness.store,
      settings: staticProjectSettings(() => harness.settings),
      jobs: harness.jobs,
      ids: harness.ids,
      clock: harness.clock,
      timezone,
    });

  /**
   * Hands the newest stored event of `type` to the real handler, as the bus would — optionally
   * changed first — and answers the `afterCommit` callbacks it registered, un-run: a case that
   * runs them is a commit and an enqueue; a case that drops them is a process that died between.
   */
  const decide = async (
    harness: PipelineHarness,
    type: DomainEvent['type'],
    change: (event: DomainEvent) => DomainEvent = (event) => event,
  ) => {
    const stored = harness.memory.log.filter((row) => row.event.type === type).at(-1);
    expect(stored, `a stored ${type}`).toBeDefined();
    const row = stored as NonNullable<typeof stored>;
    const callbacks: (() => Promise<void> | void)[] = [];
    await handlerOf(harness).handle({
      scope: { tx: {} } as never,
      event: { ...row, event: change(row.event) },
      emit: async () => [],
      stop: () => {},
      afterCommit: (callback) => {
        callbacks.push(callback);
      },
    });
    return { position: row.position, callbacks };
  };

  const commit = async (
    harness: PipelineHarness,
    decided: { readonly callbacks: readonly (() => Promise<void> | void)[] },
  ) => {
    for (const callback of decided.callbacks) {
      await callback();
    }
    await harness.drain();
  };

  const dutyOptions = (harness: PipelineHarness) => ({
    unitOfWork: harness.memory,
    store: harness.store,
    integrations: staticPipelineIntegrations(harness.integrations),
    personalNotifications: harness.personal,
    clock: harness.clock,
    baseUrl: 'https://agentic.example.test',
    timezone: 'UTC',
    jobs: harness.jobs,
  });

  it('tells the owner of a question once, and a redelivered event writes nothing new', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    const decided = await decide(harness, 'task.question.asked');
    expect(decided.callbacks).toHaveLength(1);
    await commit(harness, decided);
    const rows = harness.personal.store.rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: OWNER,
      channelId: CHANNEL,
      notificationClass: 'question',
      causeKey: `event:${String(decided.position)}`,
      status: 'delivered',
      heldUntil: null,
    });
    const [message] = harness.personal.channels.delivered;
    expect(message?.recipient).toBe('owner@example.test');
    expect(message?.subject).toBe('ACME-1 has a question for you');
    expect(message?.text).toContain('> Which currency?');
    expect(message?.text).toContain(
      `Open the task: https://agentic.example.test/tasks/${taskOf(harness).task.id}`,
    );
    // The redelivery: the same position, the same key — no row, nothing to enqueue, no message.
    const again = await decide(harness, 'task.question.asked');
    expect(again.callbacks).toHaveLength(0);
    await commit(harness, again);
    expect(harness.personal.store.rows).toHaveLength(1);
    expect(harness.personal.channels.delivered).toHaveLength(1);
  });

  it('tells nobody when the task has no owner, or when the owner caused the event', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    // No owner: no row.
    const unowned = await decide(harness, 'task.question.asked');
    expect(unowned.callbacks).toHaveLength(0);
    expect(harness.personal.store.rows).toHaveLength(0);
    // The owner caused it: no row either.
    await own(harness, OWNER);
    const caused = await decide(harness, 'task.question.asked', (event) => ({
      ...event,
      actor: { kind: 'user', user_id: OWNER },
    }));
    expect(caused.callbacks).toHaveLength(0);
    expect(harness.personal.store.rows).toHaveLength(0);
    // Somebody else caused it: the owner is told (the counter moves, so the two above meant it).
    const other = await decide(harness, 'task.question.asked', (event) => ({
      ...event,
      actor: { kind: 'user', user_id: SOMEBODY_ELSE },
    }));
    await commit(harness, other);
    expect(harness.personal.store.rows.map((row) => row.userId)).toEqual([OWNER]);
    expect(harness.personal.channels.delivered.map((message) => message.recipient)).toEqual([
      'owner@example.test',
    ]);
  });

  it('writes one row per live channel the owner left on for the class', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    harness.personal.store.seedChannel({ id: SECOND_CHANNEL, provider: 'other-channel' });
    harness.personal.store.seedChannel({
      id: '00000000-0000-4000-8000-0000000000e3' as Id,
      provider: 'retired-channel',
      retired: true,
    });
    await own(harness, OWNER);
    // Off for questions on the second channel; another class there stays on (no row for it here).
    harness.personal.store.setPreference({
      userId: OWNER,
      notificationClass: 'question',
      provider: 'other-channel',
      enabled: false,
    });
    harness.personal.store.setPreference({
      userId: OWNER,
      notificationClass: 'escalation',
      provider: 'fake-notification',
      enabled: false,
    });
    await commit(harness, await decide(harness, 'task.question.asked'));
    expect(harness.personal.store.rows.map((row) => row.channelId)).toEqual([CHANNEL]);
  });

  it('sends nothing for a question answered before the send, and the row says why', async () => {
    const { harness, question } = await askedOnFriday();
    harness.script('refinement', completedRun(REFINED_SPEC));
    seed(harness);
    await own(harness, OWNER);
    const decided = await decide(harness, 'task.question.asked');
    await answerTaskQuestion(harness.commands, {
      questionId: question.id,
      answer: 'EUR',
      userId: USER,
      role: 'member',
      channel: 'ticket',
    });
    await commit(harness, decided);
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'skipped',
      reason: 'no_longer_waiting',
    });
    // The answered question is never sent. (The task goes on after the answer; a later wait of the
    // owner's — Ready for merge, where a person merges — is its own row and may be.)
    expect(
      harness.personal.channels.delivered.filter((message) =>
        message.subject.endsWith('has a question for you'),
      ),
    ).toHaveLength(0);
  });

  it('skips a row whose task changed owner, and one whose owner’s address is unverified', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    const decided = await decide(harness, 'task.question.asked');
    await own(harness, SOMEBODY_ELSE, OWNER);
    await commit(harness, decided);
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'skipped',
      reason: 'owner_changed',
    });
    // The other owner's own row, decided now, meets an unverified address.
    harness.personal.store.seedUser(SOMEBODY_ELSE, { emailVerified: false });
    await commit(
      harness,
      await decide(harness, 'task.question.asked', (event) => ({ ...event, id: event.id })),
    );
    expect(harness.personal.store.rows).toHaveLength(2);
    expect(harness.personal.store.rows[1]).toMatchObject({
      userId: SOMEBODY_ELSE,
      status: 'skipped',
      reason: 'email_unverified',
    });
    expect(harness.personal.channels.delivered).toHaveLength(0);
  });

  it('tells the owner when their task escalates, through the registered handler, quoting the brief', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    // The question's deadline: it expires and the task escalates (WP-56).
    moveTo(harness, MONDAY_1600);
    await harness.drain();
    expect(taskOf(harness).task.state).toBe('needs_human');
    const rows = harness.personal.store.rows.filter(
      (row) => row.notificationClass === 'escalation',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('delivered');
    const [escalated] = eventsOf(harness, 'task.escalated');
    const message = harness.personal.channels.delivered.find((sent) =>
      sent.subject.endsWith('needs you'),
    );
    expect(message?.subject).toBe('ACME-1 needs you');
    const firstLine = (escalated?.payload.blocker_brief ?? '').split('\n')[0] ?? '';
    expect(message?.text).toContain(`> ${firstLine.slice(0, 40)}`);
  });

  it('marks the address unreachable when the provider refuses the recipient, and ends the row skipped', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    harness.personal.channels.recipientKind = 'chat_id';
    harness.personal.store.seedAddress({ userId: OWNER, channelId: CHANNEL, address: '4242' });
    harness.personal.channels.fail(CHANNEL, 'forbidden');
    await own(harness, OWNER);
    await commit(harness, await decide(harness, 'task.question.asked'));
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'skipped',
      reason: 'unreachable',
    });
    expect(
      await harness.personal.store.recipient({} as never, {
        userId: OWNER,
        channelId: CHANNEL,
        kind: 'chat_id',
      }),
    ).toEqual({ kind: 'skip', reason: 'unreachable' });
  });

  it('skips a channel whose workspace is no longer the organisation’s, sending nothing (S-31.4 review)', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    harness.personal.channels.refuseScope(CHANNEL, 'workspace_mismatch');
    await commit(harness, await decide(harness, 'task.question.asked'));
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'skipped',
      reason: 'workspace_mismatch',
    });
    expect(harness.personal.channels.delivered).toHaveLength(0);
    // The counter moves once the scope holds again: a new owner's row is delivered.
    harness.personal.channels.refuseScope(CHANNEL, null);
    await own(harness, SOMEBODY_ELSE, OWNER);
    await commit(harness, await decide(harness, 'task.question.asked'));
    expect(harness.personal.channels.delivered).toHaveLength(1);
  });

  it('ends a refused message failed at the third try, and an outage failed at the last try', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    const decided = await decide(harness, 'task.question.asked');
    // Recorded but not enqueued: the duty is played by hand with the try it is on.
    expect(decided.callbacks).toHaveLength(1);
    const [row] = harness.personal.store.rows;
    const data = {
      duty: 'notify_personal' as const,
      notification_id: row?.id as string,
      task_id: row?.taskId as string,
    };
    harness.personal.channels.fail(CHANNEL, 'invalid_request');
    // The first and second tries throw into the retry policy; the row stays pending.
    for (const count of [0, 1]) {
      await expect(
        runPersonalNotification(dutyOptions(harness), data, { retries: { count, limit: 24 } }),
      ).rejects.toThrow();
      expect(harness.personal.store.rows[0]?.status).toBe('pending');
    }
    // The third ends it, and does not throw: a refusal another try does not fix.
    await runPersonalNotification(dutyOptions(harness), data, { retries: { count: 2, limit: 24 } });
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'failed',
      reason: 'provider_refused',
    });

    // An outage: retried until the queue's last try, which ends the row and still throws.
    await own(harness, SOMEBODY_ELSE, OWNER);
    harness.personal.channels.fail(CHANNEL, 'unavailable');
    const next = await decide(harness, 'task.question.asked', (event) => event);
    expect(next.callbacks).toHaveLength(1);
    const outage = harness.personal.store.rows[1];
    const outageData = {
      duty: 'notify_personal' as const,
      notification_id: outage?.id as string,
      task_id: outage?.taskId as string,
    };
    await expect(
      runPersonalNotification(dutyOptions(harness), outageData, {
        retries: { count: 5, limit: 24 },
      }),
    ).rejects.toThrow();
    expect(harness.personal.store.rows[1]?.status).toBe('pending');
    await expect(
      runPersonalNotification(dutyOptions(harness), outageData, {
        retries: { count: 24, limit: 24 },
      }),
    ).rejects.toThrow();
    expect(harness.personal.store.rows[1]).toMatchObject({
      status: 'failed',
      reason: 'retries_exhausted',
    });
    expect(harness.personal.channels.delivered).toHaveLength(0);
  });

  it('leaves a held row alone until its moment', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    await decide(harness, 'task.question.asked');
    const [row] = harness.personal.store.rows;
    harness.personal.store.hold(row?.id as Id, MONDAY_1600 as IsoDateTime);
    const data = {
      duty: 'notify_personal' as const,
      notification_id: row?.id as string,
      task_id: row?.taskId as string,
    };
    await runPersonalNotification(dutyOptions(harness), data, {});
    expect(harness.personal.store.rows[0]?.status).toBe('pending');
    expect(harness.personal.channels.delivered).toHaveLength(0);
    // At its moment it is sent (no drain in between, so the question is still open). Ten seconds
    // early is still held; within HELD_CLOCK_TOLERANCE_MS of it (the database's clock started the
    // job, the process reads its own) it is the wake-up that was due, and sends.
    moveTo(harness, '2026-06-08T15:59:50.000Z');
    await runPersonalNotification(dutyOptions(harness), data, {});
    expect(harness.personal.store.rows[0]?.status).toBe('pending');
    expect(Date.parse(MONDAY_1600) - Date.parse(MONDAY_1559)).toBeLessThan(HELD_CLOCK_TOLERANCE_MS);
    moveTo(harness, MONDAY_1559);
    await runPersonalNotification(dutyOptions(harness), data, {});
    expect(harness.personal.store.rows[0]?.status).toBe('delivered');
  });

  it('re-enqueues a row whose wake-up was lost once, then ends one that is still stranded', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    // The process dies between the commit and the enqueue: the callbacks never run.
    await decide(harness, 'task.question.asked');
    const recover = (jobs: PipelineHarness['jobs']) =>
      recoverPersonalNotifications(
        { unitOfWork: harness.memory, jobs },
        { store: harness.personal.store },
        { now: harness.clock.now(), limit: 50 },
      );
    // Younger than ten minutes: left alone.
    moveTo(harness, '2026-06-05T16:09:00.000Z');
    expect(await recover(harness.jobs)).toEqual({ found: 0, reEnqueued: 0, ended: 0 });
    moveTo(harness, '2026-06-05T16:11:00.000Z');
    expect(await recover(harness.jobs)).toEqual({ found: 1, reEnqueued: 1, ended: 0 });
    expect(harness.personal.store.rows[0]?.recoveryAttemptedAt).toBe('2026-06-05T16:11:00.000Z');
    await harness.drain();
    expect(harness.personal.store.rows[0]?.status).toBe('delivered');
    expect(harness.personal.channels.delivered).toHaveLength(1);

    // A second row whose re-enqueued wake-up is lost too: never ended inside the retry window
    // (the #218 review), and ended `failed: stranded` once its attempt is older than it.
    await own(harness, SOMEBODY_ELSE, OWNER);
    await decide(harness, 'task.question.asked');
    const lost = { enqueue: async () => 'lost' } as unknown as PipelineHarness['jobs'];
    const attempted = Date.parse('2026-06-05T16:22:00.000Z');
    moveTo(harness, '2026-06-05T16:22:00.000Z');
    expect(await recover(lost)).toEqual({ found: 1, reEnqueued: 1, ended: 0 });
    moveTo(harness, '2026-06-05T16:33:00.000Z');
    expect(await recover(lost)).toEqual({ found: 0, reEnqueued: 0, ended: 0 });
    moveTo(
      harness,
      new Date(attempted + PERSONAL_NOTIFICATION_ENDING_AFTER_MS - 60_000).toISOString(),
    );
    expect(await recover(lost)).toEqual({ found: 0, reEnqueued: 0, ended: 0 });
    expect(harness.personal.store.rows[1]?.status).toBe('pending');
    moveTo(
      harness,
      new Date(attempted + PERSONAL_NOTIFICATION_ENDING_AFTER_MS + 60_000).toISOString(),
    );
    expect(await recover(lost)).toEqual({ found: 1, reEnqueued: 0, ended: 1 });
    expect(harness.personal.store.rows[1]).toMatchObject({ status: 'failed', reason: 'stranded' });
    expect(await recover(lost)).toEqual({ found: 0, reEnqueued: 0, ended: 0 });
    // A send that lands after the ending is recorded as what it was.
    expect(
      await harness.personal.store.finish({} as never, {
        id: harness.personal.store.rows[1]?.id as Id,
        status: 'delivered',
        reason: null,
        at: harness.clock.now(),
      }),
    ).toBe(true);
    expect(harness.personal.store.rows[1]?.status).toBe('delivered');
  });

  /**
   * The #218 review's case: a provider outage longer than twenty minutes. The recovery re-enqueues
   * the row once at ten minutes and then leaves it alone while the job retries; the job's own last
   * try ends it `retries_exhausted`, and the recovery never calls it `stranded`.
   */
  it('lets an outage longer than twenty minutes end at the job’s last try, never stranded', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    harness.personal.channels.fail(CHANNEL, 'unavailable');
    await decide(harness, 'task.question.asked');
    const [row] = harness.personal.store.rows;
    const data = {
      duty: 'notify_personal' as const,
      notification_id: row?.id as string,
      task_id: row?.taskId as string,
    };
    // The original job's tries, failing; the recovery's re-enqueue goes to a queue nobody drains.
    const retrying = { enqueue: async () => 'duplicate' } as unknown as PipelineHarness['jobs'];
    const recover = () =>
      recoverPersonalNotifications(
        { unitOfWork: harness.memory, jobs: retrying },
        { store: harness.personal.store },
        { now: harness.clock.now(), limit: 50 },
      );
    await expect(
      runPersonalNotification(dutyOptions(harness), data, { retries: { count: 0, limit: 24 } }),
    ).rejects.toThrow();
    moveTo(harness, '2026-06-05T16:11:00.000Z');
    expect(await recover()).toEqual({ found: 1, reEnqueued: 1, ended: 0 });
    for (const at of ['2026-06-05T16:25:00.000Z', '2026-06-05T17:30:00.000Z']) {
      moveTo(harness, at);
      await expect(
        runPersonalNotification(dutyOptions(harness), data, { retries: { count: 8, limit: 24 } }),
      ).rejects.toThrow();
      expect(await recover()).toEqual({ found: 0, reEnqueued: 0, ended: 0 });
      expect(harness.personal.store.rows[0]?.status).toBe('pending');
    }
    moveTo(harness, '2026-06-05T20:30:00.000Z');
    await expect(
      runPersonalNotification(dutyOptions(harness), data, { retries: { count: 24, limit: 24 } }),
    ).rejects.toThrow();
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'failed',
      reason: 'retries_exhausted',
    });
    moveTo(
      harness,
      new Date(
        Date.parse('2026-06-05T16:11:00.000Z') + PERSONAL_NOTIFICATION_ENDING_AFTER_MS + 60_000,
      ).toISOString(),
    );
    expect(await recover()).toEqual({ found: 0, reEnqueued: 0, ended: 0 });
  });

  it('skips a row whose owner’s account was disabled, and a class turned off after the decision', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    const decided = await decide(harness, 'task.question.asked');
    harness.personal.store.seedUser(OWNER, { active: false });
    await commit(harness, decided);
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'skipped',
      reason: 'account_inactive',
    });
    // Another owner, decided on, then turns the class off on this channel before the send.
    await own(harness, SOMEBODY_ELSE, OWNER);
    const next = await decide(harness, 'task.question.asked');
    expect(next.callbacks).toHaveLength(1);
    harness.personal.store.setPreference({
      userId: SOMEBODY_ELSE,
      notificationClass: 'question',
      provider: 'fake-notification',
      enabled: false,
    });
    await commit(harness, next);
    expect(harness.personal.store.rows[1]).toMatchObject({
      userId: SOMEBODY_ELSE,
      status: 'skipped',
      reason: 'disabled',
    });
    expect(harness.personal.channels.delivered).toHaveLength(0);
  });

  /**
   * **Quiet hours** (S-31.6, TD-039 amendment B): a question asked at Friday 16:00Z, decided inside
   * the owner's 15:00–17:00 window, is held to 17:00 and its wake-up starts then; a window moved
   * over it re-holds it once, and a second move sends it anyway; an answer meanwhile sends nothing.
   */
  const personalJobs = (harness: PipelineHarness) =>
    harness.jobs.history.filter(
      (request) => (request.data as { duty?: string }).duty === 'notify_personal',
    );
  const FRIDAY_1700 = '2026-06-05T17:00:00.000Z';
  const FRIDAY_1800 = '2026-06-05T18:00:00.000Z';

  it('holds a message decided inside the owner’s window to its end, and sends it then', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '15:00',
      endsAt: '17:00',
      timeZone: null,
    });
    const before = personalJobs(harness).length;
    await commit(harness, await decide(harness, 'task.question.asked'));
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'pending',
      heldUntil: FRIDAY_1700,
    });
    const [job] = personalJobs(harness).slice(before);
    expect(job?.startAfter?.toISOString(), 'the wake-up starts at the window’s end').toBe(
      FRIDAY_1700,
    );
    expect(harness.personal.channels.delivered).toHaveLength(0);
    moveTo(harness, FRIDAY_1700);
    await harness.drain();
    expect(harness.personal.store.rows[0]?.status).toBe('delivered');
    expect(harness.personal.channels.delivered).toHaveLength(1);
  });

  it('holds a reminder the timer decides inside the owner’s window, and sends it at the end', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '11:00',
      endsAt: '13:00',
      timeZone: null,
    });
    const before = personalJobs(harness).length;
    // The reminder's timer fires at Monday 12:00 through `remindWaitingAggregate`.
    moveTo(harness, MONDAY_1200);
    await harness.drain();
    const reminderRows = () =>
      harness.personal.store.rows.filter((row) => row.notificationClass === 'reminder');
    expect(reminderRows()).toHaveLength(1);
    expect(reminderRows()[0]).toMatchObject({
      status: 'pending',
      heldUntil: '2026-06-08T13:00:00.000Z',
    });
    const reminderJobs = personalJobs(harness)
      .slice(before)
      .filter((job) => (job.data as { reminder_of?: string }).reminder_of !== undefined);
    expect(
      reminderJobs.map((job) => job.startAfter?.toISOString()),
      'the reminder’s wake-up starts at the window’s end, not at once',
    ).toEqual(['2026-06-08T13:00:00.000Z']);
    moveTo(harness, '2026-06-08T13:00:00.000Z');
    await harness.drain();
    expect(reminderRows()[0]?.status).toBe('delivered');
  });

  it('reads a window with no zone of its own in the organisation’s', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    // 16:00Z is 18:00 in Prague: inside 17:30–19:00 read there, outside it read in UTC.
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '17:30',
      endsAt: '19:00',
      timeZone: null,
    });
    const stored = harness.memory.log.filter((row) => row.event.type === 'task.question.asked');
    const row = stored.at(-1) as NonNullable<(typeof stored)[number]>;
    await handlerOf(harness, 'Europe/Prague').handle({
      scope: { tx: {} } as never,
      event: row,
      emit: async () => [],
      stop: () => {},
      afterCommit: () => {},
    });
    expect(harness.personal.store.rows[0]?.heldUntil).toBe(FRIDAY_1700);
    await own(harness, SOMEBODY_ELSE, OWNER);
    harness.personal.store.setQuietHours(SOMEBODY_ELSE, {
      startsAt: '17:30',
      endsAt: '19:00',
      timeZone: null,
    });
    await decide(harness, 'task.question.asked');
    expect(harness.personal.store.rows[1]?.heldUntil, 'the same window read in UTC').toBeNull();
  });

  it('re-holds once when the window moved over a held message, and sends on the second move', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '15:00',
      endsAt: '17:00',
      timeZone: 'UTC',
    });
    const before = personalJobs(harness).length;
    await commit(harness, await decide(harness, 'task.question.asked'));
    // The owner moves the window's end to 18:00 while the message is held.
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '15:00',
      endsAt: '18:00',
      timeZone: 'UTC',
    });
    moveTo(harness, FRIDAY_1700);
    await harness.drain();
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'pending',
      heldUntil: FRIDAY_1800,
    });
    expect(harness.personal.channels.delivered).toHaveLength(0);
    const jobs = personalJobs(harness).slice(before);
    expect(jobs.map((job) => job.startAfter?.toISOString())).toEqual([FRIDAY_1700, FRIDAY_1800]);
    expect((jobs[1]?.data as { re_held?: boolean } | undefined)?.re_held).toBe(true);
    // …and moves it again: the message was re-held once, so it is sent at 18:00 anyway.
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '15:00',
      endsAt: '20:00',
      timeZone: 'UTC',
    });
    moveTo(harness, FRIDAY_1800);
    await harness.drain();
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'delivered',
      heldUntil: FRIDAY_1800,
    });
    expect(harness.personal.channels.delivered).toHaveLength(1);
    expect(personalJobs(harness).slice(before), 'no third wake-up').toHaveLength(2);
  });

  it('holds a message decided outside any window when the owner sets one before it is sent', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    await decide(harness, 'task.question.asked');
    const [row] = harness.personal.store.rows;
    expect(row?.heldUntil).toBeNull();
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '15:00',
      endsAt: '17:00',
      timeZone: 'UTC',
    });
    const data = {
      duty: 'notify_personal' as const,
      notification_id: row?.id as string,
      task_id: row?.taskId as string,
    };
    await runPersonalNotification(dutyOptions(harness), data, {});
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'pending',
      heldUntil: FRIDAY_1700,
    });
    // The re-hold's own wake-up, inside a window moved again, sends.
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '15:00',
      endsAt: '18:00',
      timeZone: 'UTC',
    });
    moveTo(harness, FRIDAY_1700);
    await runPersonalNotification(dutyOptions(harness), { ...data, re_held: true }, {});
    expect(harness.personal.store.rows[0]?.status).toBe('delivered');
  });

  it('never re-holds a row the recovery pass re-enqueued: its wake-up carries only the row', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    await own(harness, OWNER);
    await decide(harness, 'task.question.asked');
    const [row] = harness.personal.store.rows;
    expect(
      await harness.personal.store.markRecoveryAttempt({} as never, {
        id: row?.id as Id,
        at: FRIDAY_1600 as IsoDateTime,
      }),
    ).toBe(true);
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '15:00',
      endsAt: '17:00',
      timeZone: 'UTC',
    });
    await runPersonalNotification(
      dutyOptions(harness),
      {
        duty: 'notify_personal',
        notification_id: row?.id as string,
        task_id: row?.taskId as string,
      },
      {},
    );
    expect(harness.personal.store.rows[0]).toMatchObject({
      status: 'delivered',
      heldUntil: null,
    });
  });

  it('sends nothing for a question answered while its message was held, and never re-holds it', async () => {
    const { harness, question } = await askedOnFriday();
    harness.script('refinement', completedRun(REFINED_SPEC));
    seed(harness);
    await own(harness, OWNER);
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '15:00',
      endsAt: '17:00',
      timeZone: 'UTC',
    });
    const before = personalJobs(harness).length;
    await commit(harness, await decide(harness, 'task.question.asked'));
    await answerTaskQuestion(harness.commands, {
      questionId: question.id,
      answer: 'EUR',
      userId: USER,
      role: 'member',
      channel: 'ticket',
    });
    // The window moved too: an answered question is skipped before the window is read.
    harness.personal.store.setQuietHours(OWNER, {
      startsAt: '15:00',
      endsAt: '18:00',
      timeZone: 'UTC',
    });
    moveTo(harness, FRIDAY_1700);
    await harness.drain();
    const questionRow = harness.personal.store.rows.find(
      (row) => row.notificationClass === 'question',
    );
    expect(questionRow).toMatchObject({
      status: 'skipped',
      reason: 'no_longer_waiting',
      heldUntil: FRIDAY_1700,
    });
    expect(
      personalJobs(harness)
        .slice(before)
        .filter(
          (job) => (job.data as { notification_id?: string }).notification_id === questionRow?.id,
        ),
      'one wake-up: nothing re-held, nothing dropped into a digest',
    ).toHaveLength(1);
    expect(
      harness.personal.channels.delivered.filter((message) =>
        message.subject.endsWith('has a question for you'),
      ),
    ).toHaveLength(0);
  });

  it('sends a shadow task’s message as the executor’s would_have, reaching nobody', async () => {
    const { harness } = await askedOnFriday();
    seed(harness);
    const opened = await harness.personal.channels.open(CHANNEL);
    expect(opened).not.toBeNull();
    const outcome = await sendPersonalMessage({
      executor: harness.personal.channels.executor,
      channel: opened?.channel as NonNullable<typeof opened>['channel'],
      redactor: exactSecretRedactor([]),
      message: { recipient: 'owner@example.test', subject: 'A subject', text: 'A text' },
      mode: 'shadow',
      projectId: PROJECT,
      taskId: taskOf(harness).task.id,
      idempotencyKey: 'personal:shadow-case',
      payload: { provider: 'fake-notification' },
    });
    expect(outcome.status).toBe('would_have');
    expect(harness.personal.channels.delivered).toHaveLength(0);
    // …and a normal one does reach the channel (the counter moves).
    await sendPersonalMessage({
      executor: harness.personal.channels.executor,
      channel: opened?.channel as NonNullable<typeof opened>['channel'],
      redactor: exactSecretRedactor([]),
      message: { recipient: 'owner@example.test', subject: 'A subject', text: 'A text' },
      mode: 'normal',
      projectId: PROJECT,
      taskId: taskOf(harness).task.id,
      idempotencyKey: 'personal:normal-case',
      payload: { provider: 'fake-notification' },
    });
    expect(harness.personal.channels.delivered).toHaveLength(1);
  });
});
