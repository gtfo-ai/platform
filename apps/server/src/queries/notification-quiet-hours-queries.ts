/**
 * The storage half of a person's quiet hours (TD-039 amendment B, S-31.6): `notification_quiet_hours`
 * (one row per person; no row is no window), and the person's messages a window holds now — the
 * `pending` `personal_notifications` rows whose `held_until` is still ahead, **on tasks the person
 * still owns** (owning the task is the grant, BD-035's 2026-11-30 amendment; a task that changed
 * owner sends its held rows nothing, so listing them would name a task the person no longer holds).
 *
 * PostgreSQL's `time` arrives as `HH:MM:SS`; it is cut to the `HH:MM` the API and the decision speak
 * (the personal-notification store's `timeOfDayOf` makes the same cut for the duty).
 */
import type { PersonalNotificationClass } from '@platform/contracts';
import { sql } from 'drizzle-orm';
import type { Database } from './identity-queries.js';
import { insertHumanAction } from './onboarding-queries.js';

/** The stored window, as the API spells it. */
export interface QuietHoursRow {
  readonly starts_at: string;
  readonly ends_at: string;
  readonly time_zone: string | null;
}

/** One message the window holds now. */
export interface HeldNotificationRow {
  readonly notification_id: string;
  readonly class: PersonalNotificationClass;
  readonly task_id: string;
  readonly ticket_key: string;
  readonly held_until: string;
}

/** `HH:MM:SS` → `HH:MM`; seconds are never written (the API takes `HH:MM`). */
const timeOfDay = (value: string): string => value.slice(0, 5);

/** How many held messages the settings screen lists; the oldest-due first. */
export const HELD_LIST_LIMIT = 50;

export const readQuietHours = async (
  database: Database,
  userId: string,
): Promise<QuietHoursRow | null> => {
  const { rows } = await database.execute<{
    starts_at: string;
    ends_at: string;
    time_zone: string | null;
  }>(
    sql`select starts_at::text as starts_at, ends_at::text as ends_at, time_zone
          from notification_quiet_hours where user_id = ${userId}::uuid`,
  );
  const row = rows[0];
  return row === undefined
    ? null
    : {
        starts_at: timeOfDay(row.starts_at),
        ends_at: timeOfDay(row.ends_at),
        time_zone: row.time_zone,
      };
};

/**
 * Sets the window (an upsert) or removes it (`null`), and records the `human_actions` row — in one
 * transaction, so a change and its audit commit together.
 */
export const saveQuietHours = async (
  database: Database,
  input: { readonly userId: string; readonly window: QuietHoursRow | null },
): Promise<void> => {
  await database.transaction(async (tx) => {
    if (input.window === null) {
      await tx.execute(
        sql`delete from notification_quiet_hours where user_id = ${input.userId}::uuid`,
      );
    } else {
      await tx.execute(sql`
        insert into notification_quiet_hours (user_id, starts_at, ends_at, time_zone, updated_at)
        values (${input.userId}::uuid, ${input.window.starts_at}::time, ${input.window.ends_at}::time,
                ${input.window.time_zone}, now())
        on conflict (user_id) do update
          set starts_at = excluded.starts_at, ends_at = excluded.ends_at,
              time_zone = excluded.time_zone, updated_at = excluded.updated_at
      `);
    }
    await insertHumanAction(tx, {
      userId: input.userId,
      action: 'notification_quiet_hours.update',
      params: { quiet_hours: input.window === null ? null : { ...input.window } },
    });
  });
};

export const listHeldNotifications = async (
  database: Database,
  input: { readonly userId: string; readonly now: string },
): Promise<HeldNotificationRow[]> => {
  const { rows } = await database.execute<{
    id: string;
    class: string;
    task_id: string;
    ticket_key: string;
    held_until: Date | string;
  }>(sql`
    select n.id, n.class, n.task_id, t.ticket_key, n.held_until
      from personal_notifications n
      join tasks t on t.id = n.task_id
     where n.user_id = ${input.userId}::uuid
       and n.status = 'pending'
       and n.held_until > ${input.now}::timestamptz
       and t.owner_user_id = n.user_id
     order by n.held_until, n.id
     limit ${HELD_LIST_LIMIT}
  `);
  return rows.map((row) => ({
    notification_id: row.id,
    class: row.class as PersonalNotificationClass,
    task_id: row.task_id,
    ticket_key: row.ticket_key,
    held_until: new Date(row.held_until).toISOString(),
  }));
};
