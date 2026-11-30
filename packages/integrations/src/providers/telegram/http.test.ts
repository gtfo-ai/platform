/**
 * The Telegram client's token-in-path canary — the unit half (TD-039 decision 2, S-31.3 acceptance
 * item 2). The contract half drives the same three failures through the executor
 * (`test/contract/integrations/telegram.contract.test.ts`).
 *
 * Every case is built with `noSecretsRedactor()` as the caller's redactor, so a token that is
 * absent from the error was kept out by **this client**, and every hostile double echoes the full
 * request URL — whole, percent-encoded, in the message and in the `cause` — the way undici, a URL
 * parser or a proxy can. The double also records the URL it was handed, so the absence is measured
 * against a token that really was in the path (checklist item 3).
 */
import {
  IntegrationError,
  IntegrationRateLimitedError,
  noSecretsRedactor,
} from '@platform/application';
import { describe, expect, it } from 'vitest';
import {
  createTelegramHttp,
  isUsableBotToken,
  type TelegramFetch,
  telegramRetryAfterMs,
} from './http.js';

const TOKEN = '123456:FAKE-telegram-bot-token-DO-NOT-USE';
const SECRET_HALF = 'FAKE-telegram-bot-token-DO-NOT-USE';
const BASE = 'https://telegram.example.test';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const clientOver = (fetchImpl: TelegramFetch) =>
  createTelegramHttp({
    baseUrl: BASE,
    token: TOKEN,
    fetchImpl,
    timeoutMs: 0,
    redactor: noSecretsRedactor(),
  });

/** Everything an error carries, cause chain included, as one string. */
const everything = (error: unknown): string => {
  const parts: string[] = [];
  for (let at: unknown = error; at !== undefined && at !== null; ) {
    parts.push(String((at as Error).message), String((at as Error).stack), JSON.stringify(at));
    at = (at as { cause?: unknown }).cause;
  }
  return parts.join('\n');
};

const SPELLINGS = [TOKEN, encodeURIComponent(TOKEN), SECRET_HALF, SECRET_HALF.slice(0, 24)];

const HOSTILE: readonly (readonly [string, (url: string) => Promise<Response>])[] = [
  [
    'a failing fetch whose message and cause quote the URL',
    async (url) => {
      throw new TypeError(`fetch failed: ${url}`, {
        cause: new Error(`getaddrinfo ENOTFOUND ${encodeURIComponent(url)}`),
      });
    },
  ],
  [
    'a 4xx whose description echoes the URL',
    async (url) => json({ ok: false, error_code: 400, description: `Bad Request: ${url}` }, 400),
  ],
  [
    'a 5xx whose description echoes the percent-encoded URL',
    async (url) =>
      json(
        {
          ok: false,
          error_code: 502,
          description: `upstream ${url.replace(TOKEN, encodeURIComponent(TOKEN))}`,
        },
        502,
      ),
  ],
  [
    'a 4xx whose description quotes only the secret half',
    async () =>
      json({ ok: false, error_code: 401, description: `Unauthorized ${SECRET_HALF}` }, 401),
  ],
];

describe('the Telegram client keeps its token out of every error (TD-039 decision 2)', () => {
  it.each(HOSTILE)('%s', async (_what, hostile) => {
    const seen: string[] = [];
    const http = clientOver((url) => {
      seen.push(url);
      return hostile(url);
    });
    const outcome = await http
      .call({ method: 'sendMessage', body: { chat_id: '1', text: 'x' } })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(seen, 'the double was handed the token in the path').toEqual([
      `${BASE}/bot${TOKEN}/sendMessage`,
    ]);
    expect(outcome).toBeInstanceOf(IntegrationError);
    expect((outcome as IntegrationError).action).toBe('sendMessage');
    expect(
      (outcome as Error).cause,
      'a transport error is re-thrown without its cause',
    ).toBeUndefined();
    const carried = everything(outcome);
    for (const spelling of SPELLINGS) {
      expect(carried, `leaked ${spelling.slice(0, 10)}…`).not.toContain(spelling);
    }
    expect(carried, 'and the method is what the error names').toContain('sendMessage');
  });

  it('never names the path or the base URL in an error', async () => {
    const outcome = await clientOver(async () => json({ ok: false }, 403))
      .call({
        method: 'getMe',
        body: {},
      })
      .then(
        () => null,
        (error: unknown) => error as IntegrationError,
      );
    expect(outcome?.code).toBe('forbidden');
    expect(outcome?.message).toBe('telegram: getMe answered 403');
    expect(outcome?.message).not.toContain('/bot');
  });

  it('refuses a token it cannot put in a path before fetch is called (rule 18)', async () => {
    let called = 0;
    for (const token of [null, '', 'no-colon-FAKE-token-DO-NOT-USE', '1:FAKE/../x-token-0000000']) {
      const http = createTelegramHttp({
        baseUrl: BASE,
        token,
        fetchImpl: async () => {
          called += 1;
          return json({ ok: true, result: true });
        },
        timeoutMs: 0,
        redactor: noSecretsRedactor(),
      });
      const error = await http.call({ method: 'getMe', body: {} }).then(
        () => null,
        (thrown: unknown) => thrown as IntegrationError,
      );
      expect(error?.code, String(token)).toBe('unauthorised');
    }
    expect(called).toBe(0);
    expect(isUsableBotToken(TOKEN)).toBe(true);
  });

  it('redacts the token out of a successful answer before anything reads it', async () => {
    const answer = await clientOver(async () =>
      json({ ok: true, result: { text: `echo ${TOKEN} and ${SECRET_HALF}` } }),
    ).call({ method: 'getMe', body: {} });
    const text = JSON.stringify(answer);
    expect(text).not.toContain(SECRET_HALF);
    expect(text).toContain('[REDACTED:integration:telegram:bot_token');
  });

  it('bounds a provider description to one line', async () => {
    const error = await clientOver(async () =>
      json(
        { ok: false, error_code: 400, description: `line one\nline two ${'y'.repeat(400)}` },
        400,
      ),
    )
      .call({ method: 'sendMessage', body: {} })
      .then(
        () => null,
        (thrown: unknown) => thrown as IntegrationError,
      );
    expect(error?.message).not.toContain('\n');
    expect(error?.message.length).toBeLessThan(260);
  });
});

describe('Telegram’s flood wait', () => {
  it('reads Retry-After first, then parameters.retry_after, and nothing else', () => {
    expect(
      telegramRetryAfterMs(new Headers({ 'retry-after': '3' }), { parameters: { retry_after: 9 } }),
    ).toBe(3_000);
    expect(telegramRetryAfterMs(new Headers(), { parameters: { retry_after: 9 } })).toBe(9_000);
    expect(telegramRetryAfterMs(new Headers(), { parameters: {} })).toBeNull();
    expect(telegramRetryAfterMs(new Headers(), null)).toBeNull();
  });

  it('raises a 429 as a rate limit carrying the wait', async () => {
    const error = await clientOver(async () =>
      json({ ok: false, error_code: 429, parameters: { retry_after: 5 } }, 429),
    )
      .call({ method: 'sendMessage', body: {} })
      .then(
        () => null,
        (thrown: unknown) => thrown,
      );
    expect(error).toBeInstanceOf(IntegrationRateLimitedError);
    expect((error as IntegrationRateLimitedError).retryAfterMs).toBe(5_000);
  });
});
