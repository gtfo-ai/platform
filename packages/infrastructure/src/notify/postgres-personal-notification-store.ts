/**
 * `PersonalNotificationStore` on PostgreSQL — the M31 tables of migration 0125 (S-31.5, TD-039
 * decision 5).
 *
 * Every method takes the caller's `Transaction` and narrows it with `postgresTransaction`, so the
 * decision's rows commit with the event that caused them and nothing here opens a transaction.
 *
 * ## Statements worth reading twice
 *
 *  - **`record` is `on conflict (user_id, channel_id, cause_key, class) do nothing returning id`**
 *    over the unique index `personal_notifications_cause_key`: a redelivered event, a retried sweep
 *    and two processes deciding one cause insert one row, and the caller is told which ids **it**
 *    inserted, so only those are enqueued.
 *  - **`finish` and `markRecoveryAttempt` are conditional on `status = 'pending'`** (and the mark on
 *    an unstamped row), so a retry beside the recovery's re-enqueue records one outcome — except
 *    that a `delivered`/`would_have` replaces a `failed: stranded`, so a send that landed after the
 *    recovery gave up is recorded as what it was; and
 *    `finished_at` is written with every ending — the table's `personal_notifications_finished_shape`
 *    check holds `(status = 'pending') = (finished_at is null)`.
 *  - **A live channel is `type = 'notification' and retired_at is null`.** A retired channel keeps
 *    its row for the audit (S-31.1) and is never decided for or sent through.
 */
import type {
  NewPersonalNotification,
  PersonalChannelRow,
  PersonalNotificationStore,
  PersonalPreferenceRow,
  PersonalRecipient,
  StoredPersonalNotification,
  StoredQuietHours,
  StrandedPersonalNotification,
  Transaction,
} from '@platform/application';
import type { Id, IsoDateTime, PersonalNotificationClass } from '@platform/contracts';
import { postgresTransaction } from '../events/postgres-unit-of-work.js';
import type { SqlExecutor } from '../events/sql.js';

const sqlOf = (tx: Transaction): SqlExecutor => postgresTransaction(tx).client;

const iso = (value: Date | string | null): IsoDateTime | null =>
  value === null ? null : (new Date(value).toISOString() as IsoDateTime);

/**
 * PostgreSQL's `time` arrives as `HH:MM:SS` (node-postgres leaves it a string); the window is
 * `HH:MM` everywhere else, and `minutesOfDay` refuses the longer form — so it is cut here, the one
 * place the column is read. Seconds are never written (the API takes `HH:MM`).
 */
export const timeOfDayOf = (value: string): string => value.slice(0, 5);

interface PersonalRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  channel_id: string;
  task_id: string;
  class: string;
  cause_key: string;
  status: string;
  reason: string | null;
  held_until: Date | string | null;
  recovery_attempted_at: Date | string | null;
  created_at: Date | string;
}

const toStored = (row: PersonalRow): StoredPersonalNotification => ({
  id: row.id as Id,
  userId: row.user_id as Id,
  channelId: row.channel_id as Id,
  taskId: row.task_id as Id,
  notificationClass: row.class as PersonalNotificationClass,
  causeKey: row.cause_key,
  status: row.status as StoredPersonalNotification['status'],
  reason: row.reason,
  heldUntil: iso(row.held_until),
  recoveryAttemptedAt: iso(row.recovery_attempted_at),
  createdAt: iso(row.created_at) as IsoDateTime,
});

export const createPostgresPersonalNotificationStore = (): PersonalNotificationStore => ({
  liveChannels: async (tx) => {
    const { rows } = await sqlOf(tx).query<{ id: string; provider: string }>(
      `select id, provider from integrations
        where type = 'notification' and retired_at is null
        order by provider`,
    );
    return rows.map((row): PersonalChannelRow => ({ id: row.id as Id, provider: row.provider }));
  },
  channelProvider: async (tx, channelId) => {
    const { rows } = await sqlOf(tx).query<{ provider: string }>(
      `select provider from integrations
        where id = $1 and type = 'notification' and retired_at is null`,
      [channelId],
    );
    return rows[0]?.provider ?? null;
  },
  preferences: async (tx, userId) => {
    const { rows } = await sqlOf(tx).query<{ class: string; provider: string; enabled: boolean }>(
      'select class, provider, enabled from notification_preferences where user_id = $1',
      [userId],
    );
    return rows.map(
      (row): PersonalPreferenceRow => ({
        notificationClass: row.class as PersonalNotificationClass,
        provider: row.provider,
        enabled: row.enabled,
      }),
    );
  },
  record: async (tx, entries: readonly NewPersonalNotification[]) => {
    if (entries.length === 0) {
      return [];
    }
    const { rows } = await sqlOf(tx).query<{ id: string }>(
      `insert into personal_notifications
         (id, user_id, channel_id, task_id, class, cause_key, created_at, held_until)
       select * from unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[],
                            $7::timestamptz[], $8::timestamptz[])
       on conflict (user_id, channel_id, cause_key, class) do nothing
       returning id`,
      [
        entries.map((entry) => entry.id),
        entries.map((entry) => entry.userId),
        entries.map((entry) => entry.channelId),
        entries.map((entry) => entry.taskId),
        entries.map((entry) => entry.notificationClass),
        entries.map((entry) => entry.causeKey),
        entries.map((entry) => entry.createdAt),
        entries.map((entry) => entry.heldUntil),
      ],
    );
    return rows.map((row) => row.id as Id);
  },
  load: async (tx, id) => {
    const { rows } = await sqlOf(tx).query<PersonalRow>(
      `select id, user_id, channel_id, task_id, class, cause_key, status, reason, held_until,
              recovery_attempted_at, created_at
         from personal_notifications where id = $1`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? null : toStored(row);
  },
  quietHours: async (tx, userId) => {
    const { rows } = await sqlOf(tx).query<{
      starts_at: string;
      ends_at: string;
      time_zone: string | null;
    }>('select starts_at, ends_at, time_zone from notification_quiet_hours where user_id = $1', [
      userId,
    ]);
    const row = rows[0];
    return row === undefined
      ? null
      : ({
          startsAt: timeOfDayOf(row.starts_at),
          endsAt: timeOfDayOf(row.ends_at),
          timeZone: row.time_zone,
        } satisfies StoredQuietHours);
  },
  holdUntil: async (tx, input) => {
    const { rowCount } = await sqlOf(tx).query(
      `update personal_notifications set held_until = $2
        where id = $1 and status = 'pending'`,
      [input.id, input.heldUntil],
    );
    return (rowCount ?? 0) > 0;
  },
  userActive: async (tx, userId) => {
    const { rows } = await sqlOf(tx).query<{ status: string }>(
      'select status from users where id = $1',
      [userId],
    );
    return rows[0]?.status === 'active';
  },
  recipient: async (tx, input): Promise<PersonalRecipient> => {
    if (input.kind === 'email') {
      const { rows } = await sqlOf(tx).query<{ email: string; email_verified: boolean }>(
        'select email, email_verified from users where id = $1',
        [input.userId],
      );
      const user = rows[0];
      return user === undefined || !user.email_verified
        ? { kind: 'skip', reason: 'email_unverified' }
        : { kind: 'address', address: user.email };
    }
    if (input.kind === 'user_id') {
      // Slack DM (TD-039 decision 4): the person's linked Slack identity, never a lookup by email.
      const { rows } = await sqlOf(tx).query<{ external_id: string }>(
        `select external_id from user_identities
          where user_id = $1 and provider = 'slack' and kind = 'person'
          order by created_at limit 1`,
        [input.userId],
      );
      const identity = rows[0];
      return identity === undefined
        ? { kind: 'skip', reason: 'no_address' }
        : { kind: 'address', address: identity.external_id };
    }
    const { rows } = await sqlOf(tx).query<{ address: string; status: string }>(
      'select address, status from notification_addresses where user_id = $1 and channel_id = $2',
      [input.userId, input.channelId],
    );
    const address = rows[0];
    if (address === undefined) {
      return { kind: 'skip', reason: 'no_address' };
    }
    return address.status === 'unreachable'
      ? { kind: 'skip', reason: 'unreachable' }
      : { kind: 'address', address: address.address };
  },
  markUnreachable: async (tx, input) => {
    await sqlOf(tx).query(
      `update notification_addresses set status = 'unreachable', updated_at = $3
        where user_id = $1 and channel_id = $2`,
      [input.userId, input.channelId, input.at],
    );
  },
  finish: async (tx, input) => {
    const { rowCount } = await sqlOf(tx).query(
      `update personal_notifications set status = $2, reason = $3, finished_at = $4
        where id = $1
          and (status = 'pending'
               or (status = 'failed' and reason = 'stranded'
                   and $2 in ('delivered', 'would_have')))`,
      [input.id, input.status, input.reason, input.at],
    );
    return (rowCount ?? 0) > 0;
  },
  stranded: async (tx, input) => {
    const { rows } = await sqlOf(tx).query<{
      id: string;
      task_id: string;
      held_until: Date | string | null;
      recovery_attempted_at: Date | string | null;
    }>(
      `select id, task_id, held_until, recovery_attempted_at
         from personal_notifications
        where status = 'pending'
          and coalesce(held_until, created_at) < $1
          and (recovery_attempted_at is null or recovery_attempted_at < $3)
        order by coalesce(held_until, created_at), id
        limit $2`,
      [input.dueBefore, input.limit, input.attemptedBefore],
    );
    return rows.map(
      (row): StrandedPersonalNotification => ({
        id: row.id as Id,
        taskId: row.task_id as Id,
        heldUntil: iso(row.held_until),
        recoveryAttemptedAt: iso(row.recovery_attempted_at),
      }),
    );
  },
  markRecoveryAttempt: async (tx, input) => {
    const { rowCount } = await sqlOf(tx).query(
      `update personal_notifications set recovery_attempted_at = $2
        where id = $1 and status = 'pending' and recovery_attempted_at is null`,
      [input.id, input.at],
    );
    return (rowCount ?? 0) > 0;
  },
});
