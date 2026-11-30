/**
 * The feedback projection's PostgreSQL adapter (M32 S-32.2, TD-041).
 *
 * `createPostgresFeedbackStore` is the `FeedbackStore` the projector writes `feedback` through. The
 * handled mark is written by `apps/server` (`queries/feedback-queries.ts`), never here.
 */
export * from './postgres-feedback-store.js';
