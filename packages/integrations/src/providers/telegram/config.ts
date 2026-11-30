/**
 * The `telegram` notification channel's configuration (TD-039 decisions 1–4 and 7, S-31.3).
 *
 * One channel per organisation (its `integrations.name` is `telegram`), configured by an
 * administrator under *Settings → Notification channels*, who pastes the bot token once
 * (BD-036 decision 3). The token is the only credential field; everything else is plain
 * configuration.
 */
import { httpUrlSchema } from '@platform/contracts';
import * as z from 'zod';

/**
 * A bot token as BotFather issues it: the bot's numeric id, a colon, and the secret part
 * ([Bot API, "Authorizing your bot"](https://core.telegram.org/bots/api#authorizing-your-bot): the
 * documented example is six digits, a colon and 34 characters of letters, digits and `-`, retrieved
 * 2026-11-30 — not quoted here, because a secret scanner rightly cannot tell an example from a token).
 *
 * **The token is spliced into the URL path raw** (`/bot<token>/<method>`), so its alphabet is held
 * to characters a URL carries unencoded — digits and one colon on the left, `[A-Za-z0-9_-]` on the
 * right. That is the security half of the schema rather than a nicety: a token with a `/`, `?` or
 * `%` in it would reshape the path, and a token that needed percent-encoding would travel in a
 * spelling no exact-match redactor holds (`request-path.test.ts` drives both refusals).
 */
export const TELEGRAM_BOT_TOKEN_PATTERN = /^[0-9]{1,20}:[A-Za-z0-9_-]{16,200}$/;

/**
 * A bot's username: *"Usernames are 5-32 characters long and not case sensitive"* and end in
 * `bot` ([Bot features, BotFather](https://core.telegram.org/bots/features#botfather), retrieved
 * 2026-11-30).
 * The *Connect Telegram* link is `https://t.me/<username>?start=<token>`, so the username is
 * configuration rather than something the request path asks the provider for; *Send test* (`getMe`)
 * compares it with the bot the token belongs to.
 */
export const TELEGRAM_BOT_USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{1,28}[Bb][Oo][Tt]$/;

export const telegramConfigSchema = z.strictObject({
  /**
   * The Bot API root, `https://api.telegram.org` unless an operator runs Telegram's own
   * [Bot API server](https://github.com/tdlib/telegram-bot-api) or a proxy. A default rather than a
   * constant so the egress census can tell "reads the config" from "returns a constant" (TD-039
   * decision 7: Telegram takes ordinary census cases); the host is judged against
   * `APP_INTEGRATION_HOSTS` at save and at every call, so the default `api.telegram.org` must be
   * declared by the operator like any other host (decision 3: there is no exemption).
   */
  base_url: httpUrlSchema
    .refine((value) => !value.endsWith('/'), { message: 'must not end with a slash' })
    .default('https://api.telegram.org'),
  /** The bot's `@username` without the `@` — what the deep link names. */
  bot_username: z
    .string()
    .regex(TELEGRAM_BOT_USERNAME_PATTERN, 'expected a bot username such as agentic_example_bot'),
  /** The credential — a secret field, sealed into `secrets`, never stored in `config`. */
  bot_token: z
    .string()
    .regex(
      TELEGRAM_BOT_TOKEN_PATTERN,
      'expected a bot token as BotFather issues it: digits, a colon, then letters, digits, _ or -',
    ),
  /** Per request; a long poll adds its own wait on top (`http.ts`). 0 disables the timer. */
  request_timeout_ms: z.int().nonnegative().max(600_000).default(30_000),
});

export type TelegramConfig = z.output<typeof telegramConfigSchema>;
export type TelegramConfigInput = z.input<typeof telegramConfigSchema>;

export const telegramSecretFields = ['bot_token'] as const;
