/**
 * The feedback projector — the first reader of `feedback.received` (M32 S-32.2, TD-041 item 2).
 *
 * On a pilot instance a person left feedback on a task and nobody ever learned it existed: the
 * command appended the event and nothing consumed it. This handler copies each event's record into
 * `feedback`, which the maintainers' list in the Inbox reads (`GET /api/org/feedback`).
 *
 * **It reads nothing and decides nothing**, which is what makes the backfill equal to the live
 * projection: the row is the event's record plus its log position. The record was redacted at the
 * command (TD-012), so the text is stored as the event carries it.
 *
 * Idempotent twice over: the dispatcher's `handler_executions` claim skips a redelivery, and the
 * store's `on conflict (id) do nothing` makes a second write of the same record a no-op anyway.
 */
import type { DomainEvent } from '@platform/contracts';
import type { EventHandler } from '../events/handler.js';
import type { FeedbackStore } from './ports.js';

/** The handler's name is its `handler_executions` key; renaming it re-runs it over the whole log. */
export const FEEDBACK_HANDLER = 'feedback.projection';

/**
 * TD-005's 200–299 band is notifications, UI and projections. **250**, after the human-time
 * projector (230) and the statistics projector (240), as TD-041 item 2 places it: it depends on
 * neither, and nothing depends on it.
 */
export const FEEDBACK_PRIORITY = 250;

export interface FeedbackProjectorOptions {
  readonly store: FeedbackStore;
}

export const feedbackProjector = (options: FeedbackProjectorOptions): EventHandler => ({
  name: FEEDBACK_HANDLER,
  priority: FEEDBACK_PRIORITY,
  eventTypes: ['feedback.received'],
  handle: async (context) => {
    // The registration above is exactly this one type, so the narrowing states that list.
    const event = context.event.event as Extract<DomainEvent, { type: 'feedback.received' }>;
    await options.store.record(context.scope.tx, {
      feedback: event.payload.feedback,
      eventPosition: context.event.position,
    });
  },
});
