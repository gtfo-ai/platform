/**
 * **Connect Telegram across two processes** (S-31.3 acceptance item 4; TD-039 decision 4).
 *
 * Two `apps/server` processes that both serve `/webhooks/*` — `ROLE=all` and `ROLE=api` — and a
 * `ROLE=worker` that serves none, on one database, all three over the **real** `telegram`
 * registration with a fake Bot API underneath. The two webhook-serving processes compose the link
 * loop and are both eligible; the per-channel advisory lock is what makes it one. Asserted through
 * the processes and the rows they wrote:
 *
 *  1. **Exactly one process polls** — every `getUpdates` came from one process name, and the fake
 *     never saw two at once (it answers a concurrent one `409`, as Telegram does, and records it).
 *  2. **The offset moves past updates nobody uses** — a group's `/start` and a sticker arrive first,
 *     and the private `/start` is released only to a poll that confirmed them (`offset` 12); a
 *     poller that did not advance would never see it, and the wait below would fail by name.
 *  3. **The private `/start` links the person who pressed *Connect Telegram***, and only that chat:
 *     the group `/start` carried the same token and linked nothing.
 *  4. **Polling stops when no token is pending** — after the link, no further `getUpdates`.
 *  5. **The worker never polls** — the loop is held only where `/webhooks/*` is served.
 */
import type { TelegramRequestInit } from '@platform/integrations';
import type pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestPool } from '../../integration/support/postgres.js';
import { BOOTSTRAP_EMAIL, BOOTSTRAP_PASSWORD, Client } from '../support/instance.js';
import { type PipelineE2E, startPipeline } from '../support/pipeline.js';
import { featureScenarios, TICKETS } from '../support/scenarios.js';

const TELEGRAM_HOST = 'telegram.example.test';
/** Obviously fake (BD-002), shaped past gitleaks' Telegram rule (the secret half opens `FAKE`). */
const BOT_TOKEN = '123456:FAKE-e2e-telegram-bot-token-DO-NOT-USE';
const PRIVATE_CHAT = 4242;
const GROUP_CHAT = -4243;

let harness: PipelineE2E | undefined;
let pool: pg.Pool | undefined;

afterEach(async () => {
  await pool?.end();
  pool = undefined;
  await harness?.stop();
  harness = undefined;
});

interface PollCall {
  readonly process: string;
  readonly offset: number | null;
}

/** The far side of the Bot API: `getUpdates` only, no kinder than Telegram (standing rule 1). */
const createFakeTelegram = () => {
  const polls: PollCall[] = [];
  const conflicts: string[] = [];
  const other: string[] = [];
  let inFlight = 0;
  let token: string | null = null;

  const answer = (result: unknown, status = 200): Response =>
    new Response(JSON.stringify(status === 200 ? { ok: true, result } : result), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const wait = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      });
    });

  const fetch = async (url: string, init: TelegramRequestInit, processName: string) => {
    const method = new URL(url).pathname.split('/').pop() ?? '';
    if (!url.startsWith(`https://${TELEGRAM_HOST}/bot${BOT_TOKEN}/`)) {
      return answer({ ok: false, error_code: 404, description: 'Not Found' }, 404);
    }
    if (method !== 'getUpdates') {
      other.push(method);
      return answer({ ok: false, error_code: 400, description: 'unscripted' }, 400);
    }
    const body = JSON.parse(init.body) as { offset?: number };
    if (inFlight > 0) {
      conflicts.push(processName);
      return answer(
        {
          ok: false,
          error_code: 409,
          description: 'Conflict: terminated by other getUpdates request',
        },
        409,
      );
    }
    inFlight += 1;
    try {
      const offset = body.offset ?? null;
      polls.push({ process: processName, offset });
      if (token === null) {
        await wait(100, init.signal);
        return answer([]);
      }
      if (offset === null || offset < 12) {
        // What arrives first: a group's /start with the person's own token, and a sticker.
        return answer([
          {
            update_id: 10,
            message: {
              message_id: 1,
              chat: { id: GROUP_CHAT, type: 'group', title: 'Acme team' },
              date: 1796025600,
              text: `/start ${token}`,
            },
          },
          {
            update_id: 11,
            message: {
              message_id: 2,
              chat: { id: PRIVATE_CHAT, type: 'private', first_name: 'Op' },
              date: 1796025601,
              sticker: { file_id: 'fake-sticker' },
            },
          },
        ]);
      }
      if (offset === 12) {
        // Released only to a poll that confirmed 10 and 11.
        return answer([
          {
            update_id: 12,
            message: {
              message_id: 3,
              chat: { id: PRIVATE_CHAT, type: 'private', first_name: 'Op' },
              date: 1796025602,
              text: `/start ${token}`,
            },
          },
        ]);
      }
      await wait(100, init.signal);
      return answer([]);
    } finally {
      inFlight -= 1;
    }
  };

  return {
    fetch,
    polls,
    conflicts,
    other,
    release: (value: string) => {
      token = value;
    },
  };
};

const signIn = async (baseUrl: string): Promise<Client> => {
  const client = new Client(baseUrl);
  const response = await client.post('/api/auth/sign-in/email', {
    email: BOOTSTRAP_EMAIL,
    password: BOOTSTRAP_PASSWORD,
  });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return client;
};

describe('Connect Telegram across two processes (S-31.3)', () => {
  it('one process polls, the offset moves past unused updates, the private /start links', async () => {
    const telegram = createFakeTelegram();
    const pipeline = await startPipeline({
      scenarios: featureScenarios,
      label: 'topology-telegram',
      tickets: TICKETS,
      agent: 'none',
      processName: 'app',
      telegram: { fetch: telegram.fetch },
      env: { APP_INTEGRATION_HOSTS: TELEGRAM_HOST },
    });
    harness = pipeline;
    // A second process that serves `/webhooks/*` too, so both are eligible to hold the loop.
    await pipeline.addProcess({ name: 'api-2', role: 'api', agent: 'none' });
    // And one that serves no `/webhooks/*`: it composes the same registry, so a poll it made would
    // be recorded under its name — the `ROLE` gate in `runtime.ts` is what keeps it silent.
    await pipeline.addProcess({ name: 'worker', role: 'worker', agent: 'none' });
    pool = createTestPool(pipeline.database.connectionString, { max: 2 });

    const admin = await signIn(pipeline.instance.baseUrl);
    const created = await admin.json<{ channel: { id: string } }>(
      '/api/org/notification-channels',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 's313-e2e-channel' },
        body: JSON.stringify({
          provider: 'telegram',
          config: { base_url: `https://${TELEGRAM_HOST}`, bot_username: 'acme_example_bot' },
          secrets: { bot_token: BOT_TOKEN },
        }),
      },
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const channelId = created.body.channel.id;

    const issued = await admin.post<{ url: string }>('/api/me/notification-addresses/telegram', {});
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const token = new URL(issued.body.url).searchParams.get('start') ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    telegram.release(token);

    // The last row the loop writes: the address. Bounded, so a poller that never advanced fails here.
    const userId = (
      await pool.query<{ id: string }>('select id from users where email = $1', [BOOTSTRAP_EMAIL])
    ).rows[0]?.id;
    let address: { address: string; status: string } | undefined;
    for (let waited = 0; waited < 60_000 && address === undefined; waited += 250) {
      address = (
        await pool.query<{ address: string; status: string }>(
          'select address, status from notification_addresses where user_id = $1 and channel_id = $2',
          [userId, channelId],
        )
      ).rows[0];
      if (address === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    expect(address, `polls: ${JSON.stringify(telegram.polls)}`).toEqual({
      address: String(PRIVATE_CHAT),
      status: 'linked',
    });

    // Polling stops once no token is pending: no new poll after a few idle ticks' worth.
    const settled = telegram.polls.length;
    await new Promise((resolve) => setTimeout(resolve, 7_000));
    expect(telegram.polls.length, 'the loop polls only while a token is pending').toBe(settled);

    expect(
      telegram.polls.filter((call) => call.process === 'worker'),
      'a process that serves no /webhooks/* never polls',
    ).toEqual([]);
    const pollers = new Set(telegram.polls.map((call) => call.process));
    expect([...pollers], 'exactly one process polled the channel').toHaveLength(1);
    expect(telegram.conflicts, 'no second process ever polled at the same time').toEqual([]);
    expect(telegram.other).toEqual([]);
    const offsets = telegram.polls.map((call) => call.offset);
    expect(offsets, 'the second answer was asked for past the unused updates').toContain(12);
    expect(offsets.indexOf(12)).toBeGreaterThan(offsets.lastIndexOf(null));

    const rows = await pool.query<{ address: string }>(
      'select address from notification_addresses where channel_id = $1',
      [channelId],
    );
    expect(
      rows.rows.map((row) => row.address),
      'the group chat linked nothing',
    ).toEqual([String(PRIVATE_CHAT)]);
  }, 180_000);
});
