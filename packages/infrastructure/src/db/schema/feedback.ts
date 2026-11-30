/**
 * The feedback projection (M32 S-32.2, TD-041). Mirrors `migrations/0126_feedback.sql`, whose
 * header carries the argument: every column but `handled_*` is the published `feedbackRecordSchema`
 * written by one handler on `feedback.received`; the two `handled_*` columns are the table's own
 * state, written by `POST /api/feedback/:id/handled`, and a rebuild from the log would lose them.
 */
import type { ExternalIdentity } from '@platform/contracts';
import { bigint, jsonb, pgTable, smallint, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const feedback = pgTable('feedback', {
  // The record's own id, never a default: the handler's `on conflict (id) do nothing` keys on it.
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  taskId: uuid('task_id'),
  eventPosition: bigint('event_position', { mode: 'number' }).notNull(),
  scope: text('scope').notNull(),
  stage: text('stage'),
  artifactId: uuid('artifact_id'),
  rating: smallint('rating'),
  text: text('text').notNull(),
  authorUserId: uuid('author_user_id'),
  authorIdentity: jsonb('author_identity').$type<ExternalIdentity>(),
  sourceChannel: text('source_channel').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  handledAt: timestamp('handled_at', { withTimezone: true }),
  handledByUserId: uuid('handled_by_user_id'),
});

export type FeedbackRow = typeof feedback.$inferSelect;
