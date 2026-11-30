/**
 * Where a person is reached on a channel with no address of its own — Telegram's private chat id —
 * and *Connect Telegram*'s one-time tokens (BD-036, TD-039 decision 4, S-31.3; migration 0125's
 * `notification_addresses` and `notification_link_tokens`).
 *
 * The token itself never reaches this module: it is issued and answered by the route and only its
 * SHA-256 is written ({@link insertTelegramLinkToken}), and the link loop hands {@link consumeTelegramLinkToken}
 * the digest of what a `/start` carried. The claim is **one conditional update** — the channel's
 * unexpired, unused token with this digest — so an expired, used or unknown token, or a token of
 * another channel, matches no row and links nothing; the address is written in the same
 * transaction, so a used token always has its address and an address never outlives a rolled-back
 * claim. Every instant is the database's `now()`.
 */
import type { TelegramLinkClaim, TelegramLinkOutcome } from '@platform/application';
import type { Id, JsonObject } from '@platform/contracts';
import { sql } from 'drizzle-orm';
import type { Database } from './identity-queries.js';
import { type HumanActionInput, insertHumanAction } from './onboarding-queries.js';

/** The organisation's live channel of a provider, as the link loop and the route need it. */
export interface LiveNotificationChannel {
  readonly id: Id;
  readonly provider: string;
  readonly config: JsonObject;
  readonly secretIds: readonly string[];
}

/** The live (not retired) channel of `provider`, or `undefined` when none is configured. */
export const findLiveNotificationChannel = async (
  database: Pick<Database, 'execute'>,
  provider: string,
): Promise<LiveNotificationChannel | undefined> => {
  const result = await database.execute<{
    id: string;
    provider: string;
    config: JsonObject;
    secret_ids: string[] | null;
  }>(sql`
    select id, provider, config, secret_ids
      from integrations
     where type = 'notification' and provider = ${provider} and name = ${provider}
       and retired_at is null
     limit 1`);
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : {
        id: row.id as Id,
        provider: row.provider,
        config: row.config ?? {},
        secretIds: row.secret_ids ?? [],
      };
};

/** The live channel with this id, whatever its provider — `undefined` once it is retired. */
export const findLiveNotificationChannelById = async (
  database: Pick<Database, 'execute'>,
  channelId: Id,
): Promise<LiveNotificationChannel | undefined> => {
  const result = await database.execute<{
    id: string;
    provider: string;
    config: JsonObject;
    secret_ids: string[] | null;
  }>(sql`
    select id, provider, config, secret_ids
      from integrations
     where id = ${channelId} and type = 'notification' and retired_at is null`);
  const row = result.rows[0];
  return row === undefined
    ? undefined
    : {
        id: row.id as Id,
        provider: row.provider,
        config: row.config ?? {},
        secretIds: row.secret_ids ?? [],
      };
};

/**
 * Writes a token's digest and the command's `human_actions` row in one transaction. The row names
 * the channel and when the token expires — never the token.
 */
export const insertTelegramLinkToken = async (
  database: Database,
  input: {
    readonly id: string;
    readonly userId: string;
    readonly channelId: Id;
    readonly tokenSha256: string;
    readonly createdAt: Date;
    readonly expiresAt: Date;
    readonly audit: HumanActionInput;
  },
): Promise<void> => {
  await database.transaction(async (tx) => {
    await tx.execute(sql`
      insert into notification_link_tokens
        (id, user_id, channel_id, token_sha256, created_at, expires_at)
      values (${input.id}, ${input.userId}, ${input.channelId}, ${input.tokenSha256},
              ${input.createdAt.toISOString()}, ${input.expiresAt.toISOString()})`);
    await insertHumanAction(tx, input.audit);
  });
};

/**
 * The claim: marks the channel's unexpired, unused token with this digest used and links the
 * person's chat, in one transaction. A linked address is replaced — the person connected again,
 * perhaps from another account — and an `unreachable` one becomes `linked`.
 */
export const consumeTelegramLinkToken = async (
  database: Database,
  channelId: Id,
  claim: TelegramLinkClaim,
): Promise<TelegramLinkOutcome> =>
  database.transaction(async (tx) => {
    const used = await tx.execute<{ user_id: string }>(sql`
      update notification_link_tokens
         set used_at = now()
       where channel_id = ${channelId}
         and token_sha256 = ${claim.tokenSha256}
         and used_at is null
         and expires_at > now()
      returning user_id`);
    const userId = used.rows[0]?.user_id;
    if (userId === undefined) {
      return 'no_token';
    }
    await tx.execute(sql`
      insert into notification_addresses (user_id, channel_id, address, status)
      values (${userId}, ${channelId}, ${claim.chatId}, 'linked')
      on conflict (user_id, channel_id) do update
         set address = excluded.address, status = 'linked', updated_at = now()`);
    return 'linked';
  });

/** The live `telegram` channels with an unexpired, unused token — the only ones the loop polls. */
export const telegramChannelsAwaitingLink = async (
  database: Pick<Database, 'execute'>,
): Promise<readonly Id[]> => {
  const result = await database.execute<{ channel_id: string }>(sql`
    select distinct t.channel_id
      from notification_link_tokens t
      join integrations i on i.id = t.channel_id
     where t.used_at is null and t.expires_at > now()
       and i.type = 'notification' and i.provider = 'telegram' and i.retired_at is null`);
  return result.rows.map((row) => row.channel_id as Id);
};

/** Whether one channel still awaits a link — asked before every long poll. */
export const telegramChannelAwaitsLink = async (
  database: Pick<Database, 'execute'>,
  channelId: Id,
): Promise<boolean> => {
  const result = await database.execute<{ awaiting: boolean }>(sql`
    select exists (
      select 1
        from notification_link_tokens t
        join integrations i on i.id = t.channel_id
       where t.channel_id = ${channelId}
         and t.used_at is null and t.expires_at > now()
         and i.type = 'notification' and i.provider = 'telegram' and i.retired_at is null
    ) as awaiting`);
  return result.rows[0]?.awaiting === true;
};

/** One of the caller's own addresses, on a live channel. */
export interface MyNotificationAddressRow {
  readonly channelId: Id;
  readonly provider: string;
  readonly status: 'linked' | 'unreachable';
  readonly updatedAt: Date;
}

/** The caller's addresses on live channels. Never the address itself: a chat id is not shown. */
export const listMyNotificationAddresses = async (
  database: Pick<Database, 'execute'>,
  userId: string,
): Promise<readonly MyNotificationAddressRow[]> => {
  const result = await database.execute<{
    channel_id: string;
    provider: string;
    status: 'linked' | 'unreachable';
    updated_at: string | Date;
  }>(sql`
    select a.channel_id, i.provider, a.status, a.updated_at
      from notification_addresses a
      join integrations i on i.id = a.channel_id
     where a.user_id = ${userId} and i.type = 'notification' and i.retired_at is null
     order by i.provider`);
  return result.rows.map((row) => ({
    channelId: row.channel_id as Id,
    provider: row.provider,
    status: row.status,
    updatedAt: new Date(row.updated_at),
  }));
};

/** Whether the caller holds an unexpired, unused token for this channel, and until when. */
export const pendingTelegramLinkOf = async (
  database: Pick<Database, 'execute'>,
  userId: string,
  channelId: Id,
): Promise<Date | null> => {
  const result = await database.execute<{ expires_at: string | Date | null }>(sql`
    select max(expires_at) as expires_at
      from notification_link_tokens
     where user_id = ${userId} and channel_id = ${channelId}
       and used_at is null and expires_at > now()`);
  const value = result.rows[0]?.expires_at ?? null;
  return value === null ? null : new Date(value);
};
