/**
 * Personal notifications (BD-036, TD-039, M31) — mirrors `migrations/0125_personal_notifications.sql`;
 * the DDL is authoritative (its checks and indexes are not declared here) and the parity test
 * enforces the columns.
 */
import type { PersonalNotificationClass } from '@platform/contracts';
import { sql } from 'drizzle-orm';
import { boolean, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { localTime } from './columns.js';

const uuidv7 = sql`uuidv7()`;

/** A person's choice per class × provider; no row is the class's default (on). */
export const notificationPreferences = pgTable(
  'notification_preferences',
  {
    userId: uuid('user_id').notNull(),
    class: text('class').$type<PersonalNotificationClass>().notNull(),
    provider: text('provider').notNull(),
    enabled: boolean('enabled').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.class, table.provider] })],
);

/** One decided message per `(user_id, channel_id, cause_key, class)` (TD-039 decision 5). */
export const personalNotifications = pgTable('personal_notifications', {
  id: uuid('id').primaryKey().default(uuidv7),
  userId: uuid('user_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  taskId: uuid('task_id').notNull(),
  class: text('class').$type<PersonalNotificationClass>().notNull(),
  causeKey: text('cause_key').notNull(),
  status: text('status')
    .$type<'pending' | 'delivered' | 'skipped' | 'failed' | 'would_have'>()
    .notNull()
    .default('pending'),
  /** Why it was `skipped` (required) or `failed` (when known: `stranded`); platform vocabulary. */
  reason: text('reason'),
  /** Quiet hours (TD-039 amendment B): the job starts after this instant; `null` when not held. */
  heldUntil: timestamp('held_until', { withTimezone: true }),
  /** The stranded recovery's once-only mark (TD-039 decision 5); `null` until it re-enqueued. */
  recoveryAttemptedAt: timestamp('recovery_attempted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

/** Where a person is reached on a channel with no address of its own (Telegram's chat id). */
export const notificationAddresses = pgTable(
  'notification_addresses',
  {
    userId: uuid('user_id').notNull(),
    channelId: uuid('channel_id').notNull(),
    address: text('address').notNull(),
    status: text('status').$type<'linked' | 'unreachable'>().notNull().default('linked'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.channelId] })],
);

/** *Connect Telegram*'s one-time tokens: the SHA-256 only, 30 minutes, single use. */
export const notificationLinkTokens = pgTable('notification_link_tokens', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  channelId: uuid('channel_id').notNull(),
  tokenSha256: text('token_sha256').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
});

/** A person's daily quiet window (TD-039 amendment B); `timeZone` null is the organisation's. */
export const notificationQuietHours = pgTable('notification_quiet_hours', {
  userId: uuid('user_id').primaryKey(),
  startsAt: localTime('starts_at').notNull(),
  endsAt: localTime('ends_at').notNull(),
  timeZone: text('time_zone'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
