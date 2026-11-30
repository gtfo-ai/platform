/**
 * **A personal notification whose wake-up was lost** (TD-039 decision 5, S-31.5) — the
 * `personal_notification` row of the recovery pass (`./stranded.ts`), shaped like
 * `notification_repost`.
 *
 * The decision commits its `personal_notifications` rows and enqueues one `notify_personal` per row
 * **after** the commit (`HandlerContext.afterCommit`, or the reminder's next line). A process that
 * dies between the two leaves a row `pending` with no job; so does a last try that **expired**
 * rather than threw, which the duty never saw. Nothing else would ever end it.
 *
 * ## What it finds, and the bound
 *
 * A row still `pending` whose moment — `held_until` when it is held (quiet hours, S-31.6), else
 * `created_at` — is more than {@link PERSONAL_NOTIFICATION_STRANDED_AFTER_MS} ago:
 *
 *  - **not yet attempted**: `recovery_attempted_at` is stamped (in a transaction of its own,
 *    **before** the enqueue — `runAttemptOrEndSite`'s order, so a crash costs the row its attempt
 *    rather than looping), and one `notify_personal` is enqueued with the row's id;
 *  - **attempted, and the attempt is older than {@link PERSONAL_NOTIFICATION_ENDING_AFTER_MS}** —
 *    `pipeline.outbound`'s whole retry window: the row is ended `failed: stranded`. A job still
 *    retrying through an outage ends its own row first (`retries_exhausted` at its last try), so
 *    the recovery ends only a row nothing is working on any more. The person's settings and the
 *    row say so.
 *
 * The duty re-checks everything before it sends (owner, account, preference, condition, address),
 * so a re-enqueued row that is no longer worth sending ends `skipped` with its reason, never a stale
 * message. A row ended between the read and the write is left alone: both writes are conditional on
 * `pending`.
 *
 * **What overlaps, stated**: a row whose job is still retrying looks like a row with no job, so it
 * is re-enqueued once at ten minutes; the duplicate sends under the same idempotency key (the
 * executor replays a send that happened), so the person is told at most once. A send that lands
 * after a `stranded` ending replaces it with `delivered`.
 */
import type { Id, IsoDateTime } from '@platform/contracts';
import { enqueuePersonalNotification } from '../notify/personal-decide.js';
import type { PersonalNotificationStore } from '../notify/personal-ports.js';
import { retryWindowMs } from '../pipeline/jobs.js';
import { PIPELINE_OUTBOUND_RETRY } from '../ports/job-queues.js';
import type { Jobs } from '../ports/jobs.js';
import type { Logger } from '../ports/logger.js';
import { silentLogger } from '../ports/logger.js';
import type { UnitOfWork } from '../ports/unit-of-work.js';

/** The site name the pass reports under (`./stranded.ts`). */
export const PERSONAL_NOTIFICATION_SITE = 'personal_notification';

/** TD-039 decision 5: a row with no outcome ten minutes after its moment is re-enqueued once. */
export const PERSONAL_NOTIFICATION_STRANDED_AFTER_MS = 10 * 60_000;

/**
 * How long after its one re-enqueue a row that still has no outcome is ended `failed: stranded`:
 * `pipeline.outbound`'s whole retry window (`PROVIDER_JOB_RETRY`, about five hours), never less than
 * the ten minutes above. A job still retrying through a provider outage ends its own row at its last
 * try (`retries_exhausted`), so the recovery never cuts an outage short (the #218 review).
 */
export const PERSONAL_NOTIFICATION_ENDING_AFTER_MS = Math.max(
  PERSONAL_NOTIFICATION_STRANDED_AFTER_MS,
  retryWindowMs(PIPELINE_OUTBOUND_RETRY),
);

export interface PersonalNotificationRecoverySite {
  readonly store: Pick<PersonalNotificationStore, 'stranded' | 'markRecoveryAttempt' | 'finish'>;
}

export const recoverPersonalNotifications = async (
  options: { readonly unitOfWork: UnitOfWork; readonly jobs: Jobs; readonly logger?: Logger },
  site: PersonalNotificationRecoverySite,
  input: { readonly now: IsoDateTime; readonly limit: number },
): Promise<{ readonly found: number; readonly reEnqueued: number; readonly ended: number }> => {
  const logger = options.logger ?? silentLogger;
  const dueBefore = new Date(
    Date.parse(input.now) - PERSONAL_NOTIFICATION_STRANDED_AFTER_MS,
  ).toISOString() as IsoDateTime;
  const attemptedBefore = new Date(
    Date.parse(input.now) - PERSONAL_NOTIFICATION_ENDING_AFTER_MS,
  ).toISOString() as IsoDateTime;
  const rows = await options.unitOfWork.transaction(async (scope) =>
    site.store.stranded(scope.tx, {
      dueBefore,
      attemptedBefore,
      limit: Math.max(0, input.limit),
    }),
  );
  let reEnqueued = 0;
  let ended = 0;
  for (const row of rows) {
    if (row.recoveryAttemptedAt === null) {
      const marked = await options.unitOfWork.transaction(async (scope) =>
        site.store.markRecoveryAttempt(scope.tx, { id: row.id, at: input.now }),
      );
      if (!marked) {
        continue;
      }
      await enqueuePersonalNotification(options.jobs, {
        duty: 'notify_personal',
        notification_id: row.id,
        task_id: row.taskId,
      });
      reEnqueued += 1;
      logger.warn(
        { notification_id: row.id, task_id: row.taskId, held_until: row.heldUntil },
        'a personal notification had no outcome ten minutes after it was due, so it is re-enqueued once (TD-039 decision 5)',
      );
      continue;
    }
    if (Date.parse(row.recoveryAttemptedAt) >= Date.parse(attemptedBefore)) {
      // Attempted, and its job may still be inside its retries.
      continue;
    }
    const finished = await options.unitOfWork.transaction(async (scope) =>
      site.store.finish(scope.tx, {
        id: row.id as Id,
        status: 'failed',
        reason: 'stranded',
        at: input.now,
      }),
    );
    if (finished) {
      ended += 1;
      logger.warn(
        { notification_id: row.id, task_id: row.taskId, attempted_at: row.recoveryAttemptedAt },
        'a personal notification re-enqueued once still had no outcome, so it ends failed: stranded (TD-039 decision 5)',
      );
    }
  }
  return { found: rows.length, reEnqueued, ended };
};
