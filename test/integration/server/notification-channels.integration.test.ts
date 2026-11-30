/**
 * Personal notification channels against a real PostgreSQL 18 (S-31.1, acceptance 1, 4 and 5) — the
 * routes in a bare Fastify over the production queries, as `platform_app`, against the fake channel's
 * catalogue entry (S-31.1 shipped no notification provider; the fake keeps the door provider-neutral).
 *
 * - **One live channel per provider**: a second create is `409 notification_channel_exists`; a
 *   retired channel frees its provider's name, so the kind is created again (BACKLOG 1680).
 * - **The keyed idempotency digest**: the same key and body is a replay that seals nothing; the same
 *   key with a different credential is `409 idempotency_key_reused`; the stored digest is not
 *   `configHashOf` of the plain body.
 * - **Omit = keep**: a PATCH without a credential field keeps its `secrets` row; a PATCH with one
 *   replaces the row in the same transaction and the old row is gone; an empty value is 400.
 * - **DELETE retires**: the secrets are deleted and the row is kept, renamed so the kind can return.
 * - **Every read answers `{set, updated_at}`** per credential field, never a value.
 */
import { createRequire } from 'node:module';
import { db, secrets as secretAdapters } from '@platform/infrastructure';
import { FAKE_NOTIFICATION_CATALOGUE_ENTRY } from '@platform/integrations';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { everyProjectVisible } from '../../../apps/server/src/auth/visibility.test-fixture.js';
import { toApiError } from '../../../apps/server/src/errors.js';
import { configHashOf } from '../../../apps/server/src/routes/idempotency.js';
import { registerNotificationChannelRoutes } from '../../../apps/server/src/routes/notification-channels.js';
import { createMigratedDatabase, type MigratedDatabase } from '../support/migrated.js';
import { createTestPool } from '../support/postgres.js';

const SECRET_KEY = 'not-a-real-app-secret-key-s311-channels-0000';
/** Obviously fake (BD-002), shaped past any provider's token pattern (standing rule 93). */
const FIRST = 'FAKE-s311-first-password-0000000000';
const SECOND = 'FAKE-s311-second-password-000000000';
const SIGNING = 'FAKE-s311-signing-key-00000000000000';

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
let admin: string;

interface ChannelAnswer {
  readonly channel: {
    readonly id: string;
    readonly config: Record<string, unknown>;
    readonly secrets: Record<string, { set: boolean; updated_at: string | null }>;
    readonly retired_at: string | null;
  };
  readonly performed: boolean;
}

const create = (key: string, password: string, host = 'mail.example.test') =>
  app.inject({
    method: 'POST',
    url: '/api/org/notification-channels',
    headers: { 'idempotency-key': key },
    payload: {
      provider: 'fake-notification',
      config: { host },
      secrets: { password, signing_key: SIGNING },
    },
  });

const patch = (channelId: string, payload: object, key?: string) =>
  app.inject({
    method: 'PATCH',
    url: `/api/org/notification-channels/${channelId}`,
    ...(key === undefined ? {} : { headers: { 'idempotency-key': key } }),
    payload,
  });

/** Each sealed row's id by the field it holds, read with the key (the test's privilege, not a route's). */
const rowsByField = async (channelId: string): Promise<Record<string, string>> => {
  const key = secretAdapters.deriveSecretKey(SECRET_KEY);
  const { rows } = await pool.query<{ id: string; ciphertext: Buffer }>(
    'select id, ciphertext from secrets where id = any($1::uuid[])',
    [await secretIdsOf(channelId)],
  );
  return Object.fromEntries(
    rows.map((row) => [
      (JSON.parse(secretAdapters.openSecret(key, row.ciphertext, row.id)) as { field: string })
        .field,
      row.id,
    ]),
  );
};

const codeOf = (response: { json: () => unknown }): string =>
  (response.json() as { error: { code: string } }).error.code;

const secretIdsOf = async (channelId: string): Promise<string[]> =>
  (
    await pool.query<{ secret_ids: string[] }>(
      'select secret_ids from integrations where id = $1',
      [channelId],
    )
  ).rows[0]?.secret_ids ?? [];

const secretRowsOf = async (ids: readonly string[]): Promise<number> =>
  (
    await pool.query<{ count: number }>(
      'select count(*)::int as count from secrets where id = any($1::uuid[])',
      [ids],
    )
  ).rows[0]?.count ?? -1;

beforeAll(async () => {
  database = await createMigratedDatabase('notification-channels');
  pool = createTestPool(database.connectionString, { options: '-c role=platform_app', max: 6 });
  const drizzled = drizzle(pool, { schema: db.schema });
  admin =
    (
      await pool.query<{ id: string }>(
        "insert into users (email, name, role) values ('admin@example.test', 'Admin', 'admin') returning id",
      )
    ).rows[0]?.id ?? '';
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
    integrationHosts: ['mail.example.test', 'smtp.example.test'],
    providers: [FAKE_NOTIFICATION_CATALOGUE_ENTRY],
    testing: null,
  });
  await app.ready();
}, 180_000);

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await database?.drop();
});

describe('notification channels, stored', () => {
  let channelId = '';

  it('creates one channel per provider; a second is 409, a replay seals nothing', async () => {
    const first = await create('s311-create', FIRST);
    expect(first.statusCode, first.body).toBe(201);
    const answer = first.json() as ChannelAnswer;
    channelId = answer.channel.id;
    expect(answer.performed).toBe(true);
    expect(answer.channel.secrets.password?.set).toBe(true);
    expect(answer.channel.secrets.password?.updated_at).not.toBeNull();
    expect(first.body).not.toContain(FIRST);
    const sealed = await secretIdsOf(channelId);
    expect(sealed).toHaveLength(2);

    // The same key and body: a replay — 200, performed false, nothing sealed again.
    const replay = await create('s311-create', FIRST);
    expect(replay.statusCode, replay.body).toBe(200);
    expect((replay.json() as ChannelAnswer).performed).toBe(false);
    expect(await secretIdsOf(channelId)).toEqual(sealed);

    // The same key with a different credential: refused through the keyed digest.
    const reused = await create('s311-create', SECOND);
    expect(reused.statusCode, reused.body).toBe(409);
    expect(codeOf(reused)).toBe('idempotency_key_reused');

    // A second channel of the provider under a new key: refused, never a second row.
    const second = await create('s311-second', SECOND);
    expect(second.statusCode, second.body).toBe(409);
    expect(codeOf(second)).toBe('notification_channel_exists');
    const { rows } = await pool.query<{ count: number }>(
      "select count(*)::int as count from integrations where type = 'notification'",
    );
    expect(rows[0]?.count).toBe(1);
  });

  it('stores a keyed digest, never configHashOf of the plain body', async () => {
    const { rows } = await pool.query<{ body_digest: string }>(
      `select body_digest from command_idempotency
        where action = 'notification_channel.create' and idempotency_key = 's311-create'`,
    );
    expect(rows).toHaveLength(1);
    const plain = configHashOf({
      provider: 'fake-notification',
      config: { host: 'mail.example.test' },
      secrets: { password: FIRST, signing_key: SIGNING },
    });
    expect(rows[0]?.body_digest).toMatch(/^[0-9a-f]{32}$/);
    expect(rows[0]?.body_digest).not.toBe(plain);
  });

  it('keeps a credential a PATCH leaves out, and replaces only the one it sends', async () => {
    const before = await rowsByField(channelId);
    expect(Object.keys(before).sort()).toEqual(['password', 'signing_key']);
    const keep = await patch(channelId, { config: { host: 'smtp.example.test' } });
    expect(keep.statusCode, keep.body).toBe(200);
    expect((keep.json() as ChannelAnswer).channel.config).toEqual({ host: 'smtp.example.test' });
    expect(await rowsByField(channelId)).toEqual(before);

    // Rotate one field: its row is replaced and deleted, the other field's row is untouched.
    const rotate = await patch(channelId, { secrets: { password: SECOND } });
    expect(rotate.statusCode, rotate.body).toBe(200);
    expect(rotate.body).not.toContain(SECOND);
    const after = await rowsByField(channelId);
    expect(after.signing_key).toBe(before.signing_key);
    expect(after.password).not.toBe(before.password);
    expect(await secretRowsOf([before.password as string])).toBe(0);
    expect(await secretRowsOf(Object.values(after))).toBe(2);
  });

  it('honours an Idempotency-Key on PATCH through the keyed digest', async () => {
    const before = await rowsByField(channelId);
    const first = await patch(channelId, { secrets: { password: FIRST } }, 's311-patch');
    expect(first.statusCode, first.body).toBe(200);
    expect((first.json() as ChannelAnswer).performed).toBe(true);
    const sealed = await rowsByField(channelId);
    expect(sealed.password).not.toBe(before.password);

    // The same key and body: a replay that seals nothing.
    const replay = await patch(channelId, { secrets: { password: FIRST } }, 's311-patch');
    expect(replay.statusCode, replay.body).toBe(200);
    expect((replay.json() as ChannelAnswer).performed).toBe(false);
    expect(await rowsByField(channelId)).toEqual(sealed);

    // The same key with a different credential: refused, nothing sealed.
    const reused = await patch(channelId, { secrets: { password: SECOND } }, 's311-patch');
    expect(reused.statusCode, reused.body).toBe(409);
    expect(codeOf(reused)).toBe('idempotency_key_reused');
    expect(await rowsByField(channelId)).toEqual(sealed);

    // The stored digest is the keyed one, never configHashOf of the plain body.
    const { rows } = await pool.query<{ body_digest: string }>(
      `select body_digest from command_idempotency
        where action = 'notification_channel.write' and idempotency_key = 's311-patch'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body_digest).not.toBe(
      configHashOf({ channel_id: channelId, secrets: { password: FIRST } }),
    );
  });

  it('refuses a PATCH to a host nobody declared with 403, sealing nothing', async () => {
    const before = await rowsByField(channelId);
    const refused = await patch(channelId, {
      config: { host: 'evil.example.test' },
      secrets: { password: SECOND },
    });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(codeOf(refused)).toBe('integration_host_not_permitted');
    expect(await rowsByField(channelId)).toEqual(before);
    const { rows } = await pool.query<{ host: string }>(
      "select config ->> 'host' as host from integrations where id = $1",
      [channelId],
    );
    expect(rows[0]?.host).toBe('smtp.example.test');
  });

  it('refuses an empty credential value with 400 and changes nothing', async () => {
    const before = await secretIdsOf(channelId);
    const empty = await patch(channelId, { secrets: { password: '' } });
    expect(empty.statusCode, empty.body).toBe(400);
    expect(await secretIdsOf(channelId)).toEqual(before);
  });

  it('answers {set, updated_at} per field on GET, never a value', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/org/notification-channels' });
    expect(response.statusCode, response.body).toBe(200);
    const items = (
      response.json() as {
        items: { id: string; channel: ChannelAnswer['channel'] | null }[];
      }
    ).items;
    expect(items.map((item) => item.id)).toEqual(['fake-notification']);
    const states = items[0]?.channel?.secrets;
    expect(Object.keys(states ?? {})).toEqual(['password', 'signing_key']);
    expect(states?.password?.set).toBe(true);
    expect(typeof states?.password?.updated_at).toBe('string');
    expect(response.body).not.toContain(FIRST);
    expect(response.body).not.toContain(SECOND);
  });

  it('retires on DELETE: the secrets are deleted, the row is kept, and the kind can be set up again', async () => {
    const before = await secretIdsOf(channelId);
    const retired = await app.inject({
      method: 'DELETE',
      url: `/api/org/notification-channels/${channelId}`,
    });
    expect(retired.statusCode, retired.body).toBe(200);
    const answer = retired.json() as ChannelAnswer & { destroyed_secrets: number };
    expect(answer.destroyed_secrets).toBe(2);
    expect(answer.channel.retired_at).not.toBeNull();
    expect(answer.channel.secrets.password?.set).toBe(false);
    expect(await secretRowsOf(before)).toBe(0);
    const { rows } = await pool.query<{ count: number }>(
      'select count(*)::int as count from integrations where id = $1',
      [channelId],
    );
    expect(rows[0]?.count).toBe(1);

    // The retired row keeps its id for the audit and frees its provider's name.
    const retiredRow = await pool.query<{ name: string; retired: boolean }>(
      'select name, retired_at is not null as retired from integrations where id = $1',
      [channelId],
    );
    expect(retiredRow.rows[0]).toEqual({
      name: `fake-notification:retired:${channelId}`,
      retired: true,
    });
    // GET shows no live channel for the provider…
    const listed = await app.inject({ method: 'GET', url: '/api/org/notification-channels' });
    expect(
      (listed.json() as { items: { channel: unknown }[] }).items.map((item) => item.channel),
    ).toEqual([null]);

    // …and the kind is set up again: a new row, new credentials, the retired one untouched.
    const again = await create('s311-after-retire', FIRST);
    expect(again.statusCode, again.body).toBe(201);
    const fresh = (again.json() as ChannelAnswer).channel;
    expect(fresh.id).not.toBe(channelId);
    expect(fresh.secrets.password?.set).toBe(true);
    const { rows: kinds } = await pool.query<{ live: number; retired: number }>(
      `select count(*) filter (where retired_at is null)::int as live,
              count(*) filter (where retired_at is not null)::int as retired
         from integrations where type = 'notification'`,
    );
    expect(kinds[0]).toEqual({ live: 1, retired: 1 });

    // A third, while the new one is live: still one live channel per provider.
    const third = await create('s311-third', SECOND);
    expect(third.statusCode, third.body).toBe(409);
    expect(codeOf(third)).toBe('notification_channel_exists');
  });
});
