/**
 * The storage half of a person's own notification settings (BD-036 decision 1 and its amendment,
 * S-31.5): `notification_preferences` (class × provider, on or off; a cell with no row is on), the
 * organisation's live notification channels, and where the person stands on each — the same rule
 * the `notify_personal` duty asks at send (`PostgresPersonalNotificationStore.recipient`), spelled
 * here for the settings screen: email needs `users.email_verified`, Telegram a linked
 * `notification_addresses` row, Slack a linked `user_identities` row.
 */
import type { PersonalPreferenceRow, PersonalRecipient } from '@platform/application';
import type { PersonalNotificationClass } from '@platform/contracts';
import { sql } from 'drizzle-orm';
import type { Database } from './identity-queries.js';
import { insertHumanAction } from './onboarding-queries.js';

/** One live channel: `type = 'notification'`, not retired. */
export interface LiveChannelRow {
  readonly id: string;
  readonly provider: string;
}

export const listLiveNotificationChannels = async (
  database: Database,
): Promise<LiveChannelRow[]> => {
  const { rows } = await database.execute<{ id: string; provider: string }>(sql`
    select id, provider from integrations
     where type = 'notification' and retired_at is null
     order by provider
  `);
  return rows.map((row) => ({ id: row.id, provider: row.provider }));
};

export const readNotificationPreferences = async (
  database: Database,
  userId: string,
): Promise<PersonalPreferenceRow[]> => {
  const { rows } = await database.execute<{ class: string; provider: string; enabled: boolean }>(
    sql`select class, provider, enabled from notification_preferences where user_id = ${userId}::uuid`,
  );
  return rows.map((row) => ({
    notificationClass: row.class as PersonalNotificationClass,
    provider: row.provider,
    enabled: row.enabled,
  }));
};

/**
 * Sets the cells, each an upsert, and records the `human_actions` row — in one transaction, so a
 * change and its audit commit together. A cell left out keeps its value.
 */
export const saveNotificationPreferences = async (
  database: Database,
  input: {
    readonly userId: string;
    readonly cells: readonly PersonalPreferenceRow[];
  },
): Promise<void> => {
  await database.transaction(async (tx) => {
    for (const cell of input.cells) {
      await tx.execute(sql`
        insert into notification_preferences (user_id, class, provider, enabled, updated_at)
        values (${input.userId}::uuid, ${cell.notificationClass}, ${cell.provider}, ${cell.enabled}, now())
        on conflict (user_id, class, provider)
        do update set enabled = excluded.enabled, updated_at = excluded.updated_at
      `);
    }
    await insertHumanAction(tx, {
      userId: input.userId,
      action: 'notification_preferences.update',
      params: {
        cells: input.cells.map((cell) => ({
          class: cell.notificationClass,
          provider: cell.provider,
          enabled: cell.enabled,
        })),
      },
    });
  });
};

/** Where the person is reached on a channel of this kind, or why not — the duty's rule. */
export const recipientOf = async (
  database: Database,
  input: {
    readonly userId: string;
    readonly channelId: string;
    readonly kind: 'email' | 'chat_id' | 'user_id';
  },
): Promise<PersonalRecipient> => {
  if (input.kind === 'email') {
    const { rows } = await database.execute<{ email: string; email_verified: boolean }>(
      sql`select email, email_verified from users where id = ${input.userId}::uuid`,
    );
    const user = rows[0];
    return user === undefined || !user.email_verified
      ? { kind: 'skip', reason: 'email_unverified' }
      : { kind: 'address', address: user.email };
  }
  if (input.kind === 'user_id') {
    const { rows } = await database.execute<{ external_id: string }>(sql`
      select external_id from user_identities
       where user_id = ${input.userId}::uuid and provider = 'slack' and kind = 'person'
       order by created_at limit 1
    `);
    const identity = rows[0];
    return identity === undefined
      ? { kind: 'skip', reason: 'no_address' }
      : { kind: 'address', address: identity.external_id };
  }
  const { rows } = await database.execute<{ address: string; status: string }>(sql`
    select address, status from notification_addresses
     where user_id = ${input.userId}::uuid and channel_id = ${input.channelId}::uuid
  `);
  const address = rows[0];
  if (address === undefined) {
    return { kind: 'skip', reason: 'no_address' };
  }
  return address.status === 'unreachable'
    ? { kind: 'skip', reason: 'unreachable' }
    : { kind: 'address', address: address.address };
};
