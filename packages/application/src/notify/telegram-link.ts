/**
 * *Connect Telegram* — linking a person's private chat with the organisation's bot (BD-036,
 * TD-039 decision 4, S-31.3).
 *
 * A Telegram chat id arrives only inside an update, so a person cannot type theirs. The platform
 * therefore issues a **one-time token**, the person opens `https://t.me/<bot>?start=<token>` from
 * their own browser, Telegram sends the bot `/start <token>` from the person's private chat, and the
 * single poller reads it and writes `notification_addresses (user, channel, chat_id)`.
 *
 * ## The token
 *
 * 32 bytes from a CSPRNG, base64url without padding — **43 characters of `[A-Za-z0-9_-]`**, inside
 * Telegram's deep-link alphabet and its 64-character bound
 * ([deep linking](https://core.telegram.org/bots/features#deep-linking), retrieved 2026-11-30). Only
 * its SHA-256 (hex) is stored (`notification_link_tokens.token_sha256`); a 256-bit random secret
 * needs no slow hash (TD-022's argument for the worker credential, which `identity/link-codes.ts`
 * repeats). It is valid {@link TELEGRAM_LINK_TOKEN_TTL_MS} and **single use**, and it is bound to the
 * person who asked. The token is answered once, in the `POST`'s body, and is never logged, stored or
 * written to `human_actions`; neither is the `/start` text.
 *
 * There is **no confirm step**, unlike the tracker-account link (`routes/me-identities.ts`): a code
 * written in a shared tracker can be read by a second author, while this token reaches the bot only
 * from the person's own browser, works once, and a used token links nothing (TD-039 decision 4).
 *
 * ## What a `/start` links, and what it does not
 *
 * {@link linkStartOf} reads one update and answers a claim only for a **private** chat's message
 * whose text is exactly `/start <token>` with a token of the issued shape. A group or channel's
 * `/start`, a message with no text, a different command, a token of another shape — all link
 * nothing, and none of them is an error: the offset still moves past them. Whether the token is
 * unexpired, unused and whose it is, the store decides in one transaction
 * ({@link TelegramLinkStore.consume}), so an expired, used or unknown token links nothing either.
 *
 * ## The poller (decision 4)
 *
 * {@link startTelegramLinkPolling} runs in the **held-connection process** — the one that serves
 * `/webhooks/*` (TD-028's WP-43 amendment) — and polls a channel only **while an unexpired, unused
 * token exists for it**, under a **per-channel advisory lock**, so two such processes have exactly
 * one poller per channel (`getUpdates` refuses a second concurrent caller anyway). Each long poll
 * is a call through `IntegrationActionExecutor` (the channel's credential, its audit row, its egress
 * check), whose audit payload carries the offset and whose result carries counts — never an update,
 * because an update holds somebody's token. The `offset` is kept in this poller's memory (migration
 * 0125: after a restart Telegram answers the unconfirmed updates again, and reading them twice links
 * nothing twice) and moves past **every** update, used or not — except one whose link write
 * **threw**, which is read again on the next poll rather than skipped.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Id } from '@platform/contracts';
import type { IntegrationActionExecutor } from '../integrations/action-executor.js';
import { IntegrationError, type IntegrationRef } from '../ports/integrations/common.js';
import type { Logger } from '../ports/logger.js';
import { silentLogger } from '../ports/logger.js';

/** How long a *Connect Telegram* token is valid. */
export const TELEGRAM_LINK_TOKEN_TTL_MS = 30 * 60_000;
/** The token's byte count: 32 random bytes, 43 characters of base64url. */
export const TELEGRAM_LINK_TOKEN_BYTES = 32;
/** A token exactly as issued: 43 characters of base64url, nothing around it. */
export const TELEGRAM_LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** The `/start` message the deep link makes Telegram send — exactly, with one space. */
const START_MESSAGE = /^\/start ([A-Za-z0-9_-]{43})$/;

/**
 * The audit action of one long poll: the Bot API method's name, snake_cased, because the executor
 * accepts only snake_case action names (TD-039 decision 2 names the method).
 */
export const TELEGRAM_POLL_ACTION = 'get_updates';

/** The SHA-256 (hex) of a token — the only form the platform stores or looks up. */
export const telegramLinkTokenDigest = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

export interface IssuedTelegramLinkToken {
  /** Answered once, in the `POST`'s body; never stored, logged or audited. */
  readonly token: string;
  readonly tokenSha256: string;
  readonly expiresAt: Date;
}

/** Draws a new token. `random` is a test seam; production is `randomBytes`. */
export const issueTelegramLinkToken = (
  now: Date,
  random: (bytes: number) => Buffer = randomBytes,
): IssuedTelegramLinkToken => {
  const token = random(TELEGRAM_LINK_TOKEN_BYTES).toString('base64url');
  if (!TELEGRAM_LINK_TOKEN_PATTERN.test(token)) {
    // 32 bytes are always 43 characters of base64url; a seam that answered otherwise is a defect.
    throw new TypeError('a Telegram link token must be 43 characters of base64url');
  }
  return {
    token,
    tokenSha256: telegramLinkTokenDigest(token),
    expiresAt: new Date(now.getTime() + TELEGRAM_LINK_TOKEN_TTL_MS),
  };
};

/** The deep link a person opens: `https://t.me/<bot>?start=<token>`. */
export const telegramDeepLink = (botUsername: string, token: string): string =>
  `https://t.me/${encodeURIComponent(botUsername)}?start=${token}`;

/** One update as the link loop reads it — the shape `TelegramChannelPort.getUpdates` answers. */
export interface TelegramLinkUpdate {
  readonly update_id: number;
  readonly message?: {
    readonly chat: { readonly id: number; readonly type: string };
    readonly text?: string;
  };
}

/** What one update claims: a private chat and a token's digest. Never the token itself. */
export interface TelegramLinkClaim {
  readonly chatId: string;
  readonly tokenSha256: string;
}

/**
 * The one reader of an update's text. A claim only for a private chat's exact `/start <token>`;
 * `null` for everything else, which the poller skips past.
 */
export const linkStartOf = (update: TelegramLinkUpdate): TelegramLinkClaim | null => {
  const message = update.message;
  if (message === undefined || message.chat.type !== 'private') {
    return null;
  }
  const match = START_MESSAGE.exec(message.text ?? '');
  if (match === null || !Number.isSafeInteger(message.chat.id)) {
    return null;
  }
  return {
    chatId: String(message.chat.id),
    tokenSha256: telegramLinkTokenDigest(match[1] as string),
  };
};

/** What a claim came to: the person linked, or nothing (no such token, expired, used, another channel's). */
export type TelegramLinkOutcome = 'linked' | 'no_token';

/** The database half of the loop (`apps/server`'s Postgres implementation). */
export interface TelegramLinkStore {
  /** The live `telegram` channels with an unexpired, unused token — the only ones polled. */
  channelsAwaitingLink(): Promise<readonly Id[]>;
  /** Whether that is still true of one channel — asked before every long poll. */
  awaitingLink(channelId: Id): Promise<boolean>;
  /**
   * In one transaction: marks the unexpired, unused token of this channel with this digest used and
   * writes the person's address (`linked`, replacing an `unreachable` one). `no_token` otherwise.
   */
  consume(channelId: Id, claim: TelegramLinkClaim): Promise<TelegramLinkOutcome>;
}

/** The per-channel advisory lock: at most one poller per channel across every process. */
export interface TelegramPollLock {
  /** `null` when another process holds it. */
  tryAcquire(channelId: Id): Promise<TelegramPollLease | null>;
}

export interface TelegramPollLease {
  /** `true` once the session holding the lock is gone — the poller stops at once. */
  lost(): boolean;
  release(): Promise<void>;
}

/** The channel's adapter, as far as the loop uses it. */
export interface TelegramLinkChannel {
  readonly ref: IntegrationRef;
  readonly getUpdates: (input: {
    readonly offset: number | null;
    readonly timeoutSeconds: number;
    readonly signal?: AbortSignal;
  }) => Promise<readonly TelegramLinkUpdate[]>;
}

/** Cancellable timers, so `stop()` does not wait out an idle interval. */
export interface TelegramPollScheduler {
  after(ms: number, run: () => void): () => void;
}

export interface TelegramLinkPollingOptions {
  readonly store: TelegramLinkStore;
  readonly lock: TelegramPollLock;
  /** The channel's adapter, built from its stored configuration — `null` when it cannot be. */
  readonly channelFor: (channelId: Id) => Promise<TelegramLinkChannel | null>;
  readonly executor: IntegrationActionExecutor;
  readonly scheduler: TelegramPollScheduler;
  readonly logger?: Logger;
  /** How often the store is asked whether any channel awaits a link. @default 5000 */
  readonly idleMs?: number;
  /** How long one `getUpdates` waits for an update. @default 25 */
  readonly pollSeconds?: number;
  /** The pause after a failed poll before the next. @default 10000 */
  readonly failureBackoffMs?: number;
}

export interface TelegramLinkPollingHandle {
  /** Asks the store once and starts a poller for every channel that awaits a link. */
  tick(): Promise<void>;
  /** The channels this process is polling now. */
  polling(): readonly Id[];
  /** The next offset this poller asks a channel for — `null` before its first update. */
  offsetOf(channelId: Id): number | null;
  /** Stops the interval, aborts every long poll in flight, and releases every lock. */
  stop(): Promise<void>;
}

/** A logged error says its code, never the error object (which could carry provider text). */
const errorFields = (error: unknown): Record<string, string> =>
  error instanceof IntegrationError
    ? { error_code: error.code }
    : { error_name: error instanceof Error ? error.name : 'unknown' };

export const startTelegramLinkPolling = (
  options: TelegramLinkPollingOptions,
): TelegramLinkPollingHandle => {
  const logger = options.logger ?? silentLogger;
  const idleMs = options.idleMs ?? 5_000;
  const pollSeconds = options.pollSeconds ?? 25;
  const failureBackoffMs = options.failureBackoffMs ?? 10_000;
  /** Per poller instance, never module-level: two pollers in one process keep two offsets. */
  const offsets = new Map<Id, number>();
  const running = new Map<Id, Promise<void>>();
  const aborts = new Set<AbortController>();
  let stopping = false;
  let cancelTick: (() => void) | null = null;
  let ticking: Promise<void> | null = null;
  /** The pending pauses, each woken by `stop()` rather than waited out. */
  const waits = new Set<() => void>();

  const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (stopping) {
        resolve();
        return;
      }
      const cancel = options.scheduler.after(ms, () => {
        waits.delete(wake);
        resolve();
      });
      const wake = (): void => {
        cancel();
        resolve();
      };
      waits.add(wake);
    });

  /** One long poll and the links it carries. `false` when the poll failed. */
  const pollOnce = async (channelId: Id, channel: TelegramLinkChannel): Promise<boolean> => {
    const abort = new AbortController();
    aborts.add(abort);
    let updates: readonly TelegramLinkUpdate[];
    const offset = offsets.get(channelId) ?? null;
    try {
      const outcome = await options.executor.execute({
        integration: channel.ref,
        action: TELEGRAM_POLL_ACTION,
        // The offset only: an update carries somebody's token, so nothing of one is recorded.
        payload: { offset },
        mutating: false,
        perform: () =>
          channel.getUpdates({ offset, timeoutSeconds: pollSeconds, signal: abort.signal }),
        describeResult: (result) => ({ updates: result.length }),
      });
      updates = outcome.result;
    } catch (error) {
      if (stopping) {
        return true;
      }
      logger.warn(
        { channel_id: channelId, ...errorFields(error) },
        error instanceof IntegrationError && error.code === 'conflict'
          ? 'Telegram refused getUpdates (409): the bot has a webhook set, or another program polls it — remove the webhook (deleteWebhook) and use a bot dedicated to the platform; nobody can connect Telegram until then'
          : 'Telegram getUpdates failed; Connect Telegram links nobody until a poll succeeds',
      );
      return false;
    } finally {
      aborts.delete(abort);
    }
    let linked = 0;
    for (const update of updates) {
      const claim = linkStartOf(update);
      if (claim !== null) {
        try {
          if ((await options.store.consume(channelId, claim)) === 'linked') {
            linked += 1;
          }
        } catch (error) {
          // Not advanced: this update is read again on the next poll rather than skipped.
          logger.warn(
            { channel_id: channelId, ...errorFields(error) },
            'a Telegram link could not be recorded; the update is read again on the next poll',
          );
          return false;
        }
      }
      offsets.set(channelId, Math.max(offsets.get(channelId) ?? 0, update.update_id + 1));
    }
    if (linked > 0) {
      logger.info({ channel_id: channelId, linked }, 'Telegram chats linked');
    }
    return true;
  };

  /** Polls one channel for as long as it awaits a link and this process holds its lock. */
  const pollChannel = async (channelId: Id): Promise<void> => {
    const lease = await options.lock.tryAcquire(channelId);
    if (lease === null) {
      return;
    }
    try {
      const channel = await options.channelFor(channelId);
      if (channel === null) {
        logger.warn(
          { channel_id: channelId },
          'a Telegram channel awaits a link but cannot be built from its configuration; Send test on Settings → Notification channels names what is wrong',
        );
        return;
      }
      while (!stopping && !lease.lost() && (await options.store.awaitingLink(channelId))) {
        const ok = await pollOnce(channelId, channel);
        if (!ok && !stopping) {
          await pause(failureBackoffMs);
        }
      }
    } finally {
      await lease.release().catch((error: unknown) => {
        logger.warn(
          { channel_id: channelId, ...errorFields(error) },
          'the Telegram poll lock could not be released; it ends with its session',
        );
      });
    }
  };

  const tick = async (): Promise<void> => {
    if (stopping) {
      return;
    }
    const channels = await options.store.channelsAwaitingLink();
    for (const channelId of channels) {
      if (running.has(channelId) || stopping) {
        continue;
      }
      const run = pollChannel(channelId)
        .catch((error: unknown) => {
          logger.warn(
            { channel_id: channelId, ...errorFields(error) },
            'the Telegram link poller stopped',
          );
        })
        .finally(() => {
          running.delete(channelId);
        });
      running.set(channelId, run);
    }
  };

  const schedule = (): void => {
    if (stopping) {
      return;
    }
    cancelTick = options.scheduler.after(idleMs, () => {
      cancelTick = null;
      ticking = tick()
        .catch((error: unknown) => {
          logger.warn(
            { ...errorFields(error) },
            'the Telegram link poller could not read the channels awaiting a link',
          );
        })
        .finally(() => {
          ticking = null;
          schedule();
        });
    });
  };
  schedule();

  return {
    tick,
    polling: () => [...running.keys()],
    offsetOf: (channelId) => offsets.get(channelId) ?? null,
    stop: async () => {
      stopping = true;
      cancelTick?.();
      cancelTick = null;
      for (const abort of aborts) {
        abort.abort();
      }
      for (const wake of waits) {
        wake();
      }
      waits.clear();
      await ticking;
      await Promise.all(running.values());
    },
  };
};
