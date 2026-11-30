/**
 * The thin HTTP client under the `telegram` notification channel (TD-024: a small typed client on
 * `fetch`, covering only the three Bot API methods the channel needs — `getMe`, `sendMessage`,
 * `getUpdates`).
 *
 * ## The bot token is in the URL path, and that decides everything below (TD-039 decision 2)
 *
 * Telegram authenticates a request by its URL: `https://api.telegram.org/bot<token>/<method>`
 * ([Bot API, "Making requests"](https://core.telegram.org/bots/api#making-requests), retrieved
 * 2026-11-30). Every other client in `providers/` keeps its credential in a header and may name its
 * path in an error; here the path **is** the credential. So:
 *
 *  1. **No error this module builds names the URL or the path.** It names the Bot API method
 *     (`sendMessage answered 403`) and nothing else of the request — no URL, no body, no headers.
 *  2. **A `fetch` failure is re-thrown without its `cause`.** undici's `TypeError: fetch failed`
 *     and a URL parser's `Invalid URL` can quote the URL they were given, and WP-07's
 *     `redactErrorInPlace` only redacts what its redactor knows — a caller that composed no
 *     Telegram redactor (a log line, an `error-reporting.ts` capture) would print the token. The
 *     error is a new `IntegrationError` with the error's **name** in its message and no `cause`.
 *  3. **The provider's own words are redacted before anything reads them**, with a redactor that
 *     holds the token three ways — whole, percent-encoded, and its secret half alone — composed
 *     over the caller's. A Telegram `description` is bounded platform-quoted text and carries no
 *     credential that anyone has measured, but a proxy in front of the Bot API, or a hostile test
 *     double, can echo the URL; the canary (`http.test.ts`) plants exactly that.
 *  4. **An absent or malformed token is a refusal before `fetch`** (standing rule 18), and the
 *     schema holds the alphabet to characters a URL carries raw (`config.ts`), so the one spelling
 *     of the token on the wire is the spelling the redactor holds.
 *  5. **No redirect is followed** (`redirect: 'error'`, WP-59) and **no body is read past the
 *     ceiling** (`readBoundedBody`, WP-190): a `3xx` would carry the token's path to a host no
 *     allow-list decided.
 *  6. **This client does not retry.** The executor owns backoff and `Retry-After`; a `429` is an
 *     `IntegrationRateLimitedError` with Telegram's wait, read off the `Retry-After` header or, when
 *     there is none, the body's `parameters.retry_after` (seconds).
 *
 * Statuses: Telegram answers every failure as `{"ok": false, "error_code": n, "description": "…"}`
 * with the same HTTP status (Bot API: *"If 'ok' equals False, the error is explained in the
 * 'description'. An Integer 'error_code' field is also returned"*). The mapping is below; `403`
 * (`forbidden`) is the one a caller acts on — a person who blocked the bot (TD-039 decision 4,
 * `[unverified: measured on a real bot by the owner after deploy]`).
 */
import {
  bindingSecretRedactor,
  composeSecretRedactors,
  IntegrationError,
  type IntegrationErrorCode,
  IntegrationRateLimitedError,
  type SecretRedactor,
} from '@platform/application';
import type { JsonObject } from '@platform/contracts';
import { readBoundedBody } from '../bounded-body.js';
import { TELEGRAM_BOT_TOKEN_PATTERN } from './config.js';

export const TELEGRAM_PROVIDER_ID = 'telegram';

/**
 * The largest body this client reads: **4 MiB**, refused past it rather than cut. The largest
 * answer it asks for is a `getUpdates` page of at most {@link TELEGRAM_UPDATES_LIMIT} updates whose
 * message text is at most 4096 characters each — a hundred of them at four UTF-8 bytes a character
 * is 1.6 MiB, and the rest of each update (the sender, the chat, JSON escaping) stays well inside
 * the remainder. The expected traffic is a handful of `/start` messages.
 */
export const TELEGRAM_MAX_RESPONSE_BYTES = 1024 * 1024 * 4;

/** `getUpdates`' `limit` (Bot API: "Values between 1-100 are accepted. Defaults to 100"). */
export const TELEGRAM_UPDATES_LIMIT = 100;

/** The Bot API methods this client may call — a closed set, so a method is never caller text. */
export type TelegramMethod = 'getMe' | 'sendMessage' | 'getUpdates';

/**
 * The subset of `fetch` this client uses. `globalThis.fetch` satisfies it, and so does a replay
 * transport that never opens a socket.
 */
export type TelegramFetch = (url: string, init: TelegramRequestInit) => Promise<Response>;

export interface TelegramRequestInit {
  readonly method: 'POST';
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly signal?: AbortSignal;
  /** Always `'error'` (WP-59): a redirect would carry the token's path to an undeclared host. */
  readonly redirect: 'error';
}

export interface TelegramHttpOptions {
  readonly baseUrl: string;
  /** The bot token. Never logged, never put in an error (BD-002, TD-039 decision 2). */
  readonly token: string | null;
  readonly fetchImpl: TelegramFetch;
  /** 0 disables the per-request timer (a long poll adds its own wait on top). */
  readonly timeoutMs: number;
  /** The caller's redactor (TD-012, required — standing rule 31); the token is composed over it. */
  readonly redactor: SecretRedactor;
}

export interface TelegramCall {
  readonly method: TelegramMethod;
  readonly body: JsonObject;
  /** Extra milliseconds this call may take beyond `timeoutMs` — a long poll's own wait. */
  readonly extraTimeoutMs?: number;
  /** Aborts the request: a poller's `stop()` ends its long poll at once. */
  readonly signal?: AbortSignal;
}

/** The `ok: true` envelope's `result`, already redacted. */
export interface TelegramAnswer {
  readonly status: number;
  /** The whole redacted document — `{ ok, result }` from Telegram. */
  readonly body: unknown;
  readonly result: unknown;
}

export interface TelegramHttp {
  call(call: TelegramCall): Promise<TelegramAnswer>;
  /** The redactor this client redacts with: the caller's, composed under the token's three forms. */
  readonly redactor: SecretRedactor;
}

const STATUS_CODES: Readonly<Record<number, IntegrationErrorCode>> = {
  400: 'invalid_request',
  401: 'unauthorised',
  403: 'forbidden',
  // Telegram answers a token it cannot route (`/bot<garbage>/…`) with 404 "Not Found".
  404: 'unauthorised',
  409: 'conflict',
  413: 'invalid_request',
};

const codeForStatus = (status: number): IntegrationErrorCode => {
  const mapped = STATUS_CODES[status];
  if (mapped !== undefined) {
    return mapped;
  }
  return status >= 500 ? 'unavailable' : 'invalid_request';
};

/** Bounds a provider's description: one line, at most 200 characters, never markup. */
const DESCRIPTION_MAX_CHARS = 200;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the controls are what is removed.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]+/g;

/** `true` when the configured token is something this client can put in a path. */
export const isUsableBotToken = (token: string | null | undefined): token is string =>
  typeof token === 'string' && TELEGRAM_BOT_TOKEN_PATTERN.test(token);

/**
 * The token's three spellings, for an exact-match redactor: whole, percent-encoded (`:` is `%3A`
 * in a URL a proxy re-encoded), and the secret half after the colon — the part that is the
 * credential, which a fragment cut at the colon would otherwise carry out.
 */
export const telegramTokenRedactor = (token: string | null): SecretRedactor => {
  if (token === null || token.length === 0) {
    return bindingSecretRedactor([]);
  }
  const colon = token.indexOf(':');
  const secretHalf = colon >= 0 ? token.slice(colon + 1) : null;
  const encoded = encodeURIComponent(token);
  return bindingSecretRedactor([
    { name: 'telegram:bot_token', value: token },
    encoded === token ? null : { name: 'telegram:bot_token:encoded', value: encoded },
    secretHalf === null ? null : { name: 'telegram:bot_token:secret', value: secretHalf },
  ]);
};

/** Telegram's wait, in milliseconds: the header first, then the body's `parameters.retry_after`. */
export const telegramRetryAfterMs = (headers: Headers, body: unknown): number | null => {
  const header = headers.get('retry-after');
  if (header !== null && header.trim() !== '') {
    const seconds = Number(header.trim());
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
  }
  const parameters = (body as { parameters?: { retry_after?: unknown } } | null)?.parameters;
  const seconds = parameters?.retry_after;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? Math.round(seconds * 1000)
    : null;
};

export const createTelegramHttp = (options: TelegramHttpOptions): TelegramHttp => {
  const redactor = composeSecretRedactors(telegramTokenRedactor(options.token), options.redactor);
  const host = new URL(options.baseUrl).host;

  /** A provider's description as one bounded, redacted line — or `''` when it sent none. */
  const describe = (body: unknown): string => {
    const description = (body as { description?: unknown } | null)?.description;
    if (typeof description !== 'string' || description.trim() === '') {
      return '';
    }
    const line = redactor.redactText(description).value.replace(CONTROLS, ' ').trim();
    return line.length > DESCRIPTION_MAX_CHARS ? `${line.slice(0, DESCRIPTION_MAX_CHARS)}…` : line;
  };

  const call = async (spec: TelegramCall): Promise<TelegramAnswer> => {
    const token = options.token;
    if (!isUsableBotToken(token)) {
      // Rule 18: before `fetchImpl`, so nothing is sent with a token that is not one.
      throw new IntegrationError(
        'unauthorised',
        TELEGRAM_PROVIDER_ID,
        'no usable bot token is configured for this channel; paste the token BotFather issued',
        { action: spec.method },
      );
    }
    const timeoutMs = options.timeoutMs > 0 ? options.timeoutMs + (spec.extraTimeoutMs ?? 0) : 0;
    const signals = [
      ...(timeoutMs > 0 ? [AbortSignal.timeout(timeoutMs)] : []),
      ...(spec.signal === undefined ? [] : [spec.signal]),
    ];
    const init: TelegramRequestInit = {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(spec.body),
      redirect: 'error',
      ...(signals.length === 0
        ? {}
        : { signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals) }),
    };

    let response: Response;
    try {
      response = await options.fetchImpl(`${options.baseUrl}/bot${token}/${spec.method}`, init);
    } catch (error) {
      // Property 2: no `cause`, and only the error's *name* — never its message, which may quote
      // the URL (and so the token) it was given.
      const name = error instanceof Error ? error.name : 'Error';
      throw new IntegrationError(
        'unavailable',
        TELEGRAM_PROVIDER_ID,
        `${spec.method} could not be reached (${name}), or answered with a redirect this client refuses to follow`,
        { action: spec.method },
      );
    }

    const text = await readBoundedBody(response, {
      provider: TELEGRAM_PROVIDER_ID,
      ceilingBytes: TELEGRAM_MAX_RESPONSE_BYTES,
      host,
      what: spec.method,
      action: spec.method,
      overflow: response.status >= 200 && response.status < 300 ? 'refuse' : 'drop',
    });
    let parsed: unknown = null;
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = null;
        if (response.status >= 200 && response.status < 300) {
          throw new IntegrationError(
            'invalid_response',
            TELEGRAM_PROVIDER_ID,
            `${spec.method} did not answer JSON`,
            { action: spec.method },
          );
        }
      }
    }
    // Property 3: one redaction pass over the whole document, before anything reads it.
    const redacted = (
      redactor.redactJson({ body: parsed } as unknown as JsonObject).value as {
        body: unknown;
      }
    ).body;

    if (response.status === 429) {
      throw new IntegrationRateLimitedError(
        TELEGRAM_PROVIDER_ID,
        `${spec.method} was rate limited`,
        { action: spec.method, retryAfterMs: telegramRetryAfterMs(response.headers, redacted) },
      );
    }
    if (response.status < 200 || response.status >= 300) {
      const description = describe(redacted);
      throw new IntegrationError(
        codeForStatus(response.status),
        TELEGRAM_PROVIDER_ID,
        `${spec.method} answered ${response.status}${description === '' ? '' : `: ${description}`}`,
        { action: spec.method },
      );
    }
    const envelope = redacted as { ok?: unknown; result?: unknown } | null;
    if (envelope === null || typeof envelope !== 'object') {
      throw new IntegrationError(
        'invalid_response',
        TELEGRAM_PROVIDER_ID,
        `${spec.method} answered no Bot API envelope`,
        { action: spec.method },
      );
    }
    if (envelope.ok === false) {
      // A `200` with `ok: false` is not documented; treated as the refusal it says it is.
      const description = describe(redacted);
      throw new IntegrationError(
        'invalid_request',
        TELEGRAM_PROVIDER_ID,
        `${spec.method} answered ok: false${description === '' ? '' : `: ${description}`}`,
        { action: spec.method },
      );
    }
    return { status: response.status, body: redacted, result: envelope.result };
  };

  return { call, redactor };
};
