/**
 * *Connect Telegram*'s link loop, composed (TD-039 decision 4, S-31.3) — the `getUpdates` long poll
 * that reads a person's `/start <token>` and links their chat.
 *
 * **Held by the process that serves `/webhooks/*`**, beside the held inbound connections, and
 * decided the same way: `runtime.ts` composes this exactly when it hands `composeInboundConnections`
 * a webhook ingress (TD-028's WP-43 amendment) — `ROLE=api` and `ROLE=all`. Two such processes are
 * normal (two `api` replicas), so the **per-channel advisory lock** decides which one polls: a
 * session-level `pg_try_advisory_lock` on `hashtextextended('notification_link_poll/' || channel)`,
 * taken on a **dedicated** connection (`createDatabaseClient`) and held only while the channel
 * awaits a link — at most 30 minutes after somebody pressed *Connect Telegram*. Dedicated, so it
 * borrows nothing from the pool `APP_DB_POOL_MAX` sizes (`POOL_RESERVATIONS` counts no term for it):
 * one more server connection, only while a link is pending. If the session dies, the lock goes with
 * it and the lease reports itself lost, so the poller stops at once and the other process takes
 * over on its next tick.
 *
 * Nothing it reads is stored but the link: no `inbox` row (the `/start` carries a token), no log
 * line with an update in it, an audit row per poll with the offset and a count.
 */
import type {
  Logger,
  SecretRedactor,
  TelegramLinkChannel,
  TelegramLinkPollingHandle,
  TelegramPollLease,
  TelegramPollLock,
} from '@platform/application';
import {
  bindingSecretRedactor,
  composeSecretRedactors,
  startTelegramLinkPolling,
} from '@platform/application';
import type { Id } from '@platform/contracts';
import { db as dbAdapters, secrets as secretAdapters } from '@platform/infrastructure';
import { TELEGRAM_PROVIDER_ID, type TelegramChannelPort } from '@platform/integrations';
import type { IntegrationStack } from './pipeline.js';
import type { Database } from './queries/identity-queries.js';
import {
  consumeTelegramLinkToken,
  findLiveNotificationChannelById,
  telegramChannelAwaitsLink,
  telegramChannelsAwaitingLink,
} from './queries/notification-address-queries.js';
import { openChannelSecrets } from './queries/notification-channel-queries.js';

export interface ComposeTelegramLinkPollingOptions {
  readonly database: Database;
  /** The server's connection string — the lock's dedicated session. */
  readonly connectionString: string;
  /** `APP_SECRET_KEY`, already validated by `config.ts`. */
  readonly secretKey: string;
  readonly stack: IntegrationStack;
  readonly logger: Logger;
  /** **A labelled test seam**: the lock. Absent is production — {@link createTelegramPollLock}. */
  readonly lock?: TelegramPollLock;
  /** Test seams; production uses the module defaults (5 s idle, 25 s long poll). */
  readonly idleMs?: number;
  readonly pollSeconds?: number;
}

/** The session-level advisory lock, one dedicated connection per held channel. */
export const createTelegramPollLock = (
  connectionString: string,
  logger: Logger,
): TelegramPollLock => ({
  tryAcquire: async (channelId: Id): Promise<TelegramPollLease | null> => {
    let lost = false;
    const client = dbAdapters.createDatabaseClient(connectionString, (error) => {
      lost = true;
      logger.warn(
        { channel_id: channelId, error_name: error.name },
        'the Telegram poll lock’s connection failed; the lock is gone and another process may take it',
      );
    });
    await client.connect();
    try {
      const result = await client.query<{ locked: boolean }>(
        "select pg_try_advisory_lock(hashtextextended('notification_link_poll/' || $1, 0)) as locked",
        [channelId],
      );
      if (result.rows[0]?.locked !== true) {
        await client.end();
        return null;
      }
    } catch (error) {
      await client.end().catch(() => undefined);
      throw error;
    }
    client.on('end', () => {
      lost = true;
    });
    return {
      lost: () => lost,
      release: async () => {
        // Ending the session releases a session-level lock; the explicit unlock says so first.
        try {
          if (!lost) {
            await client.query(
              "select pg_advisory_unlock(hashtextextended('notification_link_poll/' || $1, 0))",
              [channelId],
            );
          }
        } finally {
          await client.end();
        }
      },
    };
  },
});

export const composeTelegramLinkPolling = (
  options: ComposeTelegramLinkPollingOptions,
): TelegramLinkPollingHandle => {
  const key = secretAdapters.deriveSecretKey(options.secretKey);
  const platformRedactor: SecretRedactor = options.stack.platformRedactor;

  /** The channel's adapter, built as *Send test* builds it, or `null` when it cannot be. */
  const channelFor = async (channelId: Id): Promise<TelegramLinkChannel | null> => {
    const row = await findLiveNotificationChannelById(options.database, channelId);
    if (row === undefined || row.provider !== TELEGRAM_PROVIDER_ID) {
      return null;
    }
    const registration = options.stack.registry
      .list('notification')
      .find((entry) => entry.id === TELEGRAM_PROVIDER_ID);
    if (registration === undefined) {
      return null;
    }
    const values = await openChannelSecrets(options.database, key, row);
    const parsed = registration.configSchema.safeParse({ ...row.config, ...values });
    if (!parsed.success) {
      return null;
    }
    const redactor = composeSecretRedactors(
      bindingSecretRedactor(
        Object.entries(values).map(([field, value]) => ({
          name: `${row.provider}:${channelId}:${field}`,
          value,
        })),
      ),
      platformRedactor,
    );
    return registration.create({
      integrationId: channelId,
      config: parsed.data,
      secrets: values,
      redactor,
    }) as TelegramChannelPort;
  };

  return startTelegramLinkPolling({
    store: {
      channelsAwaitingLink: async () => telegramChannelsAwaitingLink(options.database),
      awaitingLink: async (channelId) => telegramChannelAwaitsLink(options.database, channelId),
      consume: async (channelId, claim) =>
        consumeTelegramLinkToken(options.database, channelId, claim),
    },
    lock: options.lock ?? createTelegramPollLock(options.connectionString, options.logger),
    channelFor,
    executor: options.stack.executor,
    scheduler: {
      after: (ms, run) => {
        const handle = setTimeout(run, ms);
        handle.unref();
        return () => {
          clearTimeout(handle);
        };
      },
    },
    logger: options.logger,
    ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
    ...(options.pollSeconds === undefined ? {} : { pollSeconds: options.pollSeconds }),
  });
};
