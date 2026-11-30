/**
 * An in-memory {@link FeedbackStore} — technical/10: fakes are first-class code (M32 S-32.2).
 *
 * What the feedback projector's unit tier and the consumption census run against. The PostgreSQL
 * store is asserted on a database (`test/integration/feedback/feedback-projection.integration.test.ts`).
 *
 * ## Divergence register — a fake may be stricter than the real adapter, never kinder
 *
 * | # | Divergence | Direction | Justification |
 * |---|---|---|---|
 * | 1 | No transaction isolation: a `Transaction` handle is accepted and ignored. | **kinder** | Rollback cannot be faked in a Map; the redelivery and backfill criteria are asserted on PostgreSQL. |
 * | 2 | Every project, task and author exists: the PostgreSQL store's "a gone project or task writes nothing, a gone author writes `null`" is not modelled. | **kinder** | That rule exists for the foreign keys, which only the database has; the integration suite asserts it. |
 */
import type { FeedbackRecord } from '@platform/contracts';
import type { FeedbackStore } from '../feedback/ports.js';

export interface MemoryFeedbackRow {
  readonly feedback: FeedbackRecord;
  readonly eventPosition: number;
}

export interface MemoryFeedbackStore extends FeedbackStore {
  /** The rows, in the order they were first written. */
  rows(): readonly MemoryFeedbackRow[];
}

export const createMemoryFeedbackStore = (): MemoryFeedbackStore => {
  const rows = new Map<string, MemoryFeedbackRow>();
  return {
    record: async (_tx, input) => {
      // `on conflict (id) do nothing`: the first write wins.
      if (!rows.has(input.feedback.id)) {
        rows.set(input.feedback.id, structuredClone(input));
      }
    },
    rows: () => [...rows.values()].map((row) => structuredClone(row)),
  };
};
