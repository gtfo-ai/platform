/**
 * `GET/PUT /api/me/notification-quiet-hours` (S-31.6 acceptance (1), TD-039 amendment B) — the
 * routes over test queries: what is stored, what a `null` zone means, the held list, and the three
 * refusals, each a 400.
 */
import type { Id } from '@platform/contracts';
import { type FastifyInstance, fastify } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it } from 'vitest';
import { everyProjectVisible } from '../auth/visibility.test-fixture.js';
import { toApiError } from '../errors.js';
import type {
  HeldNotificationRow,
  QuietHoursRow,
} from '../queries/notification-quiet-hours-queries.js';
import {
  registerNotificationQuietHoursRoutes,
  supportedTimeZones,
} from './notification-quiet-hours.js';

const ME = '00000000-0000-4000-8000-0000000031a1' as Id;
const TASK = '00000000-0000-4000-8000-0000000031b1';
const NOW = '2026-11-30T21:30:00.000Z';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const build = async (
  options: { readonly held?: readonly HeldNotificationRow[]; readonly actor?: boolean } = {},
) => {
  const stored = new Map<string, QuietHoursRow>();
  const saves: { userId: string; window: QuietHoursRow | null }[] = [];
  const heldAsked: { userId: string; now: string }[] = [];
  const instance = fastify();
  instance.setValidatorCompiler(validatorCompiler);
  instance.setSerializerCompiler(serializerCompiler);
  instance.setErrorHandler(async (error, _request, reply) => {
    const mapped = toApiError(error, 'test-request');
    return reply.status(mapped.statusCode).send(mapped.body);
  });
  if (options.actor !== false) {
    instance.addHook('onRequest', async (request) => {
      request.actor = {
        userId: ME,
        email: 'me@example.test',
        name: 'Me',
        role: 'viewer',
        sessionId: 'session-1',
      };
    });
  }
  await registerNotificationQuietHoursRoutes(instance, {
    queries: {
      visibleProjects: everyProjectVisible,
      projectRole: async () => null,
      read: async (userId) => stored.get(userId) ?? null,
      save: async (input) => {
        saves.push(input);
        if (input.window === null) {
          stored.delete(input.userId);
        } else {
          stored.set(input.userId, input.window);
        }
      },
      held: async (input) => {
        heldAsked.push(input);
        return options.held ?? [];
      },
    },
    organisationTimeZone: 'Europe/Prague',
    clock: { now: () => NOW },
  });
  app = instance;
  return { app: instance, stored, saves, heldAsked };
};

const put = (instance: FastifyInstance, body: Record<string, unknown>) =>
  instance.inject({ method: 'PUT', url: '/api/me/notification-quiet-hours', payload: body });

describe('your quiet hours (S-31.6)', () => {
  it('reads no window, the organisation’s zone, and the messages held now', async () => {
    const held: HeldNotificationRow = {
      notification_id: '00000000-0000-4000-8000-0000000031f1',
      class: 'escalation',
      task_id: TASK,
      ticket_key: 'ACME-1',
      held_until: '2026-12-01T06:00:00.000Z',
    };
    const { app: instance, heldAsked } = await build({ held: [held] });
    const response = await instance.inject({
      method: 'GET',
      url: '/api/me/notification-quiet-hours',
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      quiet_hours: null,
      organisation_time_zone: 'Europe/Prague',
      held: [held],
    });
    expect(heldAsked).toEqual([{ userId: ME, now: NOW }]);
  });

  it('stores a window across midnight in the person’s zone, and one in the organisation’s', async () => {
    const { app: instance, saves } = await build();
    const own = await put(instance, {
      quiet_hours: { starts_at: '22:00', ends_at: '07:00', time_zone: 'America/New_York' },
    });
    expect(own.statusCode).toBe(200);
    expect(own.json().quiet_hours).toEqual({
      starts_at: '22:00',
      ends_at: '07:00',
      time_zone: 'America/New_York',
    });
    const organisation = await put(instance, {
      quiet_hours: { starts_at: '12:00', ends_at: '13:00', time_zone: null },
    });
    expect(organisation.json().quiet_hours.time_zone).toBeNull();
    expect(saves.map((save) => save.window?.time_zone)).toEqual(['America/New_York', null]);
    expect(saves.every((save) => save.userId === ME)).toBe(true);
  });

  it('removes the window with quiet_hours: null', async () => {
    const { app: instance, stored } = await build();
    await put(instance, {
      quiet_hours: { starts_at: '22:00', ends_at: '07:00', time_zone: null },
    });
    expect(stored.size).toBe(1);
    const response = await put(instance, { quiet_hours: null });
    expect(response.statusCode).toBe(200);
    expect(response.json().quiet_hours).toBeNull();
    expect(stored.size).toBe(0);
  });

  it('accepts UTC, which this runtime’s zone list does not name', async () => {
    expect(Intl.supportedValuesOf('timeZone')).not.toContain('UTC');
    expect(supportedTimeZones().has('UTC')).toBe(true);
    const { app: instance } = await build();
    const response = await put(instance, {
      quiet_hours: { starts_at: '22:00', ends_at: '07:00', time_zone: 'UTC' },
    });
    expect(response.statusCode).toBe(200);
  });

  it.each([
    ['equal ends', { starts_at: '08:00', ends_at: '08:00', time_zone: null }, 'invalid_request'],
    [
      'a malformed time',
      { starts_at: '8:00', ends_at: '09:00', time_zone: null },
      'invalid_request',
    ],
    [
      'an hour past 23',
      { starts_at: '24:00', ends_at: '07:00', time_zone: null },
      'invalid_request',
    ],
    [
      'a zone outside the runtime’s list',
      { starts_at: '22:00', ends_at: '07:00', time_zone: 'Mars/Olympus' },
      'invalid_time_zone',
    ],
    [
      'a fixed offset',
      { starts_at: '22:00', ends_at: '07:00', time_zone: '+02:00' },
      'invalid_time_zone',
    ],
  ])('refuses %s with 400, storing nothing', async (_name, window, code) => {
    const { app: instance, saves } = await build();
    const response = await put(instance, { quiet_hours: window });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe(code);
    expect(saves).toEqual([]);
  });

  it('refuses an unknown key (the schema is strict)', async () => {
    const { app: instance, saves } = await build();
    const response = await put(instance, {
      quiet_hours: { starts_at: '22:00', ends_at: '07:00', time_zone: null, digest: true },
    });
    expect(response.statusCode).toBe(400);
    expect(saves).toEqual([]);
  });

  it('answers 401 with no session', async () => {
    const { app: instance } = await build({ actor: false });
    const response = await instance.inject({
      method: 'GET',
      url: '/api/me/notification-quiet-hours',
    });
    expect(response.statusCode).toBe(401);
  });
});
