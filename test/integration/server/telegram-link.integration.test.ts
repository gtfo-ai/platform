/**
 * *Connect Telegram* against a real PostgreSQL 18 (S-31.3 acceptance items 3–5; TD-039 decision 4)
 * — the routes in a bare Fastify over the production queries, the link loop over the production
 * store and advisory lock, as `platform_app`.
 *
 * - `POST /api/me/notification-addresses/telegram` answers `https://t.me/<bot>?start=<token>` with a
 *   43-character base64url token, stores **only its SHA-256**, bound to the caller, valid 30 minutes,
 *   and writes a `human_actions` row that carries neither the token nor its digest.
 * - A private `/start <token>` links the person's chat, **once**: the same token again, an expired
 *   token, another channel's token and a group chat's `/start` link nothing, and a token links only
 *   the person who issued it.
 * - The per-channel advisory lock admits one holder; a released lock is taken again.
 * - A refused send marks the address `unreachable`; the person's read says so, and connecting again
 *   links it again.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  allowAnyIntegrationHost,
  createIntegrationActionExecutor,
  createMemoryAuditLog,
  createVirtualTimer,
  noSecretsRedactor,
  startTelegramLinkPolling,
  type TelegramLinkUpdate,
} from '@platform/application';
import type { Id } from '@platform/contracts';
import { fixedClock } from '@platform/domain';
import { db } from '@platform/infrastructure';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { everyProjectVisible } from '../../../apps/server/src/auth/visibility.test-fixture.js';
import { toApiError } from '../../../apps/server/src/errors.js';
import { createTelegramPollLock } from '../../../apps/server/src/notification-link-polling.js';
import {
  consumeTelegramLinkToken,
  telegramChannelAwaitsLink,
  telegramChannelsAwaitingLink,
} from '../../../apps/server/src/queries/notification-address-queries.js';
import { registerNotificationAddressRoutes } from '../../../apps/server/src/routes/notification-addresses.js';
import { createMigratedDatabase, type MigratedDatabase } from '../support/migrated.js';
import { createTestPool } from '../support/postgres.js';

const fromServer = createRequire(new URL('../../../apps/server/package.json', import.meta.url));
type FastifyInstance = Parameters<typeof registerNotificationAddressRoutes>[0];
const fastify = fromServer('fastify') as () => FastifyInstance;
const { serializerCompiler, validatorCompiler } = fromServer('fastify-type-provider-zod') as {
  // biome-ignore lint/suspicious/noExplicitAny: the compilers' own types live in apps/server's graph.
  readonly serializerCompiler: any;
  // biome-ignore lint/suspicious/noExplicitAny: as above.
  readonly validatorCompiler: any;
};

let database: MigratedDatabase;
let pool: pg.Pool;
let drizzled: ReturnType<typeof drizzle>;
let app: FastifyInstance;
let alice: string;
let bob: string;
let channel: Id;
let other: Id;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** `POST …/telegram` as a person; the token out of the answered deep link. */
const connect = async (userId: string): Promise<{ token: string; url: string; body: string }> => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/me/notification-addresses/telegram',
    headers: { 'x-test-user': userId },
  });
  expect(response.statusCode, response.body).toBe(201);
  expect(response.headers['cache-control']).toBe('no-store');
  const { url } = response.json() as { url: string };
  const token = new URL(url).searchParams.get('start') ?? '';
  return { token, url, body: response.body };
};

const addressOf = async (userId: string, channelId: Id = channel) =>
  (
    await pool.query<{ address: string; status: string }>(
      'select address, status from notification_addresses where user_id = $1 and channel_id = $2',
      [userId, channelId],
    )
  ).rows[0] ?? null;

const stateOf = async (userId: string) => {
  const response = await app.inject({
    method: 'GET',
    url: '/api/me/notification-addresses',
    headers: { 'x-test-user': userId },
  });
  expect(response.statusCode, response.body).toBe(200);
  return (response.json() as { items: { state: string; pending_until: string | null }[] }).items;
};

/** A new person, so a case owns its state rather than reading an earlier case's. */
const newUser = async (email: string): Promise<string> =>
  (
    await pool.query<{ id: string }>(
      "insert into users (email, name, role) values ($1, 'Person', 'member') returning id",
      [email],
    )
  ).rows[0]?.id ?? '';

/** Connects a person and links the chat directly, as the loop would. */
const linkedTo = async (userId: string, chatId: string): Promise<void> => {
  const { token } = await connect(userId);
  expect(
    await consumeTelegramLinkToken(drizzled as never, channel, {
      chatId,
      tokenSha256: sha256(token),
    }),
  ).toBe('linked');
};

const store = () => ({
  channelsAwaitingLink: async () => telegramChannelsAwaitingLink(drizzled as never),
  awaitingLink: async (channelId: Id) => telegramChannelAwaitsLink(drizzled as never, channelId),
  consume: async (channelId: Id, claim: { chatId: string; tokenSha256: string }) =>
    consumeTelegramLinkToken(drizzled as never, channelId, claim),
});

beforeAll(async () => {
  database = await createMigratedDatabase('telegram-link');
  pool = createTestPool(database.connectionString, { options: '-c role=platform_app', max: 6 });
  drizzled = drizzle(pool, { schema: db.schema });
  const org =
    (
      await pool.query<{ id: string }>(
        "insert into organizations (name) values ('tg') returning id",
      )
    ).rows[0]?.id ?? '';
  const user = async (email: string): Promise<string> =>
    (
      await pool.query<{ id: string }>(
        "insert into users (email, name, role) values ($1, 'Person', 'member') returning id",
        [email],
      )
    ).rows[0]?.id ?? '';
  alice = await user('alice@example.test');
  bob = await user('bob@example.test');
  channel = (
    await pool.query<{ id: string }>(
      `insert into integrations (org_id, type, provider, name, config)
       values ($1, 'notification', 'telegram', 'telegram', $2::jsonb) returning id`,
      [org, JSON.stringify({ bot_username: 'acme_example_bot' })],
    )
  ).rows[0]?.id as Id;
  other = (
    await pool.query<{ id: string }>(
      `insert into integrations (org_id, type, provider, name, config)
       values ($1, 'notification', 'fake-notification', 'fake-notification', '{}'::jsonb) returning id`,
      [org],
    )
  ).rows[0]?.id as Id;

  app = fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(async (error: unknown, _request, reply) => {
    const mapped = toApiError(error, 'identity');
    return reply.status(mapped.statusCode).send(mapped.body);
  });
  app.addHook('onRequest', async (request) => {
    const userId = String(request.headers['x-test-user'] ?? '');
    request.actor = {
      userId,
      email: `${userId}@example.test`,
      name: 'Person',
      role: 'member',
      sessionId: `session-${userId}`,
    };
  });
  await registerNotificationAddressRoutes(app, {
    database: drizzled as never,
    visibleProjects: everyProjectVisible,
  });
  await app.ready();
}, 180_000);

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await database?.drop();
});

describe('Connect Telegram, stored', () => {
  it('answers a one-time deep link and stores only the token’s SHA-256, for 30 minutes', async () => {
    expect(await stateOf(alice)).toEqual([
      expect.objectContaining({ state: 'not_linked', pending_until: null }),
    ]);
    const { token, url } = await connect(alice);
    expect(url).toBe(`https://t.me/acme_example_bot?start=${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const rows = await pool.query<{
      user_id: string;
      channel_id: string;
      token_sha256: string;
      minutes: number;
      used_at: Date | null;
    }>(
      `select user_id, channel_id, token_sha256, used_at,
              extract(epoch from (expires_at - created_at)) / 60 as minutes
         from notification_link_tokens where user_id = $1`,
      [alice],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      user_id: alice,
      channel_id: channel,
      token_sha256: sha256(token),
      used_at: null,
    });
    expect(Number(rows.rows[0]?.minutes)).toBe(30);
    // Nowhere in the database is the token itself.
    const audit = await pool.query<{ params: unknown; action: string }>(
      'select action, params from human_actions where user_id = $1',
      [alice],
    );
    expect(audit.rows.map((row) => row.action)).toEqual(['notification_address.link_token.issue']);
    expect(JSON.stringify(audit.rows)).not.toContain(token);
    expect(JSON.stringify(audit.rows)).not.toContain(sha256(token));
    expect((await stateOf(alice))[0]?.pending_until).not.toBeNull();
    expect(await telegramChannelsAwaitingLink(drizzled as never)).toEqual([channel]);
  });

  it('links the private /start once; the same token again links nothing', async () => {
    const { token } = await connect(alice);
    const claim = { chatId: '100000001', tokenSha256: sha256(token) };
    expect(await consumeTelegramLinkToken(drizzled as never, channel, claim)).toBe('linked');
    expect(await addressOf(alice)).toEqual({ address: '100000001', status: 'linked' });
    // Single use: a second /start with it — even from another chat — changes nothing.
    expect(
      await consumeTelegramLinkToken(drizzled as never, channel, { ...claim, chatId: '100000002' }),
    ).toBe('no_token');
    expect(await addressOf(alice)).toEqual({ address: '100000001', status: 'linked' });
    expect((await stateOf(alice))[0]?.state).toBe('linked');
  });

  it('links nothing for an expired token or another channel’s token', async () => {
    const expired = 'E'.repeat(43);
    await pool.query(
      `insert into notification_link_tokens (id, user_id, channel_id, token_sha256, created_at, expires_at)
       values (gen_random_uuid(), $1, $2, $3, now() - interval '31 minutes', now() - interval '1 minute')`,
      [bob, channel, sha256(expired)],
    );
    expect(
      await consumeTelegramLinkToken(drizzled as never, channel, {
        chatId: '200000001',
        tokenSha256: sha256(expired),
      }),
    ).toBe('no_token');
    expect(await addressOf(bob)).toBeNull();

    const { token } = await connect(bob);
    expect(
      await consumeTelegramLinkToken(drizzled as never, other, {
        chatId: '200000001',
        tokenSha256: sha256(token),
      }),
    ).toBe('no_token');
    expect(await addressOf(bob, other)).toBeNull();
    expect(await addressOf(bob)).toBeNull();
  });

  it('links only the person who issued the token, and a group chat’s /start links nobody', async () => {
    // This case's own people: a bystander already linked, and the token's issuer.
    const bystander = await newUser('bystander@example.test');
    const issuer = await newUser('issuer@example.test');
    await linkedTo(bystander, '300000009');
    const { token } = await connect(issuer);
    const updates: TelegramLinkUpdate[] = [
      {
        update_id: 900,
        message: { chat: { id: -300000001, type: 'group' }, text: `/start ${token}` },
      },
      {
        update_id: 901,
        message: { chat: { id: 200000002, type: 'private' }, text: `/start ${token}` },
      },
    ];
    let served = false;
    const handle = startTelegramLinkPolling({
      store: store(),
      lock: { tryAcquire: async () => ({ lost: () => false, release: async () => undefined }) },
      channelFor: async () => ({
        ref: { integrationId: channel, provider: 'telegram', type: 'notification', host: null },
        // A long poll that waits a little when there is nothing, as Telegram's does.
        getUpdates: async () => {
          if (served) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return [];
          }
          served = true;
          return updates;
        },
      }),
      executor: createIntegrationActionExecutor({
        egress: allowAnyIntegrationHost(),
        auditLog: createMemoryAuditLog(),
        redactor: noSecretsRedactor(),
        timer: createVirtualTimer({ autoAdvance: true }),
        clock: fixedClock('2026-11-30T10:00:00.000Z'),
      }),
      scheduler: { after: () => () => undefined },
    });
    await handle.tick();
    for (let round = 0; round < 200 && handle.polling().length > 0; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      // Earlier cases' tokens may still be pending, so the loop keeps polling: end it once linked.
      if ((await addressOf(issuer)) !== null) {
        break;
      }
    }
    await handle.stop();
    // The group's /start came first and linked nothing; the private one linked the issuer only.
    expect(await addressOf(issuer)).toEqual({ address: '200000002', status: 'linked' });
    expect(await addressOf(bystander)).toEqual({ address: '300000009', status: 'linked' });
    expect(
      (
        await pool.query<{ count: number }>(
          "select count(*)::int as count from notification_addresses where address = '-300000001'",
        )
      ).rows[0]?.count,
    ).toBe(0);
    expect(handle.offsetOf(channel)).toBe(902);
  });

  it('admits one holder of a channel’s poll lock; a released lock is taken again', async () => {
    const lock = createTelegramPollLock(database.connectionString, {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    });
    const first = await lock.tryAcquire(channel);
    expect(first).not.toBeNull();
    expect(await lock.tryAcquire(channel), 'a second process is refused').toBeNull();
    const second = await lock.tryAcquire(other);
    expect(second, 'another channel is its own lock').not.toBeNull();
    await second?.release();
    await first?.release();
    const again = await lock.tryAcquire(channel);
    expect(again).not.toBeNull();
    expect(again?.lost()).toBe(false);
    await again?.release();
  });

  it('an unreachable address reads so, and connecting again links it again', async () => {
    const erin = await newUser('erin@example.test');
    await linkedTo(erin, '100000001');
    // What S-31.5's send duty writes on a `forbidden` send (`personal-duty.ts`).
    await pool.query(
      "update notification_addresses set status = 'unreachable' where user_id = $1 and channel_id = $2",
      [erin, channel],
    );
    expect(await addressOf(erin)).toEqual({ address: '100000001', status: 'unreachable' });
    expect((await stateOf(erin))[0]?.state).toBe('unreachable');

    const { token } = await connect(erin);
    expect(
      await consumeTelegramLinkToken(drizzled as never, channel, {
        chatId: '100000003',
        tokenSha256: sha256(token),
      }),
    ).toBe('linked');
    expect(await addressOf(erin)).toEqual({ address: '100000003', status: 'linked' });
  });
});
