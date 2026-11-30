/**
 * The SMTP channel's optional `reply_to` through the real routes against a real PostgreSQL 18 (the
 * owner's request of 2026-11-30): a create may set it, a `PATCH` changes it and `remove` deletes it,
 * a `PATCH` that leaves it out keeps it, every read shows it (it is configuration, never a
 * credential), and a value that is not one plain address is a 400 that changes nothing.
 */
import { createRequire } from 'node:module';
import { db } from '@platform/infrastructure';
import { findShippedProvider } from '@platform/integrations';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { everyProjectVisible } from '../../../apps/server/src/auth/visibility.test-fixture.js';
import { toApiError } from '../../../apps/server/src/errors.js';
import { registerNotificationChannelRoutes } from '../../../apps/server/src/routes/notification-channels.js';
import { createMigratedDatabase, type MigratedDatabase } from '../support/migrated.js';
import { createTestPool } from '../support/postgres.js';

const SECRET_KEY = 'not-a-real-app-secret-key-smtp-reply-to-000';
/** Obviously fake (BD-002). */
const PASSWORD = 'FAKE-smtp-reply-to-password-0000000';

const fromServer = createRequire(new URL('../../../apps/server/package.json', import.meta.url));
type FastifyInstance = Parameters<typeof registerNotificationChannelRoutes>[0];
const fastify = fromServer('fastify') as () => FastifyInstance;
const { serializerCompiler, validatorCompiler } = fromServer('fastify-type-provider-zod') as {
  // biome-ignore lint/suspicious/noExplicitAny: the compilers' own types live in apps/server's graph.
  readonly serializerCompiler: any;
  // biome-ignore lint/suspicious/noExplicitAny: as above.
  readonly validatorCompiler: any;
};

let database: MigratedDatabase;
let pool: pg.Pool;
let app: FastifyInstance;

interface ChannelAnswer {
  readonly channel: { readonly id: string; readonly config: Record<string, unknown> };
}

const storedConfigOf = async (channelId: string): Promise<Record<string, unknown>> =>
  (
    await pool.query<{ config: Record<string, unknown> }>(
      'select config from integrations where id = $1',
      [channelId],
    )
  ).rows[0]?.config ?? {};

const patch = (channelId: string, payload: object) =>
  app.inject({ method: 'PATCH', url: `/api/org/notification-channels/${channelId}`, payload });

beforeAll(async () => {
  database = await createMigratedDatabase('notification-reply-to');
  pool = createTestPool(database.connectionString, { options: '-c role=platform_app', max: 4 });
  const drizzled = drizzle(pool, { schema: db.schema });
  const admin =
    (
      await pool.query<{ id: string }>(
        "insert into users (email, name, role) values ('admin@example.test', 'Admin', 'admin') returning id",
      )
    ).rows[0]?.id ?? '';
  const smtp = findShippedProvider('smtp');
  if (smtp === undefined) {
    throw new Error('this build ships no smtp provider');
  }
  app = fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(async (error: unknown, _request, reply) => {
    const mapped = toApiError(error, 'integration');
    return reply.status(mapped.statusCode).send(mapped.body);
  });
  app.addHook('onRequest', async (request) => {
    request.actor = {
      userId: admin,
      email: 'admin@example.test',
      name: 'Admin',
      role: 'admin',
      sessionId: 'session-1',
    };
  });
  await registerNotificationChannelRoutes(app, {
    database: drizzled as never,
    visibleProjects: everyProjectVisible,
    secretKey: SECRET_KEY,
    integrationHosts: ['smtp.example.test'],
    providers: [smtp],
    testing: null,
  });
  await app.ready();
}, 180_000);

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await database?.drop();
});

describe('the smtp channel’s reply_to, stored', () => {
  let channelId = '';

  it('is set at create and shown back as configuration, never as a credential', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/org/notification-channels',
      headers: { 'idempotency-key': 'reply-to-create' },
      payload: {
        provider: 'smtp',
        config: {
          host: 'smtp.example.test',
          port: 587,
          tls: 'starttls',
          username: 'apikey',
          from_address: 'agentic@example.test',
          reply_to: 'support@example.test',
        },
        secrets: { password: PASSWORD },
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const answer = created.json() as ChannelAnswer;
    channelId = answer.channel.id;
    expect(answer.channel.config.reply_to).toBe('support@example.test');
    expect(created.body).not.toContain(PASSWORD);
    const listed = await app.inject({ method: 'GET', url: '/api/org/notification-channels' });
    const items = (
      listed.json() as {
        items: {
          config_fields: { name: string; required: boolean; kind: string }[];
          channel: ChannelAnswer['channel'] | null;
        }[];
      }
    ).items;
    expect(items[0]?.config_fields.find((field) => field.name === 'reply_to')).toMatchObject({
      required: false,
      kind: 'string',
    });
    expect(items[0]?.channel?.config.reply_to).toBe('support@example.test');
  });

  it('is kept by a PATCH that leaves it out, changed by one that sends it, deleted by remove', async () => {
    const kept = await patch(channelId, { config: { from_name: 'Acme' } });
    expect(kept.statusCode, kept.body).toBe(200);
    expect((await storedConfigOf(channelId)).reply_to).toBe('support@example.test');

    const changed = await patch(channelId, { config: { reply_to: 'team@example.test' } });
    expect(changed.statusCode, changed.body).toBe(200);
    expect((changed.json() as ChannelAnswer).channel.config.reply_to).toBe('team@example.test');

    const removed = await patch(channelId, { remove: ['reply_to'] });
    expect(removed.statusCode, removed.body).toBe(200);
    expect((removed.json() as ChannelAnswer).channel.config).not.toHaveProperty('reply_to');
    expect(await storedConfigOf(channelId)).not.toHaveProperty('reply_to');
  });

  it('refuses a value that is not one plain address with 400, changing nothing', async () => {
    const before = await storedConfigOf(channelId);
    for (const reply_to of [
      'Support <support@example.test>',
      'a@example.test, b@example.test',
      'support@example.test\r\nBcc: victim@example.test',
    ]) {
      const refused = await patch(channelId, { config: { reply_to } });
      expect(refused.statusCode, refused.body).toBe(400);
    }
    expect(await storedConfigOf(channelId)).toEqual(before);
  });
});
