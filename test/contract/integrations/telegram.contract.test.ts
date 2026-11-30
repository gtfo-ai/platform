/**
 * The `telegram` notification channel against its recorded fixtures (technical/10 contract tier,
 * TD-039 decisions 2, 4 and 6, S-31.3).
 *
 * Three things are held here:
 *
 *  1. **The shared `NotificationChannelPort` contract**, run against the real adapter over the
 *     replay transport — the suite S-31.1 wrote for every channel.
 *  2. **What Telegram is sent**: no `parse_mode` key at all, link previews disabled, the subject and
 *     the body in one text within Telegram's 4096 characters, a body past the channel's bound
 *     refused before any request; `getUpdates`' offset, limit and `allowed_updates`; Telegram's
 *     flood wait and its webhook conflict.
 *  3. **The token-in-path canary, through the executor** — the half `http.test.ts` cannot reach: a
 *     failing `fetch`, a `4xx` and a `5xx`, each echoing the request URL, leave no bot token in the
 *     thrown error, its cause chain, the `integration_actions` row, the probe's `detail` (which
 *     becomes `integrations.health`) or a line the executor logs. Every layer is disarmed — the
 *     executor's redactor and the caller's are `noSecretsRedactor()` — so an absence can only be
 *     the client's own doing, and the double asserts it **saw** the token, so the absence is not
 *     vacuous (checklist item 3).
 */
import {
  allowAnyIntegrationHost,
  createIntegrationActionExecutor,
  createMemoryAuditLog,
  createVirtualTimer,
  IntegrationError,
  IntegrationRateLimitedError,
  type Logger,
  noSecretsRedactor,
  probeNotificationChannel,
} from '@platform/application';
import { fixedClock } from '@platform/domain';
import {
  createTelegramRegistration,
  TELEGRAM_MAX_TEXT_CHARS,
  TELEGRAM_MESSAGE_MAX_CHARS,
  type TelegramFetch,
} from '@platform/integrations';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  closeFixtureAssertionWindow,
  unassertedFixtureServes,
  unusedFixtures,
} from '../support/integrations/http-replay.js';
import { runNotificationChannelContract } from '../support/integrations/notification-channel-contract-suite.js';
import { expectIntegrationError } from '../support/integrations/shared.js';
import {
  TELEGRAM_BLOCKED_CHAT,
  TELEGRAM_CHAT,
  TELEGRAM_FAKE_TOKEN,
  TELEGRAM_FAKE_TOKEN_SECRET,
  TELEGRAM_INTEGRATION_ID,
  telegramReplayContext,
} from '../support/integrations/telegram-harness.js';

afterEach(() => {
  closeFixtureAssertionWindow();
});

afterAll(() => {
  expect(unusedFixtures(), 'every recorded Telegram interaction is reached by a test').toEqual([]);
  expect(unassertedFixtureServes()).toEqual([]);
});

runNotificationChannelContract({
  name: 'telegram over its recorded fixtures',
  create: async () => ({
    port: telegramReplayContext().port,
    recipient: TELEGRAM_CHAT,
    unreachableRecipient: TELEGRAM_BLOCKED_CHAT,
    refusedPort: telegramReplayContext({ variants: ['refused'] }).port,
    credential: TELEGRAM_FAKE_TOKEN,
  }),
});

describe('what the telegram channel sends', () => {
  const sent = (context: ReturnType<typeof telegramReplayContext>) =>
    context.requests().map((request) => ({
      key: request.key,
      body: JSON.parse(request.body ?? '{}') as Record<string, unknown>,
    }));

  it('sends plain text: no parse_mode key, no link preview, subject and body in one text', async () => {
    const context = telegramReplayContext();
    const receipt = await context.port.send({
      recipient: TELEGRAM_CHAT,
      subject: 'Your task needs you',
      text: '*PROJ-1* <b>is</b> waiting for you.\nhttps://agentic.example.test/tasks/1',
    });
    expect(receipt).toEqual({ message_id: '42' });
    const [request] = sent(context);
    expect(request?.key).toBe('POST /sendMessage');
    // Decision 6: the key is absent — `parse_mode: undefined` would still be a decision made.
    expect(Object.hasOwn(request?.body ?? {}, 'parse_mode')).toBe(false);
    expect(request?.body).toEqual({
      chat_id: TELEGRAM_CHAT,
      text: 'Your task needs you\n\n*PROJ-1* <b>is</b> waiting for you.\nhttps://agentic.example.test/tasks/1',
      link_preview_options: { is_disabled: true },
    });
  });

  it('keeps every message it accepts within Telegram’s 4096 characters, and refuses one more', async () => {
    const context = telegramReplayContext();
    const subject = 's'.repeat(160);
    await context.port.send({
      recipient: TELEGRAM_CHAT,
      subject,
      text: 'x'.repeat(TELEGRAM_MAX_TEXT_CHARS),
    });
    const [request] = sent(context);
    expect(String(request?.body.text).length).toBe(TELEGRAM_MESSAGE_MAX_CHARS);
    expect(context.port.capabilities().maxTextChars).toBe(TELEGRAM_MAX_TEXT_CHARS);

    const refused = telegramReplayContext();
    await expectIntegrationError(
      () =>
        refused.port.send({
          recipient: TELEGRAM_CHAT,
          subject,
          text: 'x'.repeat(TELEGRAM_MAX_TEXT_CHARS + 1),
        }),
      'invalid_request',
    );
    expect(refused.requests(), 'a refused body sends nothing').toEqual([]);
  });

  it('refuses a recipient that is not a chat id before any request', async () => {
    const context = telegramReplayContext();
    await expectIntegrationError(
      () => context.port.send({ recipient: '@somebody', subject: 'x', text: 'x' }),
      'invalid_request',
    );
    expect(context.requests()).toEqual([]);
  });

  it('answers Telegram’s flood control as a rate limit with its retry_after', async () => {
    const context = telegramReplayContext({ variants: ['flood'] });
    let caught: unknown;
    try {
      await context.port.send({ recipient: TELEGRAM_CHAT, subject: 'x', text: 'x' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IntegrationRateLimitedError);
    expect((caught as IntegrationRateLimitedError).retryAfterMs).toBe(7_000);
  });

  it('reads getUpdates in order with the offset, the limit and only messages asked for', async () => {
    const context = telegramReplayContext();
    const updates = await context.port.getUpdates({ offset: 500000001, timeoutSeconds: 25 });
    expect(updates.map((update) => update.update_id)).toEqual([500000001, 500000002, 500000003]);
    expect(updates[0]?.message?.chat.type).toBe('group');
    expect(updates[1]?.message?.chat).toEqual({ id: 100000001, type: 'private' });
    expect(updates[2]?.message?.text).toBeUndefined();
    const [request] = sent(context);
    expect(request?.body).toEqual({
      offset: 500000001,
      limit: 100,
      timeout: 25,
      allowed_updates: ['message'],
    });
  });

  it('answers getUpdates while a webhook is set as a conflict', async () => {
    const context = telegramReplayContext({ variants: ['webhook'] });
    const error = await expectIntegrationError(
      () => context.port.getUpdates({ offset: null, timeoutSeconds: 0 }),
      'conflict',
    );
    expect(error.message).toContain('getUpdates answered 409');
  });

  it('answers a token of a different bot with ok: false, naming both bots', async () => {
    const probe = await telegramReplayContext({
      botUsername: 'other_example_bot',
    }).port.testConnection();
    expect(probe.ok).toBe(false);
    expect(probe.detail).toContain('@acme_example_bot');
    expect(probe.detail).toContain('@other_example_bot');
  });
});

// ── The token-in-path canary, through the executor ──────────────────────────────────────────

const URL_OF_TOKEN = `https://telegram.example.test/bot${TELEGRAM_FAKE_TOKEN}/getMe`;
const ENCODED_URL = `https://telegram.example.test/bot${encodeURIComponent(TELEGRAM_FAKE_TOKEN)}/getMe`;

/** The three hostile answers acceptance item 2 names, each echoing the URL it was asked. */
const HOSTILE: readonly (readonly [string, TelegramFetch])[] = [
  [
    'a failing fetch',
    async (url) => {
      const cause = new Error(`connect ECONNREFUSED for ${url}`);
      throw new TypeError(`fetch failed: ${url}`, { cause });
    },
  ],
  [
    'a 4xx',
    async (url) =>
      new Response(
        JSON.stringify({ ok: false, error_code: 400, description: `Bad Request: ${url}` }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
  ],
  [
    'a 5xx',
    async () =>
      new Response(
        JSON.stringify({ ok: false, error_code: 502, description: `Bad Gateway: ${ENCODED_URL}` }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      ),
  ],
];

describe('the bot token in the URL path reaches no error, audit row, health or log (TD-039 decision 2)', () => {
  it.each(HOSTILE)('%s', async (_what, hostile) => {
    const seen: string[] = [];
    const fetch: TelegramFetch = (url, init) => {
      seen.push(url);
      return hostile(url, init);
    };
    const port = createTelegramRegistration({ fetch }).create({
      integrationId: TELEGRAM_INTEGRATION_ID as never,
      config: {
        base_url: 'https://telegram.example.test',
        bot_username: 'acme_example_bot',
        request_timeout_ms: 0,
      },
      secrets: { bot_token: TELEGRAM_FAKE_TOKEN },
      redactor: noSecretsRedactor(),
    });
    const auditLog = createMemoryAuditLog();
    const lines: unknown[] = [];
    const logger: Logger = {
      debug: (fields, message) => lines.push({ fields, message }),
      info: (fields, message) => lines.push({ fields, message }),
      warn: (fields, message) => lines.push({ fields, message }),
      error: (fields, message) => lines.push({ fields, message }),
    };
    const executor = createIntegrationActionExecutor({
      egress: allowAnyIntegrationHost(),
      auditLog,
      // Disarmed on purpose: nothing but the client may be what keeps the token out.
      redactor: noSecretsRedactor(),
      timer: createVirtualTimer({ autoAdvance: true }),
      clock: fixedClock('2026-11-30T10:00:00.000Z'),
      logger,
    });

    // The probe (*Send test*'s path, whose detail is stored as `integrations.health`)…
    const outcome = await probeNotificationChannel({
      executor,
      channel: port,
      redactor: noSecretsRedactor(),
      payload: { provider: 'telegram' },
      now: () => '2026-11-30T10:00:00.000Z',
    });
    // …and a send, whose error the caller holds.
    let thrown: unknown;
    try {
      await executor.execute({
        integration: port.ref,
        action: 'send_notification',
        payload: {},
        mutating: true,
        mode: 'normal',
        perform: async () => port.send({ recipient: TELEGRAM_CHAT, subject: 'x', text: 'x' }),
        shadowResult: () => ({ message_id: null }),
        describeResult: (result) => ({ message_id: result.message_id }),
      });
    } catch (error) {
      thrown = error;
    }

    // Calibration: the double was handed the token, in the path, so the absences below are real.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]).toBe(URL_OF_TOKEN);
    expect(seen.every((url) => url.includes(TELEGRAM_FAKE_TOKEN))).toBe(true);
    expect(thrown).toBeInstanceOf(IntegrationError);
    expect(outcome.ok).toBe(false);

    const causes: unknown[] = [];
    for (let at: unknown = thrown; at !== undefined && at !== null; ) {
      causes.push(at);
      at = (at as { cause?: unknown }).cause;
    }
    const surfaces = JSON.stringify({
      messages: causes.map((error) => String((error as Error).message)),
      stacks: causes.map((error) => String((error as Error).stack)),
      detail: outcome.detail,
      audit: auditLog.entries,
      events: auditLog.events,
      lines,
    });
    for (const spelling of [
      TELEGRAM_FAKE_TOKEN,
      encodeURIComponent(TELEGRAM_FAKE_TOKEN),
      TELEGRAM_FAKE_TOKEN_SECRET,
      TELEGRAM_FAKE_TOKEN_SECRET.slice(0, 24),
    ]) {
      expect(surfaces, `the token's spelling "${spelling.slice(0, 8)}…" leaked`).not.toContain(
        spelling,
      );
    }
    // The positive anchor: the surfaces were written at all, so the scan read something.
    expect(auditLog.entries.length).toBeGreaterThanOrEqual(2);
  });
});
