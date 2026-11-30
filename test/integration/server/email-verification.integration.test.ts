/**
 * *Verify your email* and the administrator's *Send test*, against a real PostgreSQL 18 and a real
 * Better Auth (S-31.2 acceptance 3 and 4, BACKLOG 1679, TD-039 decisions 4 and 8).
 *
 * This is also the **measurement** of `docs/TODO.md`'s Better Auth item: the pinned version's
 * `sendVerificationEmail`, triggered by a signed-in person in-process (`auth.api`), delivered over
 * the platform's own channel, and its link — Better Auth's `GET /api/auth/verify-email` — setting
 * `users.email_verified`. The channel is the fake (it records what it delivered, so the link is
 * read out of the very message a person would receive); the SMTP wire itself is
 * `test/contract/integrations/smtp.contract.test.ts`.
 *
 * - Better Auth's own `POST /api/auth/send-verification-email` is refused at the mount, with or
 *   without a session — its session-less branch mails any unverified address it is given.
 * - An unverified person's ask sends **one** email to their own address through the executor: one
 *   `integration_actions` row naming the purpose, never the link; one `human_actions` row.
 * - Opening the link verifies the address; a change of address (the admin plugin's `update-user`,
 *   the one writer of `users.email`) clears it again.
 * - A second ask inside a minute is `429` with `Retry-After`, and sends nothing.
 * - The administrator's *Send test* delivers to their own verified address — one mutating
 *   `integration_actions` row — and an unverified administrator is told to verify first.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  createIntegrationActionExecutor,
  createIntegrationEgressPolicy,
  createVirtualTimer,
  noSecretsRedactor,
} from '@platform/application';
import type { Id } from '@platform/contracts';
import {
  db,
  eventing as eventingAdapters,
  integrations as integrationAdapters,
} from '@platform/infrastructure';
import {
  FAKE_NOTIFICATION_CATALOGUE_ENTRY,
  FAKE_NOTIFICATION_PROVIDER,
  type FakeNotificationChannel,
  fakeNotificationRegistration,
  type ProviderRegistration,
} from '@platform/integrations';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiErrorHandler } from '../../../apps/server/src/app.js';
import { createAuth } from '../../../apps/server/src/auth/better-auth.js';
import { authPlugin } from '../../../apps/server/src/auth/plugin.js';
import { everyProjectVisible } from '../../../apps/server/src/auth/visibility.test-fixture.js';
import { loadServerConfig } from '../../../apps/server/src/config.js';
import { createPlatformEmail } from '../../../apps/server/src/notification-email.js';
import {
  emailVerificationCommands,
  registerMeEmailRoutes,
} from '../../../apps/server/src/routes/me-email.js';
import { registerNotificationChannelRoutes } from '../../../apps/server/src/routes/notification-channels.js';
import { createMigratedDatabase, type MigratedDatabase } from '../support/migrated.js';
import { createTestPool } from '../support/postgres.js';

const SECRET_KEY = 'not-a-real-app-secret-key-s312-verify-0000000';
const BASE_URL = 'http://localhost:8080';
const ORIGIN_HEADERS = { origin: BASE_URL, 'x-requested-with': 'XMLHttpRequest' } as const;
/** Obviously fake (BD-002), shaped past any provider's token pattern (standing rule 93). */
const CHANNEL_PASSWORD = 'FAKE-s312-channel-password-000000';
const USER_PASSWORD = 'FAKE-s312-user-password-0000';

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
let eventing: ReturnType<typeof eventingAdapters.createEventing>;
let app: FastifyInstance;
let auth: ReturnType<typeof createAuth>;
let channelId = '';
/** Every channel adapter the routes built, so a test reads what was delivered. */
const built: FakeNotificationChannel[] = [];

const delivered = () => built.flatMap((channel) => channel.delivered());

const userIdOf = async (email: string): Promise<string> =>
  (await pool.query<{ id: string }>('select id from users where email = $1', [email])).rows[0]
    ?.id ?? '';

const verifiedOf = async (id: string): Promise<boolean | undefined> =>
  (await pool.query<{ v: boolean }>('select email_verified as v from users where id = $1', [id]))
    .rows[0]?.v;

const signUp = async (email: string, name: string): Promise<string> => {
  const result = await auth.api.signUpEmail({ body: { email, password: USER_PASSWORD, name } });
  return result.user.id;
};

/** Signs in through the mounted Better Auth and answers the `Cookie` header to send back. */
const signIn = async (email: string): Promise<string> => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-in/email',
    headers: { 'content-type': 'application/json', ...ORIGIN_HEADERS },
    payload: JSON.stringify({ email, password: USER_PASSWORD }),
  });
  expect(response.statusCode, response.body).toBe(200);
  const cookies = response.headers['set-cookie'];
  const list = Array.isArray(cookies) ? cookies : cookies === undefined ? [] : [cookies];
  return list.map((cookie) => cookie.split(';')[0]).join('; ');
};

const codeOf = (response: { json: () => unknown }): string =>
  (response.json() as { error?: { code?: string } }).error?.code ?? '';

const ask = (cookie: string) =>
  app.inject({
    method: 'POST',
    url: '/api/me/email-verification',
    headers: { cookie, ...ORIGIN_HEADERS },
    payload: {},
  });

const actionsOf = async (purpose: string) =>
  (
    await pool.query<{ action: string; payload: unknown; result: unknown; status: string }>(
      `select action, payload, result, status from integration_actions
        where integration_id = $1 and payload->>'purpose' = $2 order by created_at`,
      [channelId, purpose],
    )
  ).rows;

beforeAll(async () => {
  database = await createMigratedDatabase('email-verification');
  pool = createTestPool(database.connectionString, { max: 8 });
  eventing = eventingAdapters.createEventing({
    pool,
    connectionString: database.connectionString,
    config: { maxConcurrency: 1 },
  });
  const drizzled = drizzle(pool, { schema: db.schema });
  const config = {
    ...loadServerConfig({
      DATABASE_URL: database.connectionString,
      APP_SECRET_KEY: SECRET_KEY,
      APP_BASE_URL: BASE_URL,
    }),
    allowSignUp: true,
  };
  const fake = fakeNotificationRegistration({ adminTest: 'send_to_self' });
  const recording: ProviderRegistration<'notification'> = {
    ...fake,
    create: (input) => {
      const channel = fake.create(input) as FakeNotificationChannel;
      built.push(channel);
      return channel;
    },
  };
  const testing = {
    registrations: [recording],
    executor: createIntegrationActionExecutor({
      auditLog: integrationAdapters.createPostgresIntegrationAuditLog({
        unitOfWork: eventing.unitOfWork,
        ids: { next: () => randomUUID() as Id },
      }),
      egress: createIntegrationEgressPolicy(['mail.example.test']),
      redactor: noSecretsRedactor(),
      timer: createVirtualTimer({ autoAdvance: true }),
      clock: { now: () => new Date().toISOString() as never },
      rateLimits: { capacity: 20, refillPerSecond: 20, maxConcurrent: 2 },
    }),
    platformRedactor: noSecretsRedactor(),
  };
  const email = createPlatformEmail({
    database: drizzled as never,
    secretKey: SECRET_KEY,
    baseUrl: BASE_URL,
    testing,
    provider: FAKE_NOTIFICATION_PROVIDER,
  });
  auth = createAuth({
    pool,
    config,
    sendVerificationEmail: async (input) => email.sendVerification(input),
  });

  const admin = await signUp('admin@example.test', 'Admin');
  await pool.query("update users set role = 'admin', email_verified = true where id = $1", [admin]);
  await signUp('person@example.test', 'Person');
  await signUp('second@example.test', 'Second');

  app = fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(apiErrorHandler);
  await app.register(authPlugin, {
    auth,
    database: drizzled as never,
    baseUrl: BASE_URL,
    trustProxy: false,
  });
  await registerMeEmailRoutes(app, {
    database: drizzled as never,
    commands: emailVerificationCommands({ auth, email }),
  });
  await registerNotificationChannelRoutes(app, {
    database: drizzled as never,
    visibleProjects: everyProjectVisible,
    secretKey: SECRET_KEY,
    integrationHosts: ['mail.example.test'],
    providers: [FAKE_NOTIFICATION_CATALOGUE_ENTRY],
    testing,
  });
  await app.ready();
}, 180_000);

afterAll(async () => {
  await app?.close();
  await eventing?.stop();
  await pool?.end();
  await database?.drop();
});

describe('Verify your email (S-31.2)', () => {
  it('refuses Better Auth’s own send endpoint at the mount, with or without a session', async () => {
    const anonymous = await app.inject({
      method: 'POST',
      url: '/api/auth/send-verification-email',
      headers: { 'content-type': 'application/json', ...ORIGIN_HEADERS },
      payload: JSON.stringify({ email: 'person@example.test' }),
    });
    expect(`${anonymous.statusCode} ${codeOf(anonymous)}`).toBe('404 not_found');
    const cookie = await signIn('person@example.test');
    const signedIn = await app.inject({
      method: 'POST',
      url: '/api/auth/send-verification-email',
      headers: { 'content-type': 'application/json', cookie, ...ORIGIN_HEADERS },
      payload: JSON.stringify({ email: 'person@example.test' }),
    });
    expect(signedIn.statusCode).toBe(404);
    expect(delivered()).toEqual([]);
  });

  it('sends nothing when Better Auth’s session-less branch is reached past the mount', async () => {
    // Straight to the handler, as a path spelling the mount missed would arrive: the hook sends
    // only inside `POST /api/me/email-verification`'s own ask (`withVerificationAsk`).
    await auth.handler(
      new Request(`${BASE_URL}/api/auth/send-verification-email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE_URL },
        body: JSON.stringify({ email: 'second@example.test' }),
      }),
    );
    expect(delivered()).toEqual([]);
  });

  it('answers that no email channel is set up before an administrator sets one', async () => {
    const response = await ask(await signIn('person@example.test'));
    expect(`${response.statusCode} ${codeOf(response)}`).toBe('409 email_channel_not_configured');
    expect(delivered()).toEqual([]);
  });

  it('sets up the channel (the administrator pastes its credential once)', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/org/notification-channels',
      headers: {
        cookie: await signIn('admin@example.test'),
        'idempotency-key': 's312-channel',
        ...ORIGIN_HEADERS,
      },
      payload: {
        provider: FAKE_NOTIFICATION_PROVIDER,
        config: { host: 'mail.example.test' },
        secrets: { password: CHANNEL_PASSWORD, signing_key: 'FAKE-s312-signing-key-000000000' },
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    channelId = (response.json() as { channel: { id: string } }).channel.id;
  });

  it('sends one link to the person’s own address, and the link verifies it', async () => {
    const person = await userIdOf('person@example.test');
    expect(await verifiedOf(person)).toBe(false);
    const response = await ask(await signIn('person@example.test'));
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ email: 'person@example.test', expires_in_seconds: 3600 });

    const messages = delivered().filter((message) => message.recipient === 'person@example.test');
    expect(messages).toHaveLength(1);
    const link = messages[0]?.text.match(
      /http:\/\/localhost:8080\/api\/auth\/verify-email\?\S+/,
    )?.[0];
    expect(link, messages[0]?.text).toBeDefined();
    // The link is in the person's mailbox and nowhere the platform keeps.
    expect(response.body).not.toContain('verify-email');
    const rows = await actionsOf('email_verification');
    expect(rows.map((row) => `${row.action} ${row.status}`)).toEqual(['send_notification ok']);
    const token = new URL(link as string).searchParams.get('token') as string;
    expect(JSON.stringify(rows)).not.toContain(token);
    const asked = await pool.query<{ count: number }>(
      "select count(*)::int as count from human_actions where action = 'email_verification.send' and user_id = $1",
      [person],
    );
    expect(asked.rows[0]?.count).toBe(1);

    // The person opens it: Better Auth checks the token and sets the flag.
    const url = new URL(link as string);
    const opened = await app.inject({ method: 'GET', url: `${url.pathname}${url.search}` });
    expect([200, 302], opened.body).toContain(opened.statusCode);
    expect(await verifiedOf(person)).toBe(true);

    // Verified, there is nothing more to send.
    const again = await ask(await signIn('person@example.test'));
    expect(`${again.statusCode} ${codeOf(again)}`).toBe('409 email_already_verified');
  });

  it('clears the verification when an administrator changes the address', async () => {
    const person = await userIdOf('person@example.test');
    expect(await verifiedOf(person)).toBe(true);
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/admin/update-user',
      headers: {
        'content-type': 'application/json',
        cookie: await signIn('admin@example.test'),
        ...ORIGIN_HEADERS,
      },
      payload: JSON.stringify({ userId: person, data: { email: 'moved@example.test' } }),
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(await verifiedOf(person)).toBe(false);
    // The other direction: an update that writes no address leaves the flag alone.
    const admin = await userIdOf('admin@example.test');
    await (await auth.$context).internalAdapter.updateUser(admin, { name: 'Admin Renamed' });
    expect(await verifiedOf(admin)).toBe(true);
  });

  it('refuses a second ask inside a minute with Retry-After, and sends nothing more', async () => {
    const cookie = await signIn('second@example.test');
    const first = await ask(cookie);
    expect(first.statusCode, first.body).toBe(200);
    const before = delivered().length;
    const second = await ask(cookie);
    expect(`${second.statusCode} ${codeOf(second)}`).toBe('429 email_verification_rate_limited');
    expect(Number(second.headers['retry-after'])).toBeGreaterThan(0);
    expect(delivered().length).toBe(before);
  });
});

describe('the administrator’s Send test on an email channel (S-31.2)', () => {
  it('delivers a test message to the administrator’s own verified address, through the executor', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/api/org/notification-channels/${channelId}/test`,
      headers: { cookie: await signIn('admin@example.test'), ...ORIGIN_HEADERS },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect((response.json() as { ok: boolean }).ok).toBe(true);
    const messages = delivered().filter((message) => message.recipient === 'admin@example.test');
    expect(messages.map((message) => message.subject)).toEqual(['Test message from Agentic']);
    const rows = await actionsOf('channel_test');
    expect(rows.map((row) => `${row.action} ${row.status}`)).toEqual(['send_notification ok']);
    expect(JSON.stringify(rows)).not.toContain(CHANNEL_PASSWORD);
  });

  it('tells an unverified administrator to verify their own address first, sending nothing', async () => {
    const admin = await userIdOf('admin@example.test');
    await pool.query('update users set email_verified = false where id = $1', [admin]);
    const before = delivered().length;
    const response = await app.inject({
      method: 'POST',
      url: `/api/org/notification-channels/${channelId}/test`,
      headers: { cookie: await signIn('admin@example.test'), ...ORIGIN_HEADERS },
    });
    expect(`${response.statusCode} ${codeOf(response)}`).toBe(
      '409 notification_test_address_unverified',
    );
    expect(response.body).toContain('Verify your email');
    expect(delivered().length).toBe(before);
    expect(await actionsOf('channel_test')).toHaveLength(1);
  });
});
