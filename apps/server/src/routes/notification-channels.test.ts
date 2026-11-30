/**
 * The notification channels' door at the route tier (S-31.1, acceptance 2 and 4) — with **no
 * database**: every case here is decided before a statement runs, so a route that reached one would
 * fail with a TypeError rather than pass.
 *
 * - A member is refused `403` on all six routes (admin-only, `integration.write`), and an anonymous
 *   caller `401` — both before the body is validated.
 * - `GET /api/integrations` never lists a `notification` row, and `POST /api/integrations` refuses
 *   the type by name (TD-039 decision 1: the channel's door is its own).
 * - The binding writer refuses a channel (`integration_not_bindable`).
 * - The idempotency digest over a pasted credential is **keyed**: it differs from `configHashOf` of
 *   the plain body, changes with the value, and is not the unkeyed SHA-256 of it (acceptance 4).
 *
 * The database half — the 409 for a second channel, the replay and the reused key, omit = keep —
 * is `test/integration/server/notification-channels.integration.test.ts`.
 */
import { createHash } from 'node:crypto';
import { allowAnyIntegrationHost } from '@platform/application';
import type { UserRole } from '@platform/contracts';
import { findShippedProvider, type ProviderCatalogueEntry } from '@platform/integrations';
import { type FastifyInstance, fastify } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it } from 'vitest';
import { everyProjectVisible } from '../auth/visibility.test-fixture.js';
import { toApiError } from '../errors.js';
import type { IntegrationRow } from '../queries/integration-queries.js';
import {
  assertBindingItemsWritable,
  assertNoNotificationChannel,
} from '../queries/onboarding-queries.js';
import { configHashOf, idempotencySecretKey, keyedSecretValues } from './idempotency.js';
import { registerIntegrationRoutes } from './integrations.js';
import { registerNotificationChannelRoutes } from './notification-channels.js';
import { registerOnboardingRoutes } from './onboarding.js';

const USER = '00000000-0000-4000-8000-0000003101d1';
const CHANNEL = '00000000-0000-4000-8000-0000003101c1';
const GIT = '00000000-0000-4000-8000-0000003101c2';
const PROJECT = '00000000-0000-4000-8000-0000003101a1';
const SECRET_KEY = 'not-a-real-app-secret-key-s311-00000000000';
/** Obviously fake (BD-002), shaped past any provider's token pattern (standing rule 93). */
const PASSWORD = 'FAKE-s311-route-password-000000000';

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

const row = (id: string, type: IntegrationRow['type'], provider: string): IntegrationRow => ({
  id,
  type,
  provider,
  name: provider,
  config: {},
  health: {},
  retiredAt: null,
});

const build = async (role: UserRole | null) => {
  const listed: IntegrationRow[][] = [];
  const instance = fastify();
  instance.setValidatorCompiler(validatorCompiler);
  instance.setSerializerCompiler(serializerCompiler);
  instance.setErrorHandler(async (error, _request, reply) => {
    const mapped = toApiError(error, 'test-request');
    return reply.status(mapped.statusCode).send(mapped.body);
  });
  if (role !== null) {
    instance.addHook('onRequest', async (request) => {
      request.actor = {
        userId: USER,
        email: 'person@example.test',
        name: 'Person',
        role,
        sessionId: 'session-1',
      };
    });
  }
  await registerNotificationChannelRoutes(instance, {
    database: {} as never,
    visibleProjects: everyProjectVisible,
    secretKey: SECRET_KEY,
    integrationHosts: [],
    providers: [],
    testing: null,
  });
  await registerIntegrationRoutes(instance, {
    database: {} as never,
    visibleProjects: everyProjectVisible,
    baseUrl: 'https://agentic.example.test',
    organisationCredentials: null,
    lists: {
      rows: async () => [
        row(CHANNEL, 'notification', 'fake-notification'),
        row(GIT, 'git', 'gitlab'),
      ],
      summaries: async (rows) => {
        listed.push([...rows]);
        return [];
      },
    },
  });
  await registerOnboardingRoutes(instance, {
    database: {} as never,
    visibleProjects: everyProjectVisible,
    secretKey: SECRET_KEY,
    onboarding: null,
  });
  await instance.ready();
  app = instance;
  return { instance, listed };
};

const ROUTES = [
  ['GET', '/api/org/notification-channels'],
  ['POST', '/api/org/notification-channels'],
  ['PATCH', `/api/org/notification-channels/${CHANNEL}`],
  ['DELETE', `/api/org/notification-channels/${CHANNEL}`],
  ['POST', `/api/org/notification-channels/${CHANNEL}/test`],
  ['GET', '/api/org/notification-channels/setup-guides/fake-notification'],
] as const;

describe('the notification channel routes are an administrator’s', () => {
  it('refuses a member 403 on every route, before the body is validated', async () => {
    const { instance } = await build('member');
    for (const [method, url] of ROUTES) {
      const response = await instance.inject({ method, url });
      const code = (response.json() as { error?: { code?: string } }).error?.code;
      expect(`${method} ${url} ${response.statusCode} ${code}`).toBe(
        `${method} ${url} 403 forbidden`,
      );
    }
  });

  it('refuses a maintainer too: integration.write is the admin’s', async () => {
    const { instance } = await build('maintainer');
    const response = await instance.inject({
      method: 'GET',
      url: '/api/org/notification-channels',
    });
    expect(response.statusCode).toBe(403);
  });

  it('refuses an anonymous caller 401 on every route — the control', async () => {
    const { instance } = await build(null);
    for (const [method, url] of ROUTES) {
      const response = await instance.inject({ method, url });
      expect(`${method} ${url} ${response.statusCode}`).toBe(`${method} ${url} 401`);
    }
  });
});

describe('the old integration door never serves a notification channel (TD-039 decision 1)', () => {
  it('leaves a notification row out of GET /api/integrations and keeps every other row', async () => {
    const { instance, listed } = await build('admin');
    const response = await instance.inject({ method: 'GET', url: '/api/integrations' });
    expect(response.statusCode, response.body).toBe(200);
    // The positive half: the git row reached the projection, so the filter is not "drop all".
    expect(listed.map((rows) => rows.map((each) => each.id))).toEqual([[GIT]]);
  });

  it('refuses a notification create at POST /api/integrations by name', async () => {
    const { instance } = await build('admin');
    const response = await instance.inject({
      method: 'POST',
      url: '/api/integrations',
      headers: { 'idempotency-key': 's311-old-door' },
      payload: {
        type: 'notification',
        provider: 'fake-notification',
        name: 'fake-notification',
        config: {},
        secret_refs: { password: 'SOME_ENV' },
      },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'notification_channel_not_here',
    );
  });

  it('refuses to bind a notification channel, and binds an ordinary account — the control', async () => {
    const known = [
      { ...row(CHANNEL, 'notification', 'fake-notification'), config: {} },
      { ...row(GIT, 'git', 'gitlab'), config: {} },
    ];
    await expect(
      assertBindingItemsWritable(
        {} as never,
        PROJECT,
        [{ integrationId: CHANNEL }],
        known,
        allowAnyIntegrationHost(),
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: 'integration_not_bindable' });
    expect(() => {
      assertNoNotificationChannel([{ integrationId: GIT }], known);
    }).not.toThrow();
  });
});

describe('the idempotency digest over a pasted credential is keyed (TD-039 decision 2)', () => {
  const key = idempotencySecretKey(SECRET_KEY);
  const body = (password: string) => ({
    provider: 'fake-notification',
    config: { host: 'mail.example.test' },
    secrets: { password },
  });
  const keyedDigest = (password: string, digestKey = key) =>
    configHashOf({ ...body(password), secrets: keyedSecretValues(digestKey, { password }) });

  it('differs from configHashOf of the plain body', () => {
    expect(keyedDigest(PASSWORD)).not.toBe(configHashOf(body(PASSWORD)));
  });

  it('is stable for one value and changes with the value, so a changed secret is not a replay', () => {
    expect(keyedDigest(PASSWORD)).toBe(keyedDigest(PASSWORD));
    expect(keyedDigest(PASSWORD)).not.toBe(keyedDigest(`${PASSWORD}-changed`));
  });

  it('carries no unkeyed hash of the value and depends on the server key', () => {
    const keyed = keyedSecretValues(key, { password: PASSWORD }).password ?? '';
    expect(keyed).not.toContain(PASSWORD);
    expect(keyed).not.toContain(createHash('sha256').update(PASSWORD).digest('hex'));
    const other = keyedSecretValues(idempotencySecretKey(`${SECRET_KEY}-other`), {
      password: PASSWORD,
    }).password;
    expect(keyed).not.toBe(other);
    expect(keyedDigest(PASSWORD)).not.toBe(
      keyedDigest(PASSWORD, idempotencySecretKey(`${SECRET_KEY}-other`)),
    );
  });
});

/**
 * S-31.4: a provider's server-owned keys and its save check are decided before anything is read —
 * with no database, as everything above. `slack-dm`'s `team_id` is the save check's answer.
 */
describe('a provider with a save check (S-31.4)', () => {
  const slackDm = findShippedProvider('slack-dm') as ProviderCatalogueEntry;

  const buildWith = async (
    saveChecks: Parameters<typeof registerNotificationChannelRoutes>[1]['saveChecks'],
  ) => {
    const instance = fastify();
    instance.setValidatorCompiler(validatorCompiler);
    instance.setSerializerCompiler(serializerCompiler);
    instance.setErrorHandler(async (error, _request, reply) => {
      const mapped = toApiError(error, 'test-request');
      return reply.status(mapped.statusCode).send(mapped.body);
    });
    instance.addHook('onRequest', async (request) => {
      request.actor = {
        userId: USER,
        email: 'person@example.test',
        name: 'Person',
        role: 'admin',
        sessionId: 'session-1',
      };
    });
    await registerNotificationChannelRoutes(instance, {
      database: {} as never,
      visibleProjects: everyProjectVisible,
      secretKey: SECRET_KEY,
      integrationHosts: ['slack.com'],
      providers: [slackDm],
      testing: null,
      saveChecks,
    });
    await instance.ready();
    app = instance;
    return instance;
  };

  const post = (instance: FastifyInstance, config: Record<string, unknown>) =>
    instance.inject({
      method: 'POST',
      url: '/api/org/notification-channels',
      headers: { 'idempotency-key': 's314-route' },
      payload: {
        provider: 'slack-dm',
        config,
        secrets: { bot_token: 'xoxb-FAKE-s314-route-0000' },
      },
    });

  it('refuses team_id in a body as 400 notification_config_server_owned', async () => {
    const instance = await buildWith({
      'slack-dm': {
        triggers: ['bot_token'],
        check: async () => {
          throw new Error('the check must not run for a refused body');
        },
      },
    });
    const response = await post(instance, { team_id: 'T0FAKETEAMA' });
    expect(response.statusCode, response.body).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'notification_config_server_owned',
    );
  });

  it('refuses to store a provider that needs a check on a process that composed none (503)', async () => {
    const instance = await buildWith(null);
    const response = await post(instance, {});
    expect(response.statusCode, response.body).toBe(503);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'notification_save_check_unavailable',
    );
  });
});
