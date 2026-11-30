/**
 * **The planted-credential canary** (S-31.1, acceptance 3; TD-039 decision 2's leak surfaces).
 *
 * A value `FAKE-canary-<random>` is pasted through the one door where a credential crosses the API,
 * along every path the door has:
 *
 *  1. a `403 integration_host_not_permitted` (a create naming a host nobody declared);
 *  2. a `400` (the value padded past the 4096-character bound);
 *  3. a **successful** save;
 *  4. a **failing** *Send test* on the fake channel, scripted to quote the password in its error
 *     (`notification/fake.ts`, divergence 1) — through a real `IntegrationActionExecutor` whose
 *     audit log writes `integration_actions` and `integration.action.failed` into `events`.
 *
 * Then the canary is looked for — and found **nowhere** — in every response body, every pino line
 * the app and the executor wrote (the request lifecycle and `apiErrorHandler`, production's), every
 * report the error-reporting hook (`reportingLogHook`, `error-reporting.ts`) received, and the
 * tables acceptance 3 names: `events`, `human_actions`, `command_idempotency`,
 * `integration_actions`, and `integrations.config` and `health`. It scans **those** tables, not every
 * table of the schema. It is found **only** by opening the channel's `secrets` row with the key.
 *
 * **Calibrated** (checklist item 3): the scanner is first shown a calibration value planted in a
 * log line at `error` and a string, and must find it in the lines, the reports and the string —
 * a scanner that cannot find a planted value proves nothing by not finding the canary. Each path
 * also asserts it ran (the status codes, a `failed` audit row, a failed event), so "found nowhere"
 * is never "nothing was written".
 */
import { randomBytes, randomUUID } from 'node:crypto';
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
  type errorReporting,
  eventing as eventingAdapters,
  integrations as integrationAdapters,
  secrets as secretAdapters,
} from '@platform/infrastructure';
import {
  FAKE_NOTIFICATION_CATALOGUE_ENTRY,
  fakeNotificationRegistration,
} from '@platform/integrations';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiErrorHandler } from '../../../apps/server/src/app.js';
import { everyProjectVisible } from '../../../apps/server/src/auth/visibility.test-fixture.js';
import { reportingLogHook } from '../../../apps/server/src/error-reporting.js';
import { asLoggerPort, createLogger } from '../../../apps/server/src/logging.js';
import { registerNotificationChannelRoutes } from '../../../apps/server/src/routes/notification-channels.js';
import { createMigratedDatabase, type MigratedDatabase } from '../support/migrated.js';
import { createTestPool } from '../support/postgres.js';

const SECRET_KEY = 'not-a-real-app-secret-key-s311-canary-00000';
/** The canary: obviously fake (BD-002), random per run, shaped past any provider pattern. */
const CANARY = `FAKE-canary-${randomBytes(12).toString('hex')}`;
/** The scanner's calibration value — planted on purpose, and must be found. */
const CALIBRATION = `FAKE-calibration-${randomBytes(12).toString('hex')}`;
/** The fake's second credential field; not the canary. */
const SIGNING = 'FAKE-s311-canary-signing-key-0000000';

const fromServer = createRequire(new URL('../../../apps/server/package.json', import.meta.url));
type FastifyInstance = Parameters<typeof registerNotificationChannelRoutes>[0];
const fastify = fromServer('fastify') as (options: object) => FastifyInstance;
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
let admin: string;
const lines: string[] = [];
const reports: errorReporting.ErrorReport[] = [];
const bodies: string[] = [];

/** Everything a report carries, as text: the message, the error's message and stack, the tags. */
const reportText = (report: errorReporting.ErrorReport): string =>
  JSON.stringify({
    message: report.message,
    error: report.error === null ? null : [report.error.message, report.error.stack],
    tags: report.tags,
  });

const send = async (request: {
  method: 'GET' | 'POST' | 'PATCH';
  url: string;
  headers?: Record<string, string>;
  payload?: object;
}) => {
  const response = await app.inject(request);
  bodies.push(response.body);
  return response;
};

/** Every table the acceptance names, as text, row by row. */
const tableText = async (statement: string): Promise<string> =>
  (await pool.query<{ row: string }>(statement)).rows.map((row) => row.row).join('\n');

beforeAll(async () => {
  database = await createMigratedDatabase('notification-canary');
  pool = createTestPool(database.connectionString, { max: 6 });
  eventing = eventingAdapters.createEventing({
    pool,
    connectionString: database.connectionString,
    config: { maxConcurrency: 1 },
  });
  admin =
    (
      await pool.query<{ id: string }>(
        "insert into users (email, name, role) values ('admin@example.test', 'Admin', 'admin') returning id",
      )
    ).rows[0]?.id ?? '';

  const reporter: errorReporting.ErrorReporter = {
    dsn: () => 'https://public@errors.example.invalid/1',
    configure: async () => {},
    report: (report) => {
      reports.push(report);
      return 'report-id';
    },
    flush: async () => true,
    close: async () => {},
  };
  const logger = createLogger({
    level: 'trace',
    format: 'json',
    role: 'canary',
    destination: {
      write: (line: string) => {
        lines.push(line);
      },
    },
    onError: reportingLogHook(reporter, () => ({})),
  });

  app = fastify({ loggerInstance: logger });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(apiErrorHandler);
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
    database: drizzle(pool, { schema: db.schema }) as never,
    visibleProjects: everyProjectVisible,
    secretKey: SECRET_KEY,
    integrationHosts: ['mail.example.test'],
    providers: [FAKE_NOTIFICATION_CATALOGUE_ENTRY],
    testing: {
      registrations: [fakeNotificationRegistration({ failure: 'throw' })],
      executor: createIntegrationActionExecutor({
        auditLog: integrationAdapters.createPostgresIntegrationAuditLog({
          unitOfWork: eventing.unitOfWork,
          ids: { next: () => randomUUID() as Id },
        }),
        egress: createIntegrationEgressPolicy(['mail.example.test']),
        // The process's pattern redactor knows nothing of this canary: only the channel's own
        // exact redactor, applied by the caller, can keep it out (TD-039 decision 2).
        redactor: noSecretsRedactor(),
        timer: createVirtualTimer({ autoAdvance: true }),
        clock: { now: () => new Date().toISOString() as never },
        logger: asLoggerPort(logger),
        rateLimits: { capacity: 10, refillPerSecond: 10, maxConcurrent: 2 },
      }),
      platformRedactor: noSecretsRedactor(),
    },
  });
  await app.ready();
}, 180_000);

afterAll(async () => {
  await app?.close();
  await eventing?.stop();
  await pool?.end();
  await database?.drop();
});

describe('the planted-credential canary (TD-039 decision 2)', () => {
  let channelId = '';

  it('calibrates: the scanner finds a value planted in a log line, a report and a string', () => {
    app.log.error({ err: new Error(`calibration ${CALIBRATION}`) }, 'calibration line');
    expect(lines.join('\n')).toContain(CALIBRATION);
    expect(reports.map(reportText).join('\n')).toContain(CALIBRATION);
    expect(JSON.stringify({ planted: CALIBRATION })).toContain(CALIBRATION);
  });

  it('pastes the canary through a 403, a 400, a successful save and a failing Send test', async () => {
    const refusedHost = await send({
      method: 'POST',
      url: '/api/org/notification-channels',
      headers: { 'idempotency-key': 'canary-host' },
      payload: {
        provider: 'fake-notification',
        config: { host: 'evil.example.test' },
        secrets: { password: CANARY, signing_key: SIGNING },
      },
    });
    expect(refusedHost.statusCode, refusedHost.body).toBe(403);
    expect((refusedHost.json() as { error: { code: string } }).error.code).toBe(
      'integration_host_not_permitted',
    );

    const tooLong = await send({
      method: 'POST',
      url: '/api/org/notification-channels',
      headers: { 'idempotency-key': 'canary-bound' },
      payload: {
        provider: 'fake-notification',
        config: { host: 'mail.example.test' },
        secrets: { password: `${CANARY}${'x'.repeat(4096)}`, signing_key: SIGNING },
      },
    });
    expect(tooLong.statusCode, tooLong.body).toBe(400);

    const saved = await send({
      method: 'POST',
      url: '/api/org/notification-channels',
      headers: { 'idempotency-key': 'canary-save' },
      payload: {
        provider: 'fake-notification',
        config: { host: 'mail.example.test' },
        secrets: { password: CANARY, signing_key: SIGNING },
      },
    });
    expect(saved.statusCode, saved.body).toBe(201);
    channelId = (saved.json() as { channel: { id: string } }).channel.id;

    const test = await send({
      method: 'POST',
      url: `/api/org/notification-channels/${channelId}/test`,
    });
    expect(test.statusCode, test.body).toBe(200);
    const verdict = test.json() as { ok: boolean; detail: string };
    expect(verdict.ok).toBe(false);
    // The provider's words survived — redacted, not dropped: the detail names the placeholder.
    expect(verdict.detail).toContain('535 authentication failed');
    expect(verdict.detail).toContain('[REDACTED');

    await send({ method: 'GET', url: '/api/org/notification-channels' });
  });

  it('finds the canary in no response, no log line, no report and no row', async () => {
    // Each surface was written to — the positive anchors — before it is searched.
    expect(bodies.length).toBeGreaterThanOrEqual(5);
    expect(lines.length).toBeGreaterThan(0);
    const failedCalls = await pool.query<{ count: number }>(
      "select count(*)::int as count from integration_actions where status = 'failed' and integration_id = $1",
      [channelId],
    );
    expect(failedCalls.rows[0]?.count).toBeGreaterThan(0);

    const surfaces: Record<string, string> = {
      'response bodies': bodies.join('\n'),
      'pino lines': lines.join('\n'),
      'error reports': reports.map(reportText).join('\n'),
      events: await tableText(
        "select concat_ws(' ', type, stream_type, payload::text, actor::text) as row from events",
      ),
      human_actions: await tableText('select params::text as row from human_actions'),
      command_idempotency: await tableText(
        "select concat_ws(' ', action, idempotency_key, body_digest) as row from command_idempotency",
      ),
      integration_actions: await tableText(
        "select concat_ws(' ', action, payload::text, result::text, error_code, error_message) as row from integration_actions",
      ),
      'integrations.config and health': await tableText(
        "select concat_ws(' ', config::text, health::text) as row from integrations",
      ),
    };
    expect(surfaces.events).toContain('integration.action.failed');
    expect(surfaces.human_actions).toContain('secret_fields_set');
    for (const [surface, text] of Object.entries(surfaces)) {
      expect(text.includes(CANARY), `the canary reached ${surface}`).toBe(false);
    }
  });

  it('is found only by opening the channel’s secrets row with the key', async () => {
    const key = secretAdapters.deriveSecretKey(SECRET_KEY);
    const { rows } = await pool.query<{ id: string; ciphertext: Buffer }>(
      `select s.id, s.ciphertext
         from secrets s join integrations i on s.id = any(i.secret_ids)
        where i.id = $1`,
      [channelId],
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.ciphertext.toString('latin1')).not.toContain(CANARY);
    }
    const opened = rows.map((row) => secretAdapters.openSecret(key, row.ciphertext, row.id));
    expect(opened.filter((plaintext) => plaintext.includes(CANARY))).toHaveLength(1);
  });
});
