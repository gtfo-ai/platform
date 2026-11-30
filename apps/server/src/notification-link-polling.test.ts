/**
 * *Connect Telegram*'s server half at the unit tier (S-31.3): the route, the queries and the
 * composed link loop over a **scripted database** — every statement rendered with Drizzle's own
 * dialect and answered by what it asks — so the wiring is driven without PostgreSQL. What the SQL
 * *does* against a real database (expiry, single use, the advisory lock) is
 * `test/integration/server/telegram-link.integration.test.ts`'s; this file holds the code between.
 */
import { createHash } from 'node:crypto';
import {
  allowAnyIntegrationHost,
  createIntegrationActionExecutor,
  createMemoryAuditLog,
  createVirtualTimer,
  noSecretsRedactor,
  silentLogger,
} from '@platform/application';
import type { Id } from '@platform/contracts';
import { fixedClock } from '@platform/domain';
import {
  createIntegrationRegistry,
  createTelegramRegistration,
  type TelegramFetch,
} from '@platform/integrations';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { type FastifyInstance, fastify } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it } from 'vitest';
import { everyProjectVisible } from './auth/visibility.test-fixture.js';
import { toApiError } from './errors.js';
import { composeTelegramLinkPolling } from './notification-link-polling.js';
import { listMyNotificationAddresses } from './queries/notification-address-queries.js';
import { registerNotificationAddressRoutes } from './routes/notification-addresses.js';

const USER = '00000000-0000-4000-8000-0000000003e1';
const CHANNEL = '00000000-0000-4000-8000-0000000003e2' as Id;
const TOKEN = '123456:FAKE-unit-telegram-bot-token-DO-NOT-USE';
const LATER = '2099-01-01T10:30:00.000Z';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

interface World {
  /** The live telegram channel, or none. */
  channel: Record<string, unknown> | null;
  /** Digests of the pending tokens: what the claim's conditional update matches. */
  pending: Map<string, string>;
  /** The person's address row, as `notification_addresses` would hold it. */
  address: { address: string; status: 'linked' | 'unreachable' } | null;
  statements: string[];
  audit: unknown[];
}

/** A Drizzle-shaped database whose every statement is answered by the world above. */
const scripted = (world: World) => {
  const dialect = new PgDialect();
  const answer = (text: string, params: unknown[]): unknown[] => {
    world.statements.push(text.replace(/\s+/g, ' ').trim());
    if (text.includes('from integrations') && text.includes('limit 1')) {
      return world.channel === null ? [] : [world.channel];
    }
    if (text.includes('from integrations') && text.includes('where id =')) {
      return world.channel === null ? [] : [world.channel];
    }
    if (text.includes('insert into notification_link_tokens')) {
      world.pending.set(String(params[3]), String(params[1]));
      return [];
    }
    if (text.includes('update notification_link_tokens')) {
      const userId = world.pending.get(String(params[1]));
      if (userId === undefined) return [];
      world.pending.delete(String(params[1]));
      return [{ user_id: userId }];
    }
    if (text.includes('insert into notification_addresses')) {
      world.address = { address: String(params[2]), status: 'linked' };
      return [];
    }
    if (text.includes('select distinct t.channel_id')) {
      return world.pending.size > 0 ? [{ channel_id: CHANNEL }] : [];
    }
    if (text.includes('as awaiting')) {
      return [{ awaiting: world.pending.size > 0 }];
    }
    if (text.includes('from notification_addresses a')) {
      return world.address === null
        ? []
        : [
            {
              channel_id: CHANNEL,
              provider: 'telegram',
              status: world.address.status,
              updated_at: '2026-11-30T10:00:00.000Z',
            },
          ];
    }
    if (text.includes('max(expires_at)')) {
      return [{ expires_at: world.pending.size > 0 ? LATER : null }];
    }
    throw new Error(`the scripted database was asked something it does not answer: ${text}`);
  };
  const database = {
    execute: async (query: SQL) => {
      const rendered = dialect.sqlToQuery(query);
      return { rows: answer(rendered.sql, rendered.params) };
    },
    insert: () => ({
      values: (value: unknown) => {
        world.audit.push(value);
        return { returning: async () => [{ id: '00000000-0000-4000-8000-0000000003e9' }] };
      },
    }),
    transaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> => run(database),
  };
  return database;
};

const freshWorld = (): World => ({
  channel: {
    id: CHANNEL,
    provider: 'telegram',
    // The token sits in `config` only in this scripted world, so `openChannelSecrets` needs no
    // sealed row; production keeps it in `secrets`.
    config: {
      base_url: 'https://telegram.example.test',
      bot_username: 'acme_example_bot',
      bot_token: TOKEN,
      request_timeout_ms: 0,
    },
    secret_ids: [],
  },
  pending: new Map(),
  address: null,
  statements: [],
  audit: [],
});

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const routesOver = async (world: World): Promise<FastifyInstance> => {
  const built = fastify();
  built.setValidatorCompiler(validatorCompiler);
  built.setSerializerCompiler(serializerCompiler);
  built.setErrorHandler(async (error, _request, reply) => {
    const mapped = toApiError(error, 'test-request');
    return reply.status(mapped.statusCode).send(mapped.body);
  });
  built.addHook('onRequest', async (request) => {
    request.actor = {
      userId: USER,
      email: 'person@example.test',
      name: 'Person',
      role: 'member',
      sessionId: 'session-1',
    };
  });
  await registerNotificationAddressRoutes(built, {
    database: scripted(world) as never,
    visibleProjects: everyProjectVisible,
    now: () => new Date('2026-11-30T10:00:00.000Z'),
  });
  await built.ready();
  app = built;
  return built;
};

describe('Connect Telegram, the route over its queries', () => {
  it('answers a one-time link, stores only its digest, and audits without the token', async () => {
    const world = freshWorld();
    const routes = await routesOver(world);
    const before = await routes.inject({ method: 'GET', url: '/api/me/notification-addresses' });
    expect(before.json()).toEqual({
      items: [
        {
          provider: 'telegram',
          channel_id: CHANNEL,
          bot_username: 'acme_example_bot',
          state: 'not_linked',
          updated_at: null,
          pending_until: null,
        },
      ],
    });

    const issued = await routes.inject({
      method: 'POST',
      url: '/api/me/notification-addresses/telegram',
    });
    expect(issued.statusCode, issued.body).toBe(201);
    expect(issued.headers['cache-control']).toBe('no-store');
    const { url, expires_at } = issued.json() as { url: string; expires_at: string };
    const token = new URL(url).searchParams.get('start') ?? '';
    expect(url).toBe(`https://t.me/acme_example_bot?start=${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expires_at).toBe('2026-11-30T10:30:00.000Z');
    expect([...world.pending.keys()]).toEqual([sha256(token)]);
    expect(JSON.stringify(world.audit)).not.toContain(token);
    expect(JSON.stringify(world.audit)).not.toContain(sha256(token));
    expect(JSON.stringify(world.audit)).toContain('notification_address.link_token.issue');

    const after = await routes.inject({ method: 'GET', url: '/api/me/notification-addresses' });
    expect((after.json() as { items: { pending_until: string }[] }).items[0]?.pending_until).toBe(
      LATER,
    );
  });

  it('refuses without a channel, and without a bot username, and lists nothing without one', async () => {
    const none = freshWorld();
    none.channel = null;
    const routes = await routesOver(none);
    expect(
      (await routes.inject({ method: 'GET', url: '/api/me/notification-addresses' })).json(),
    ).toEqual({ items: [] });
    const refused = await routes.inject({
      method: 'POST',
      url: '/api/me/notification-addresses/telegram',
    });
    expect(
      `${refused.statusCode} ${(refused.json() as { error: { code: string } }).error.code}`,
    ).toBe('409 notification_channel_not_configured');
    await routes.close();

    const nameless = freshWorld();
    (nameless.channel as { config: Record<string, unknown> }).config = {
      base_url: 'https://x.test',
    };
    const second = await routesOver(nameless);
    const misconfigured = await second.inject({
      method: 'POST',
      url: '/api/me/notification-addresses/telegram',
    });
    expect(
      `${misconfigured.statusCode} ${(misconfigured.json() as { error: { code: string } }).error.code}`,
    ).toBe('409 notification_channel_misconfigured');
    expect(nameless.pending.size).toBe(0);
  });
});

describe('the composed link loop over the scripted database', () => {
  it('builds the channel from its row, polls through the executor, and links the private /start', async () => {
    const world = freshWorld();
    const routes = await routesOver(world);
    const issued = await routes.inject({
      method: 'POST',
      url: '/api/me/notification-addresses/telegram',
    });
    const token = new URL((issued.json() as { url: string }).url).searchParams.get('start') ?? '';

    const asked: { url: string; body: unknown }[] = [];
    const fetch: TelegramFetch = async (url, init) => {
      asked.push({ url, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({
          ok: true,
          result: [
            {
              update_id: 70,
              message: { chat: { id: 555000111, type: 'private' }, text: `/start ${token}` },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const audit = createMemoryAuditLog();
    const released: Id[] = [];
    const handle = composeTelegramLinkPolling({
      database: scripted(world) as never,
      connectionString: 'postgres://unused.invalid/none',
      secretKey: 'not-a-real-app-secret-key-s313-unit-00000000',
      stack: {
        registry: createIntegrationRegistry([createTelegramRegistration({ fetch })]),
        executor: createIntegrationActionExecutor({
          egress: allowAnyIntegrationHost(),
          auditLog: audit,
          redactor: noSecretsRedactor(),
          timer: createVirtualTimer({ autoAdvance: true }),
          clock: fixedClock('2026-11-30T10:00:00.000Z'),
        }),
        platformRedactor: noSecretsRedactor(),
      } as never,
      logger: silentLogger,
      lock: {
        tryAcquire: async (channelId) => ({
          lost: () => false,
          release: async () => {
            released.push(channelId);
          },
        }),
      },
      idleMs: 60_000,
    });
    await handle.tick();
    for (let round = 0; round < 100 && handle.polling().length > 0; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await handle.stop();

    expect(world.address).toEqual({ address: '555000111', status: 'linked' });
    expect(asked.map((call) => call.url)).toEqual([
      `https://telegram.example.test/bot${TOKEN}/getUpdates`,
    ]);
    expect(handle.offsetOf(CHANNEL)).toBe(71);
    expect(released).toEqual([CHANNEL]);
    expect(audit.entriesFor('get_updates').map((row) => row.payload)).toEqual([{ offset: null }]);
    expect(JSON.stringify(audit.entries)).not.toContain(token);
  });

  it('builds no channel for a row that is gone, and polls nothing', async () => {
    const world = freshWorld();
    world.pending.set(sha256('x'.repeat(43)), USER);
    const gone = { ...world, channel: null };
    let fetched = 0;
    const handle = composeTelegramLinkPolling({
      database: scripted(gone) as never,
      connectionString: 'postgres://unused.invalid/none',
      secretKey: 'not-a-real-app-secret-key-s313-unit-00000000',
      stack: {
        registry: createIntegrationRegistry([
          createTelegramRegistration({
            fetch: async () => {
              fetched += 1;
              return new Response('{}');
            },
          }),
        ]),
        executor: {} as never,
        platformRedactor: noSecretsRedactor(),
      } as never,
      logger: silentLogger,
      lock: { tryAcquire: async () => ({ lost: () => false, release: async () => undefined }) },
      idleMs: 60_000,
    });
    await handle.tick();
    await handle.stop();
    expect(fetched).toBe(0);
  });
});

describe('the address queries', () => {
  it('lists an unreachable address as the send left it, never the chat id', async () => {
    const world = freshWorld();
    world.address = { address: '555000111', status: 'unreachable' };
    const listed = await listMyNotificationAddresses(scripted(world) as never, USER);
    expect(listed.map((row) => [row.provider, row.status])).toEqual([['telegram', 'unreachable']]);
    expect(JSON.stringify(listed)).not.toContain('555000111');
  });
});
