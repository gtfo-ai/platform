/**
 * **Your quiet hours** — a daily window in which nothing of yours is sent: every personal message
 * decided inside it is held and sent when it ends (BD-036's 2026-11-30 amendment item 3, TD-039
 * amendment B, S-31.6).
 *
 * | Route | What it does |
 * |---|---|
 * | `GET /api/me/notification-quiet-hours` | your window (or `null`), the organisation's zone, and your messages held now |
 * | `PUT /api/me/notification-quiet-hours` | sets the window, or with `quiet_hours: null` removes it; records a `human_actions` row |
 *
 * **Refused with 400**: a malformed time and equal ends (the request schema, `invalid_request`), and
 * a zone outside this server's `Intl.supportedValuesOf('timeZone')` (`invalid_time_zone`), checked
 * here because the list is the server's ICU — the zone the decision and the send read the window
 * in. **`UTC` is accepted too**: Node's list does not name it (measured on Node 25.1, which lists
 * 417 zones and neither `UTC` nor `Etc/UTC`), yet it is `TZ`'s documented default and a zone every
 * runtime resolves. A `null` zone is the organisation's (`TZ`, the zone the notify band reads), and
 * the answer says which that is.
 *
 * Changing the window moves no held message by itself: each is re-read at its send, which re-holds
 * it once if it now falls inside the window, and sends it otherwise (`personal-duty.ts`).
 *
 * RBAC: `org.read` (viewer — any active user). Both routes read and write the caller's own row; the
 * held list names only tasks the caller owns, so the visibility rule has nothing to narrow.
 */
import {
  apiErrorSchema,
  type NotificationQuietHoursResponse,
  notificationQuietHoursResponseSchema,
  putNotificationQuietHoursRequestSchema,
} from '@platform/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { type PermissionGuardDependencies, requirePermission } from '../auth/rbac.js';
import type { VisibleProjectsReader } from '../auth/visibility.js';
import { HttpError } from '../errors.js';
import type {
  HeldNotificationRow,
  QuietHoursRow,
} from '../queries/notification-quiet-hours-queries.js';

/** What the routes read and write — the database's in production, a test's own otherwise. */
export interface NotificationQuietHoursQueries {
  readonly projectRole: PermissionGuardDependencies['projectRole'];
  readonly visibleProjects: VisibleProjectsReader;
  readonly read: (userId: string) => Promise<QuietHoursRow | null>;
  readonly save: (input: {
    readonly userId: string;
    readonly window: QuietHoursRow | null;
  }) => Promise<void>;
  readonly held: (input: {
    readonly userId: string;
    readonly now: string;
  }) => Promise<readonly HeldNotificationRow[]>;
}

export interface NotificationQuietHoursRoutesOptions {
  readonly queries: NotificationQuietHoursQueries;
  /** `TZ` — the organisation's zone, which a window with no zone of its own is read in. */
  readonly organisationTimeZone: string;
  readonly clock: { now(): string };
  /** The zones a person may choose; defaults to this runtime's list plus `UTC`. */
  readonly supportedTimeZones?: ReadonlySet<string>;
}

/** This runtime's zone list, and `UTC` (which it does not name; see the module's docblock). */
export const supportedTimeZones = (): ReadonlySet<string> =>
  new Set([...Intl.supportedValuesOf('timeZone'), 'UTC']);

export const registerNotificationQuietHoursRoutes = async (
  app: FastifyInstance,
  options: NotificationQuietHoursRoutesOptions,
): Promise<void> => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guard = requirePermission(
    {
      projectRole: options.queries.projectRole,
      visibleProjects: options.queries.visibleProjects,
    },
    'org.read',
  );
  const zones = options.supportedTimeZones ?? supportedTimeZones();
  const userOf = (request: FastifyRequest): string => {
    const actor = request.actor;
    if (actor === undefined) {
      throw new HttpError(401, 'unauthenticated', 'this endpoint needs an authenticated session');
    }
    return actor.userId;
  };

  const read = async (userId: string): Promise<NotificationQuietHoursResponse> => ({
    quiet_hours: await options.queries.read(userId),
    organisation_time_zone: options.organisationTimeZone,
    held: (await options.queries.held({ userId, now: options.clock.now() })).map((row) => ({
      ...row,
      notification_id: row.notification_id as never,
      task_id: row.task_id as never,
      held_until: row.held_until as never,
    })),
  });

  typed.get(
    '/api/me/notification-quiet-hours',
    {
      preValidation: guard,
      schema: {
        summary: 'Your quiet hours, and what they hold now (S-31.6)',
        description:
          'Your daily quiet window (`null` when you have none) — `time_zone` `null` is the organisation’s zone, named in `organisation_time_zone` — and your messages held by it now, soonest first.',
        tags: ['notifications'],
        response: { 200: notificationQuietHoursResponseSchema },
      },
    },
    async (request) => read(userOf(request)),
  );

  typed.put(
    '/api/me/notification-quiet-hours',
    {
      preValidation: guard,
      schema: {
        summary: 'Set or remove your quiet hours (S-31.6)',
        description:
          'Every personal message decided inside the window is held and sent when it ends — escalations too. `quiet_hours: null` removes the window. Equal ends or a malformed time is `400 invalid_request`; a zone this server does not know is `400 invalid_time_zone`. Records a `human_actions` row.',
        tags: ['notifications'],
        body: putNotificationQuietHoursRequestSchema,
        response: { 200: notificationQuietHoursResponseSchema, 400: apiErrorSchema },
      },
    },
    async (request) => {
      const userId = userOf(request);
      const window = request.body.quiet_hours;
      if (window !== null && window.time_zone !== null && !zones.has(window.time_zone)) {
        throw new HttpError(
          400,
          'invalid_time_zone',
          'the time zone is not one this server knows; choose an IANA name such as "Europe/Prague", or none for the organisation’s',
          [{ path: '/quiet_hours/time_zone', message: window.time_zone }],
        );
      }
      await options.queries.save({ userId, window });
      return read(userId);
    },
  );
};
