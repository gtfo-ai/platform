/**
 * Composing the feedback projection (M32 S-32.2, TD-041 item 2): the handler a bus registers, and
 * the backfill a worker runs once at every start.
 *
 * The same shape as `stats/runtime.ts`: which handler listens to which event at which priority is
 * the product, so `EVENT_CONSUMPTION` is held to the list returned here rather than to a second
 * list written in a test.
 *
 * ## The backfill
 *
 * `feedback.received` was appended for months before anything read it, so the rows that existed
 * before this build are written by {@link backfillFeedback}: `replayEvents` over the log for this
 * handler alone (the event types are derived from it, so the read is `feedback.received` only).
 * It runs **after** the handler is registered; an event the
 * dispatcher serves at the same moment is claimed once through `handler_executions`, so the overlap
 * is safe, and a second start finds every claim `succeeded` and writes nothing.
 *
 * **A failure is logged and does not stop the start** — a list a maintainer reads is not worth a
 * worker that will not start. `replayEvents` *returns* a handler's failure rather than throwing it,
 * so both shapes are caught here, and the next start resumes the pass.
 */
import type { EventHandler } from '../events/handler.js';
import { type ReplayReport, replayEvents } from '../events/replay.js';
import type { EventStore } from '../ports/event-store.js';
import type { Logger } from '../ports/logger.js';
import { silentLogger } from '../ports/logger.js';
import type { UnitOfWork } from '../ports/unit-of-work.js';
import { type FeedbackProjectorOptions, feedbackProjector } from './projector.js';

export type FeedbackRuntimeOptions = FeedbackProjectorOptions;

export const feedbackHandlers = (options: FeedbackRuntimeOptions): readonly EventHandler[] => [
  feedbackProjector(options),
];

export interface FeedbackBackfillOptions {
  /** The handlers {@link feedbackHandlers} returned — the very ones registered on the bus. */
  readonly handlers: readonly EventHandler[];
  readonly eventStore: EventStore;
  readonly unitOfWork: UnitOfWork;
  readonly logger?: Logger;
}

/**
 * Replays `feedback.received` into the projection; the report, or `null` when the pass threw.
 * Never throws (see the module note).
 */
export const backfillFeedback = async (
  options: FeedbackBackfillOptions,
): Promise<ReplayReport | null> => {
  const logger = options.logger ?? silentLogger;
  try {
    const report = await replayEvents(
      { store: options.eventStore, unitOfWork: options.unitOfWork, logger },
      { handlers: options.handlers },
    );
    if (report.failures.length > 0) {
      logger.error(
        { failures: report.failures, applied: report.applied, last_position: report.lastPosition },
        'feedback: the backfill stopped at an event it could not project; the next start resumes it',
      );
    } else if (report.applied > 0) {
      logger.info(
        { applied: report.applied, scanned: report.scanned },
        'feedback: back-filled earlier feedback into the maintainers’ list',
      );
    }
    return report;
  } catch (error) {
    logger.error(
      { err: error },
      'feedback: the backfill failed; the worker starts anyway and the next start retries it',
    );
    return null;
  }
};
