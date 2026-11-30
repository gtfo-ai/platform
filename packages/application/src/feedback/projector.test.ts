/**
 * The feedback projector and its start-up backfill, over the in-memory store and the **real**
 * `EventBus` and `replayEvents` (M32 S-32.2, TD-041 item 2).
 *
 * The rows on a real database — a redelivery writing nothing, two pre-existing events back-filled at
 * a worker start and a second start writing nothing, a deleted project's event skipped — are
 * `test/integration/feedback/feedback-projection.integration.test.ts`.
 */
import type { DomainEvent, FeedbackRecord, Id } from '@platform/contracts';
import { domainEventSchemasByType } from '@platform/contracts';
import { describe, expect, it } from 'vitest';
import { EventBus } from '../events/event-bus.js';
import type { Logger } from '../ports/logger.js';
import { MemoryEventing } from '../testing/memory-eventing.js';
import { createMemoryFeedbackStore } from '../testing/memory-feedback.js';
import { FEEDBACK_HANDLER, FEEDBACK_PRIORITY } from './projector.js';
import { backfillFeedback, feedbackHandlers } from './runtime.js';

const PROJECT = '00000000-0000-4000-8000-0000000000b1' as Id;
const TASK = '00000000-0000-4000-8000-0000000000c1' as Id;
const AUTHOR = '00000000-0000-4000-8000-0000000000a1' as Id;

let eventId = 0;

const record = (id: string, text: string): FeedbackRecord => ({
  id: id as Id,
  project_id: PROJECT,
  task_id: TASK,
  author_user_id: AUTHOR,
  author_identity: null,
  scope: 'stage',
  stage: 'implementation',
  artifact_id: null,
  text,
  rating: 1,
  source_channel: 'ui',
  created_at: '2026-11-30T09:00:00.000Z',
});

const received = (feedback: FeedbackRecord, seq: number): DomainEvent => {
  eventId += 1;
  return domainEventSchemasByType['feedback.received'].parse({
    id: `00000000-0000-4000-9000-${eventId.toString(16).padStart(12, '0')}`,
    stream_type: 'task',
    stream_id: TASK,
    stream_seq: seq,
    correlation_id: TASK,
    cause_event_id: null,
    actor: { kind: 'user', user_id: AUTHOR },
    occurred_at: feedback.created_at,
    type: 'feedback.received',
    payload: { project_id: PROJECT, task_id: TASK, feedback },
  }) as DomainEvent;
};

const FIRST = record('00000000-0000-4000-8000-0000000000f1', 'The plan missed the retry budget.');
const SECOND = record('00000000-0000-4000-8000-0000000000f2', 'Good work on the tests.');

const drain = async (memory: MemoryEventing, bus: EventBus): Promise<void> => {
  for (let guard = 0; guard < 50; guard += 1) {
    const next = memory.pending[0];
    if (next === undefined) {
      return;
    }
    const stored = memory.log.find((row) => row.position === next.eventPosition);
    if (stored === undefined) {
      return;
    }
    await bus.dispatch(stored);
  }
  throw new Error('drain did not finish');
};

describe('the feedback projector', () => {
  it('is registered at 250 in the projection band, for feedback.received alone', () => {
    const [handler, ...rest] = feedbackHandlers({ store: createMemoryFeedbackStore() });
    expect(rest).toEqual([]);
    expect(handler?.name).toBe(FEEDBACK_HANDLER);
    expect(handler?.priority).toBe(FEEDBACK_PRIORITY);
    expect(FEEDBACK_PRIORITY).toBe(250);
    expect(handler?.eventTypes).toEqual(['feedback.received']);
  });

  it('writes one row per event, with the record and its log position', async () => {
    const memory = new MemoryEventing();
    const bus = new EventBus({ unitOfWork: memory, retryDelayMs: 0, maxRetryDelayMs: 0 });
    const store = createMemoryFeedbackStore();
    for (const handler of feedbackHandlers({ store })) {
      bus.register(handler);
    }
    await memory.transaction(async (scope) =>
      scope.events.append([received(FIRST, 1), received(SECOND, 2)]),
    );
    await drain(memory, bus);

    const positions = memory.log.map((row) => row.position);
    expect(store.rows()).toEqual([
      { feedback: FIRST, eventPosition: positions[0] },
      { feedback: SECOND, eventPosition: positions[1] },
    ]);
  });

  it('writes nothing for a redelivery', async () => {
    const memory = new MemoryEventing();
    const bus = new EventBus({ unitOfWork: memory, retryDelayMs: 0, maxRetryDelayMs: 0 });
    const store = createMemoryFeedbackStore();
    for (const handler of feedbackHandlers({ store })) {
      bus.register(handler);
    }
    await memory.transaction(async (scope) => scope.events.append([received(FIRST, 1)]));
    await drain(memory, bus);
    for (const stored of memory.log) {
      await bus.dispatch(stored);
    }
    expect(store.rows()).toHaveLength(1);
  });
});

describe('backfillFeedback — the start-up pass over events no build read', () => {
  it('writes the events appended before the handler existed, and a second start writes nothing', async () => {
    const memory = new MemoryEventing();
    // The build before this one: nothing consumes `feedback.received`, so a sweep completes it.
    const sweeper = new EventBus({ unitOfWork: memory });
    await memory.transaction(async (scope) =>
      scope.events.append([received(FIRST, 1), received(SECOND, 2)]),
    );
    await drain(memory, sweeper);
    expect(await memory.store.countPendingDispatch()).toBe(0);

    const store = createMemoryFeedbackStore();
    const handlers = feedbackHandlers({ store });
    const first = await backfillFeedback({
      handlers,
      eventStore: memory.store,
      unitOfWork: memory,
    });
    expect(first?.applied).toBe(2);
    expect(store.rows().map((row) => row.feedback.id)).toEqual([FIRST.id, SECOND.id]);

    const second = await backfillFeedback({
      handlers,
      eventStore: memory.store,
      unitOfWork: memory,
    });
    expect(second?.applied).toBe(0);
    expect(second?.skipped).toBe(2);
    expect(store.rows()).toHaveLength(2);
  });

  it('logs a failure and does not throw, so the worker still starts', async () => {
    const memory = new MemoryEventing();
    await memory.transaction(async (scope) => scope.events.append([received(FIRST, 1)]));
    const errors: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (_fields, message) => errors.push(message),
    };
    const failing = feedbackHandlers({
      store: {
        record: async () => {
          throw new Error('the database refused the row');
        },
      },
    });

    const report = await backfillFeedback({
      handlers: failing,
      eventStore: memory.store,
      unitOfWork: memory,
      logger,
    });
    expect(report?.failures).toHaveLength(1);
    expect(errors.some((message) => message.startsWith('feedback: the backfill stopped'))).toBe(
      true,
    );

    const thrown = await backfillFeedback({
      handlers: failing,
      eventStore: {
        ...memory.store,
        readRange: async () => {
          throw new Error('connection lost');
        },
      } as typeof memory.store,
      unitOfWork: memory,
      logger,
    });
    expect(thrown).toBeNull();
    expect(errors.some((message) => message.startsWith('feedback: the backfill failed'))).toBe(
      true,
    );
  });
});
