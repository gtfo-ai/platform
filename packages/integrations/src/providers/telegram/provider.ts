/**
 * The `telegram` notification channel (BD-036, TD-039 decisions 4 and 6, S-31.3) — a
 * `NotificationChannelPort` over the Bot API, plus the one inbound read *Connect Telegram* needs.
 *
 * ## What it sends (decision 6)
 *
 * `sendMessage` with `chat_id`, `text` and `link_preview_options: {is_disabled: true}` — **and no
 * `parse_mode`**, so Telegram renders the text as text: an untrusted ticket title that spells
 * `*bold*` or `<a href>` stays those characters (BD-022). The subject is the message's first line
 * and the body follows a blank line; Telegram's bound is 4096 characters for the whole text
 * ([sendMessage](https://core.telegram.org/bots/api#sendmessage): *"Text of the message to be
 * sent, 1-4096 characters after entities parsing"*, retrieved 2026-11-30), so the body's bound,
 * {@link TELEGRAM_MAX_TEXT_CHARS}, is what is left after the longest subject — and a body past it is
 * **refused**, never cut where nobody sees (the port's rule). A recipient is a chat id, which is a
 * signed integer ([Chat](https://core.telegram.org/bots/api#chat)); anything else is refused
 * before a request.
 *
 * ## What a refusal means
 *
 * `403` is `forbidden` — the person blocked the bot or never started it, and the `notify_personal`
 * duty marks the address `unreachable` (S-31.5's `personal-duty.ts`). Which status
 * a blocked bot answers is `[unverified: the owner measures it on a real bot after deploy;
 * docs/TODO.md]`.
 *
 * ## The probe
 *
 * *Send test* is `getMe`: the token works, and it belongs to the bot the configuration names — a
 * token pasted from the wrong bot would otherwise send every *Connect Telegram* link to a bot that
 * never answers. A refused token (`401`, or `404` for a token Telegram cannot route) is `ok: false`
 * with a sentence, never a throw; an outage throws, so the executor's retry and the caller's
 * redaction apply.
 *
 * ## The inbound read (decision 4)
 *
 * `getUpdates` is the long poll *Connect Telegram*'s link loop runs (`notify/telegram-link.ts` in
 * the application ring), in the one process that holds it. It is **not** an `InboundNormaliser`:
 * nothing it reads becomes an `inbox` row, because the only update it uses is a `/start <token>`
 * whose token must never be stored. It answers the updates as parsed values; the caller decides.
 */
import {
  type HealthProbe,
  IntegrationError,
  type IntegrationRef,
  NOTIFICATION_SUBJECT_MAX_CHARS,
  type NotificationCapabilities,
  type NotificationChannelPort,
  type NotificationMessage,
  type NotificationReceipt,
  notificationMessageSchema,
  type SecretRedactor,
} from '@platform/application';
import type { Id } from '@platform/contracts';
import * as z from 'zod';
import type { TelegramConfig } from './config.js';
import {
  createTelegramHttp,
  TELEGRAM_PROVIDER_ID,
  TELEGRAM_UPDATES_LIMIT,
  type TelegramFetch,
} from './http.js';

/** Telegram's own bound on a message's text. */
export const TELEGRAM_MESSAGE_MAX_CHARS = 4096;

/**
 * The longest body this channel accepts: the message bound less the longest subject and the blank
 * line between them — so every message the port's schema accepts either fits or is refused.
 */
export const TELEGRAM_MAX_TEXT_CHARS =
  TELEGRAM_MESSAGE_MAX_CHARS - NOTIFICATION_SUBJECT_MAX_CHARS - 2;

/** The longest wait one `getUpdates` asks Telegram to hold the request open for, in seconds. */
export const TELEGRAM_MAX_POLL_SECONDS = 50;

/** A chat id: a signed integer, at most 52 significant bits (Bot API, `Chat.id`). */
const CHAT_ID = /^-?[0-9]{1,20}$/;

/**
 * One update, as far as this channel reads it — **not strict**: an update is an opaque provider
 * payload with dozens of optional members, and an unknown one is ignored, never an error (the
 * boundary-schema rule's stated exception). Only `update_id` is required; a message that is not a
 * private chat's text is still an update whose id moves the offset.
 */
const telegramUpdateSchema = z.object({
  update_id: z.int().nonnegative(),
  message: z
    .object({
      chat: z.object({ id: z.number().int(), type: z.string() }),
      text: z.string().optional(),
    })
    .optional(),
});

export type TelegramUpdate = z.infer<typeof telegramUpdateSchema>;

const getMeSchema = z.object({ id: z.number().int(), username: z.string().optional() });
const sentSchema = z.object({ message_id: z.number().int() });

export interface TelegramGetUpdatesInput {
  /** The first update id wanted; every update below it is confirmed and dropped by Telegram. */
  readonly offset: number | null;
  /** How long Telegram may hold the request open waiting for an update (0–50). */
  readonly timeoutSeconds: number;
  /** Ends the long poll at once (a poller's `stop()`). */
  readonly signal?: AbortSignal;
}

export interface TelegramChannelPort extends NotificationChannelPort {
  /** The bot the configuration names — the deep link's `https://t.me/<botUsername>`. */
  readonly botUsername: string;
  /** One long poll. Updates in Telegram's order; an update this channel cannot read is skipped. */
  readonly getUpdates: (input: TelegramGetUpdatesInput) => Promise<readonly TelegramUpdate[]>;
}

export interface TelegramProviderOptions {
  readonly integrationId: Id;
  readonly config: TelegramConfig;
  readonly redactor: SecretRedactor;
  readonly fetchImpl?: TelegramFetch;
  readonly now?: () => string;
}

const refusal = (detail: string): never => {
  throw new IntegrationError('invalid_request', TELEGRAM_PROVIDER_ID, detail, {
    action: 'sendMessage',
  });
};

export const createTelegramProvider = (options: TelegramProviderOptions): TelegramChannelPort => {
  const now = options.now ?? (() => new Date().toISOString());
  const http = createTelegramHttp({
    baseUrl: options.config.base_url,
    token: options.config.bot_token,
    fetchImpl: options.fetchImpl ?? (globalThis.fetch as unknown as TelegramFetch),
    timeoutMs: options.config.request_timeout_ms,
    redactor: options.redactor,
  });
  const ref: IntegrationRef = {
    integrationId: options.integrationId,
    provider: TELEGRAM_PROVIDER_ID,
    type: 'notification',
    // The executor's call-time egress check decides on this (WP-51); `egress-host.test.ts` holds it.
    host: new URL(options.config.base_url).hostname,
  };
  const configured = options.config.bot_username;

  return {
    ref,
    botUsername: configured,
    // A chat id carries no workspace: a Telegram recipient is never out of the channel's scope.
    recipientScopeRefusal: async () => null,
    capabilities: (): NotificationCapabilities => ({
      recipientKind: 'chat_id',
      maxTextChars: TELEGRAM_MAX_TEXT_CHARS,
    }),
    testConnection: async (): Promise<HealthProbe> => {
      let result: unknown;
      try {
        result = (await http.call({ method: 'getMe', body: {} })).result;
      } catch (error) {
        if (error instanceof IntegrationError && error.code === 'unauthorised') {
          return {
            ok: false,
            checked_at: now(),
            detail: 'Telegram refused the bot token; paste the token BotFather issued for this bot',
            token_expires_at: null,
          };
        }
        throw error;
      }
      const me = getMeSchema.safeParse(result);
      if (!me.success) {
        throw new IntegrationError(
          'invalid_response',
          TELEGRAM_PROVIDER_ID,
          'getMe answered no bot',
          { action: 'getMe' },
        );
      }
      const username = me.data.username ?? '';
      if (username.toLowerCase() !== configured.toLowerCase()) {
        return {
          ok: false,
          checked_at: now(),
          // Both names are bot usernames ([A-Za-z0-9_]); the answer's is redacted by the client.
          detail: `the token belongs to @${username.replace(/[^A-Za-z0-9_]/g, '').slice(0, 32)}, not @${configured}; paste @${configured}'s token or correct the bot username`,
          token_expires_at: null,
        };
      }
      return {
        ok: true,
        checked_at: now(),
        detail: `@${configured} accepted the token`,
        token_expires_at: null,
      };
    },
    send: async (message: NotificationMessage): Promise<NotificationReceipt> => {
      const parsed = notificationMessageSchema.safeParse(message);
      if (!parsed.success) {
        return refusal(
          `the message is refused at ${parsed.error.issues.map((issue) => issue.path.join('.') || '(root)').join(', ')}`,
        );
      }
      const { recipient, subject, text } = parsed.data;
      if (!CHAT_ID.test(recipient)) {
        return refusal('the recipient is not a Telegram chat id');
      }
      if (text.length > TELEGRAM_MAX_TEXT_CHARS) {
        return refusal(
          `the body is ${text.length} characters; this channel accepts at most ${TELEGRAM_MAX_TEXT_CHARS}`,
        );
      }
      const answer = await http.call({
        method: 'sendMessage',
        body: {
          chat_id: recipient,
          text: `${subject}\n\n${text}`,
          // Decision 6: no `parse_mode` key at all, and no preview of a URL in an untrusted title.
          link_preview_options: { is_disabled: true },
        },
      });
      const sent = sentSchema.safeParse(answer.result);
      return { message_id: sent.success ? String(sent.data.message_id) : null };
    },
    getUpdates: async (input) => {
      const timeout = Math.max(0, Math.min(TELEGRAM_MAX_POLL_SECONDS, input.timeoutSeconds));
      const answer = await http.call({
        method: 'getUpdates',
        body: {
          ...(input.offset === null ? {} : { offset: input.offset }),
          limit: TELEGRAM_UPDATES_LIMIT,
          timeout,
          allowed_updates: ['message'],
        },
        extraTimeoutMs: timeout * 1000,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      if (!Array.isArray(answer.result)) {
        throw new IntegrationError(
          'invalid_response',
          TELEGRAM_PROVIDER_ID,
          'getUpdates answered no list of updates',
          { action: 'getUpdates' },
        );
      }
      const updates: TelegramUpdate[] = [];
      for (const entry of answer.result as unknown[]) {
        const update = telegramUpdateSchema.safeParse(entry);
        if (update.success) {
          updates.push(update.data);
          continue;
        }
        // An update whose `message` is shaped otherwise still has an id that must move the offset.
        const id = (entry as { update_id?: unknown } | null)?.update_id;
        if (typeof id === 'number' && Number.isInteger(id) && id >= 0) {
          updates.push({ update_id: id });
        }
      }
      return updates;
    },
  };
};
