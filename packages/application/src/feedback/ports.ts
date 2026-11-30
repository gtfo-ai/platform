/**
 * The feedback projection's persistence port — `feedback` (migration 0126, M32 S-32.2, TD-041).
 *
 * Transaction-bound like `StatsStore` and `HumanTimeStore`, and for the same reason: the row commits
 * with the `handler_executions` claim that says the handler ran (TD-005), so a redelivery and a
 * backfill over a range the dispatcher already served are both no-ops.
 *
 * ## What it deliberately cannot do
 *
 * It inserts and nothing else. The two `handled_*` columns are the table's own state, written by
 * `POST /api/feedback/:id/handled` in `apps/server` — a projection that could write them would be a
 * second writer of a mark a person set, and a rebuild would silently clear them (TD-041 item 3).
 */
import type { FeedbackRecord } from '@platform/contracts';
import type { Transaction } from '../ports/transaction.js';

export interface FeedbackStore {
  /**
   * Records one `feedback.received`'s record at its log position.
   *
   * **The first write wins** (`on conflict (id) do nothing`): a second call for the same record
   * changes nothing, and in particular never resets a handled mark. A record whose project or task
   * no longer exists writes nothing — the row would have gone with it (`on delete cascade`) — and an
   * author who no longer exists is written as `null` (`on delete set null`), so an old event in a
   * backfill can never stop the pass on a foreign key.
   */
  readonly record: (
    tx: Transaction,
    input: { readonly feedback: FeedbackRecord; readonly eventPosition: number },
  ) => Promise<void>;
}
