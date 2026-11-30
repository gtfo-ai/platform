/**
 * `GET/PUT /api/me/notification-preferences` and `POST /api/me/notifications/test` (S-31.5, BD-036
 * decisions 1 and 5, TD-039 decision 8) — the routes over test queries and the memory channels,
 * through a real executor.
 */
import {
  allowAnyIntegrationHost,
  createIntegrationActionExecutor,
  createMemoryAuditLog,
  createMemoryIdempotencyStore,
  createMemoryPersonalChannels,
  createMemoryPersonalNotificationStore,
  createVirtualTimer,
  exactSecretRedactor,
  type PersonalPreferenceRow,
} from '@platform/application';
import type { Id } from '@platform/contracts';
import { type FastifyInstance, fastify } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it } from 'vitest';
import { everyProjectVisible } from '../auth/visibility.test-fixture.js';
import { toApiError } from '../errors.js';
import { registerNotificationPreferenceRoutes } from './notification-preferences.js';

const ME = '00000000-0000-4000-8000-0000000031a1' as Id;
const EMAIL = '00000000-0000-4000-8000-0000000031c1' as Id;
const CHAT = '00000000-0000-4000-8000-0000000031c2' as Id;

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const build = async (options: { readonly verified?: boolean; readonly stack?: boolean } = {}) => {
  const store = createMemoryPersonalNotificationStore();
  store.seedChannel({ id: EMAIL, provider: 'fake-notification' });
  store.seedChannel({ id: CHAT, provider: 'other-channel' });
  store.seedUser(ME, { email: 'me@example.test', emailVerified: options.verified ?? true });
  const audit = createMemoryAuditLog();
  const channels = createMemoryPersonalChannels({
    executor: createIntegrationActionExecutor({
      egress: allowAnyIntegrationHost(),
      auditLog: audit,
      redactor: exactSecretRedactor([]),
      timer: createVirtualTimer({ autoAdvance: true }),
      clock: { now: () => '2026-11-30T10:00:00.000Z' },
      idempotencyStore: createMemoryIdempotencyStore(),
    }),
    store,
  });
  const preferences: (PersonalPreferenceRow & { userId: string })[] = [];
  const tests: unknown[] = [];
  const instance = fastify();
  instance.setValidatorCompiler(validatorCompiler);
  instance.setSerializerCompiler(serializerCompiler);
  instance.setErrorHandler(async (error, _request, reply) => {
    const mapped = toApiError(error, 'test-request');
    return reply.status(mapped.statusCode).send(mapped.body);
  });
  instance.addHook('onRequest', async (request) => {
    request.actor = {
      userId: ME,
      email: 'me@example.test',
      name: 'Me',
      role: 'viewer',
      sessionId: 'session-1',
    };
  });
  await registerNotificationPreferenceRoutes(instance, {
    queries: {
      visibleProjects: everyProjectVisible,
      projectRole: async () => null,
      channels: async () => (await store.liveChannels({} as never)).map((row) => ({ ...row })),
      preferences: async (userId) =>
        preferences
          .filter((row) => row.userId === userId)
          .map(({ notificationClass, provider, enabled }) => ({
            notificationClass,
            provider,
            enabled,
          })),
      save: async (input) => {
        for (const cell of input.cells) {
          const at = preferences.findIndex(
            (row) =>
              row.userId === input.userId &&
              row.notificationClass === cell.notificationClass &&
              row.provider === cell.provider,
          );
          if (at >= 0) preferences.splice(at, 1);
          preferences.push({ ...cell, userId: input.userId });
        }
      },
      recipient: async (input) =>
        store.recipient({} as never, {
          userId: input.userId as Id,
          channelId: input.channelId as Id,
          kind: input.channelId === CHAT ? 'chat_id' : input.kind,
        }),
      recordTest: async (input) => {
        tests.push(input);
      },
    },
    channels: options.stack === false ? null : channels,
    displayName: (provider) =>
      provider === 'fake-notification' ? 'Fake notification channel' : provider,
  });
  app = instance;
  return { app: instance, store, channels, preferences, tests, audit };
};

describe('your notification settings (S-31.5)', () => {
  it('reads every class × channel cell on by default, with your state on each channel', async () => {
    const { app: instance } = await build({ verified: false });
    const response = await instance.inject({
      method: 'GET',
      url: '/api/me/notification-preferences',
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.classes).toEqual([
      'escalation',
      'question',
      'approval',
      'reminder',
      'qa_waiting',
      'ready_to_merge',
    ]);
    expect(body.channels).toEqual([
      {
        channel_id: EMAIL,
        provider: 'fake-notification',
        display_name: 'Fake notification channel',
        state: 'unverified',
      },
      {
        channel_id: CHAT,
        provider: 'other-channel',
        display_name: 'other-channel',
        state: 'not_linked',
      },
    ]);
    expect(body.preferences).toHaveLength(12);
    expect(body.preferences.every((cell: { enabled: boolean }) => cell.enabled)).toBe(true);
  });

  it('sets a cell, keeps the others, and refuses a provider with no live channel', async () => {
    const { app: instance, preferences } = await build();
    const set = await instance.inject({
      method: 'PUT',
      url: '/api/me/notification-preferences',
      payload: {
        preferences: [{ class: 'qa_waiting', provider: 'fake-notification', enabled: false }],
      },
    });
    expect(set.statusCode).toBe(200);
    const cells = set.json().preferences as { class: string; provider: string; enabled: boolean }[];
    expect(cells.filter((cell) => !cell.enabled)).toEqual([
      { class: 'qa_waiting', provider: 'fake-notification', enabled: false },
    ]);
    expect(preferences).toHaveLength(1);
    const refused = await instance.inject({
      method: 'PUT',
      url: '/api/me/notification-preferences',
      payload: { preferences: [{ class: 'question', provider: 'smtp', enabled: false }] },
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error.code).toBe('notification_channel_unknown');
    expect(preferences).toHaveLength(1);
    // A class outside the six is a 400 before anything is asked.
    const unknownClass = await instance.inject({
      method: 'PUT',
      url: '/api/me/notification-preferences',
      payload: {
        preferences: [{ class: 'task_started', provider: 'fake-notification', enabled: true }],
      },
    });
    expect(unknownClass.statusCode).toBe(400);
  });

  it('sends a test to you where you are reached, says why not elsewhere, and records it', async () => {
    const { app: instance, channels, tests, audit } = await build();
    const response = await instance.inject({ method: 'POST', url: '/api/me/notifications/test' });
    expect(response.statusCode).toBe(200);
    expect(response.json().results).toEqual([
      {
        channel_id: EMAIL,
        provider: 'fake-notification',
        outcome: 'delivered',
        reason: null,
        detail: null,
      },
      {
        channel_id: CHAT,
        provider: 'other-channel',
        outcome: 'skipped',
        reason: 'not_linked',
        detail: null,
      },
    ]);
    expect(channels.delivered.map((message) => message.recipient)).toEqual(['me@example.test']);
    expect(audit.entries.map((entry) => entry.action)).toEqual(['send_notification']);
    expect(tests).toHaveLength(1);
  });

  it('skips a channel you turned every class off on, and answers 503 with no integration stack', async () => {
    const { app: instance, channels } = await build();
    await instance.inject({
      method: 'PUT',
      url: '/api/me/notification-preferences',
      payload: {
        preferences: [
          'escalation',
          'question',
          'approval',
          'reminder',
          'qa_waiting',
          'ready_to_merge',
        ].map((notificationClass) => ({
          class: notificationClass,
          provider: 'other-channel',
          enabled: false,
        })),
      },
    });
    const response = await instance.inject({ method: 'POST', url: '/api/me/notifications/test' });
    expect(response.json().results.map((row: { provider: string }) => row.provider)).toEqual([
      'fake-notification',
    ]);
    expect(channels.delivered).toHaveLength(1);
    await instance.close();
    const { app: bare } = await build({ stack: false });
    const refused = await bare.inject({ method: 'POST', url: '/api/me/notifications/test' });
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error.code).toBe('notification_test_unavailable');
  });
});
