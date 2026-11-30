/**
 * `FeedbackStore` on PostgreSQL — the projection half of `feedback` (migration 0126, M32 S-32.2,
 * TD-041 item 2).
 *
 * Every parameter is cast: in an `insert … select` an untyped parameter is resolved as `text`, not
 * as the target column's type.
 *
 * The method takes the `Transaction` the application ring passes around and narrows it with
 * `postgresTransaction`, so the row commits with the `handler_executions` claim that says the
 * projector ran (TD-005).
 *
 * ## One statement, three decisions
 *
 * - `on conflict (id) do nothing` — the first write wins, and a redelivery or a backfill never
 *   touches `handled_at`/`handled_by_user_id`, which are the table's own state.
 * - `where exists (project) and (task is null or exists (task))` — an old event whose project or
 *   task was deleted writes nothing: its row would have gone with them (`on delete cascade`), and a
 *   foreign-key failure here would stop the backfill at that position on every start.
 * - The author is written only if the user still exists, else `null` — what `on delete set null`
 *   would have left.
 */
import type { FeedbackStore, Transaction } from '@platform/application';
import { postgresTransaction } from '../events/postgres-unit-of-work.js';
import type { SqlExecutor } from '../events/sql.js';

const sqlOf = (tx: Transaction): SqlExecutor => postgresTransaction(tx).client;

export const createPostgresFeedbackStore = (): FeedbackStore => ({
  record: async (tx, input) => {
    const record = input.feedback;
    await sqlOf(tx).query(
      `insert into feedback
         (id, project_id, task_id, event_position, scope, stage, artifact_id, rating, text,
          author_user_id, author_identity, source_channel, created_at)
       select $1::uuid, $2::uuid, $3::uuid, $4::bigint, $5::text, $6::text, $7::uuid,
              $8::smallint, $9::text, (select u.id from users u where u.id = $10::uuid),
              $11::jsonb, $12::text, $13::timestamptz
        where exists (select 1 from projects p where p.id = $2::uuid)
          and ($3::uuid is null or exists (select 1 from tasks t where t.id = $3::uuid))
       on conflict (id) do nothing`,
      [
        record.id,
        record.project_id,
        record.task_id ?? null,
        input.eventPosition,
        record.scope,
        record.stage ?? null,
        record.artifact_id ?? null,
        record.rating ?? null,
        record.text,
        record.author_user_id ?? null,
        record.author_identity === null || record.author_identity === undefined
          ? null
          : JSON.stringify(record.author_identity),
        record.source_channel,
        record.created_at,
      ],
    );
  },
});
