/**
 * One Telegram channel wired to the recorded fixtures (S-31.3), shared by the contract runner.
 *
 * It builds the port the way production does — `createTelegramRegistration(deps).create(input)` —
 * over the replay transport, with the API base `/bot<token>` stripped so no fixture path carries a
 * token.
 *
 * The one behaviour here rather than in the transport is **routing by recipient**: Telegram answers
 * `sendMessage` per chat, and the replay keys on method and path only. So a request to
 * {@link TELEGRAM_BLOCKED_CHAT} goes to a second replay of the same corpus with the `blocked`
 * variant active — a model of Telegram, kept here where a reader looking for "what did the test
 * make up" will find it.
 */
import { noSecretsRedactor, type SecretRedactor } from '@platform/application';
import {
  createTelegramRegistration,
  type TelegramChannelPort,
  type TelegramFetch,
} from '@platform/integrations';
import {
  createHttpReplay,
  type HttpReplay,
  loadAllReplayFixtures,
  type RecordedRequest,
} from './http-replay.js';

export const TELEGRAM_FIXTURES = new URL('../../../fixtures/http/telegram/', import.meta.url);
export const TELEGRAM_INTEGRATION_ID = '00000000-0000-4000-8000-0000000003b1';
export const TELEGRAM_BASE_URL = 'https://telegram.example.test';
export const TELEGRAM_BOT_USERNAME = 'acme_example_bot';
/**
 * Obviously fake (BD-002), and shaped past gitleaks' Telegram rule (standing rule 93): the secret
 * half opens with `FAKE`, never with the `A` a real token's does.
 */
export const TELEGRAM_FAKE_TOKEN = '123456:FAKE-telegram-bot-token-DO-NOT-USE';
/** The token's secret half — the credential a fragment cut at the colon would still carry. */
export const TELEGRAM_FAKE_TOKEN_SECRET = 'FAKE-telegram-bot-token-DO-NOT-USE';
export const TELEGRAM_CHAT = '100000001';
export const TELEGRAM_BLOCKED_CHAT = '100000009';

export interface TelegramReplayContext {
  readonly port: TelegramChannelPort;
  /** Every request either replay answered, in order, as sent. */
  readonly requests: () => readonly RecordedRequest[];
  readonly replay: HttpReplay;
}

const replayOf = (variants: readonly string[]): HttpReplay => {
  const replay = createHttpReplay({
    provider: 'telegram',
    apiBase: `/bot${TELEGRAM_FAKE_TOKEN}`,
    interactions: loadAllReplayFixtures(TELEGRAM_FIXTURES),
  });
  for (const variant of variants) {
    replay.activate(variant);
  }
  return replay;
};

export const telegramReplayContext = (
  options: {
    /** Variants active for every request (`refused`, `flood`, `webhook`). */
    readonly variants?: readonly string[];
    readonly redactor?: SecretRedactor;
    readonly botUsername?: string;
  } = {},
): TelegramReplayContext => {
  const replay = replayOf(options.variants ?? []);
  const blocked = replayOf([...(options.variants ?? []), 'blocked']);
  const fetch: TelegramFetch = (url, init) => {
    const body = JSON.parse(init.body) as { chat_id?: unknown };
    const target = body.chat_id === TELEGRAM_BLOCKED_CHAT ? blocked : replay;
    return target.fetchImpl(url, init);
  };
  const port = createTelegramRegistration({ fetch }).create({
    integrationId: TELEGRAM_INTEGRATION_ID as never,
    config: {
      base_url: TELEGRAM_BASE_URL,
      bot_username: options.botUsername ?? TELEGRAM_BOT_USERNAME,
      // No network, so no request timer either.
      request_timeout_ms: 0,
    },
    secrets: { bot_token: TELEGRAM_FAKE_TOKEN },
    redactor: options.redactor ?? noSecretsRedactor(),
  });
  return {
    port,
    requests: () => [...replay.requests, ...blocked.requests],
    replay,
  };
};
