/**
 * **Your notifications** — a person chooses which of their own task's waits reach them, on which
 * channel, and sends themselves a test (BD-036 decisions 1 and 5 and its amendment item 1, TD-039
 * decisions 5 and 8, S-31.5).
 *
 * | Route | What it does |
 * |---|---|
 * | `GET /api/me/notification-preferences` | the six classes, the organisation's live channels with the caller's state on each, every class × channel cell |
 * | `PUT /api/me/notification-preferences` | sets the cells sent; a cell left out keeps its value |
 * | `POST /api/me/notifications/test` | one test message to the caller on each channel they have any class on for |
 *
 * **Every class is on by default** (the amendment's item 1): a cell with no row reads `enabled:
 * true`. A cell for a provider no live channel has is refused `422 notification_channel_unknown`, so
 * nothing is stored that no screen shows.
 *
 * The test goes through the process's one executor (audit, rate limit, egress check), redacted with
 * the channel's own credentials, to the address the duty would use — so a person who reads
 * *delivered* here is told the same way their task's messages are. A channel they cannot be reached
 * on is answered `skipped` with the state their settings show (`unverified`, `not_linked`,
 * `unreachable`), never an attempt.
 *
 * RBAC: `org.read` (viewer — any active user). Every route reads and writes the caller's own rows
 * and names no project, so the visibility rule has nothing to narrow.
 */
import {
  type PersonalChannels,
  type PersonalPreferenceRow,
  type PersonalReach,
  type PersonalRecipient,
  personalTestMessage,
  reachPerson,
  sendPersonalMessage,
} from '@platform/application';
import {
  apiErrorSchema,
  type NotificationPreferencesResponse,
  notificationPreferencesResponseSchema,
  type PersonalChannelState,
  type PersonalNotificationTestResponse,
  personalNotificationClassSchema,
  personalNotificationTestResponseSchema,
  putNotificationPreferencesRequestSchema,
} from '@platform/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { type PermissionGuardDependencies, requirePermission } from '../auth/rbac.js';
import type { VisibleProjectsReader } from '../auth/visibility.js';
import { HttpError } from '../errors.js';
import type { LiveChannelRow } from '../queries/notification-preference-queries.js';

/** What the routes read and write — the database's in production, a test's own otherwise. */
export interface NotificationPreferenceQueries {
  readonly projectRole: PermissionGuardDependencies['projectRole'];
  readonly visibleProjects: VisibleProjectsReader;
  readonly channels: () => Promise<readonly LiveChannelRow[]>;
  readonly preferences: (userId: string) => Promise<readonly PersonalPreferenceRow[]>;
  readonly save: (input: {
    readonly userId: string;
    readonly cells: readonly PersonalPreferenceRow[];
  }) => Promise<void>;
  readonly recipient: (input: {
    readonly userId: string;
    readonly channelId: string;
    readonly kind: 'email' | 'chat_id' | 'user_id';
  }) => Promise<PersonalRecipient>;
  /** The `human_actions` row of a test: which channels and what each answered. */
  readonly recordTest: (input: {
    readonly userId: string;
    readonly results: readonly { readonly channel_id: string; readonly outcome: string }[];
  }) => Promise<void>;
}

export interface NotificationPreferenceRoutesOptions {
  readonly queries: NotificationPreferenceQueries;
  /** The channels, built with their own credentials; `null` on a process with no integration stack. */
  readonly channels: PersonalChannels | null;
  /** A provider's display name (the catalogue's), or the id when the catalogue does not name it. */
  readonly displayName: (provider: string) => string;
}

const STATE_OF_SKIP: Readonly<
  Record<Extract<PersonalReach, { kind: 'skip' }>['reason'], PersonalChannelState>
> = {
  email_unverified: 'unverified',
  no_address: 'not_linked',
  unreachable: 'unreachable',
  workspace_mismatch: 'workspace_mismatch',
};

export const registerNotificationPreferenceRoutes = async (
  app: FastifyInstance,
  options: NotificationPreferenceRoutesOptions,
): Promise<void> => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guard = requirePermission(
    {
      projectRole: options.queries.projectRole,
      visibleProjects: options.queries.visibleProjects,
    },
    'org.read',
  );
  const userOf = (request: FastifyRequest): string => {
    const actor = request.actor;
    if (actor === undefined) {
      throw new HttpError(401, 'unauthenticated', 'this endpoint needs an authenticated session');
    }
    return actor.userId;
  };

  /** The caller's state on a channel, and the opened channel when there is one to send through. */
  const stateOn = async (userId: string, channel: LiveChannelRow) => {
    const opened =
      options.channels === null ? null : await options.channels.open(channel.id as never);
    if (opened === null) {
      return { state: 'unavailable' as PersonalChannelState, opened: null, address: null };
    }
    // The duty's own question, through the one function both ask (the channel's scope, then the address).
    const recipient = await reachPerson({
      channel: opened.channel,
      lookup: async (kind) => options.queries.recipient({ userId, channelId: channel.id, kind }),
    });
    return recipient.kind === 'address'
      ? { state: 'ready' as PersonalChannelState, opened, address: recipient.address }
      : { state: STATE_OF_SKIP[recipient.reason], opened, address: null };
  };

  const read = async (userId: string): Promise<NotificationPreferencesResponse> => {
    const channels = await options.queries.channels();
    const stored = await options.queries.preferences(userId);
    const classes = personalNotificationClassSchema.options;
    const providers = [...new Set(channels.map((channel) => channel.provider))];
    return {
      classes: [...classes],
      channels: await Promise.all(
        channels.map(async (channel) => ({
          channel_id: channel.id as never,
          provider: channel.provider,
          display_name: options.displayName(channel.provider),
          state: (await stateOn(userId, channel)).state,
        })),
      ),
      preferences: classes.flatMap((notificationClass) =>
        providers.map((provider) => ({
          class: notificationClass,
          provider,
          enabled:
            stored.find(
              (row) => row.notificationClass === notificationClass && row.provider === provider,
            )?.enabled ?? true,
        })),
      ),
    };
  };

  typed.get(
    '/api/me/notification-preferences',
    {
      preValidation: guard,
      schema: {
        summary: 'Your notification settings: what reaches you, where (S-31.5)',
        description:
          'The six personal classes (the states where your own task waits on you), the organisation’s live notification channels with your state on each (`ready`, `unverified`, `not_linked`, `unreachable`, `unavailable`), and every class × channel cell — a cell you never set is on.',
        tags: ['notifications'],
        response: { 200: notificationPreferencesResponseSchema },
      },
    },
    async (request) => read(userOf(request)),
  );

  typed.put(
    '/api/me/notification-preferences',
    {
      preValidation: guard,
      schema: {
        summary: 'Turn a class on or off on a channel (S-31.5)',
        description:
          'Sets the cells sent; a cell left out keeps its value. `422 notification_channel_unknown` for a provider the organisation has no live channel of. Records a `human_actions` row.',
        tags: ['notifications'],
        body: putNotificationPreferencesRequestSchema,
        response: { 200: notificationPreferencesResponseSchema, 422: apiErrorSchema },
      },
    },
    async (request) => {
      const userId = userOf(request);
      const live = new Set((await options.queries.channels()).map((channel) => channel.provider));
      const unknown = request.body.preferences.filter((cell) => !live.has(cell.provider));
      if (unknown.length > 0) {
        throw new HttpError(
          422,
          'notification_channel_unknown',
          'the organisation has no live notification channel of this provider',
          unknown.map((cell) => ({ path: 'preferences', message: cell.provider })),
        );
      }
      await options.queries.save({
        userId,
        cells: request.body.preferences.map((cell) => ({
          notificationClass: cell.class,
          provider: cell.provider,
          enabled: cell.enabled,
        })),
      });
      return read(userId);
    },
  );

  typed.post(
    '/api/me/notifications/test',
    {
      preValidation: guard,
      schema: {
        summary: 'Send yourself a test on each channel you are reached on (S-31.5)',
        description:
          'One test message to you on each live channel you have any class on for, through the executor, redacted with the channel’s own credentials. A channel you cannot be reached on is `skipped` with your state on it. `503 notification_test_unavailable` on a process with no integration stack.',
        tags: ['notifications'],
        response: { 200: personalNotificationTestResponseSchema, 503: apiErrorSchema },
      },
    },
    async (request): Promise<PersonalNotificationTestResponse> => {
      const userId = userOf(request);
      if (options.channels === null) {
        throw new HttpError(
          503,
          'notification_test_unavailable',
          'this process composed no integration stack, so it cannot call a channel; ask an instance that serves the API with its workers',
        );
      }
      const channels = await options.queries.channels();
      const stored = await options.queries.preferences(userId);
      const enabledOn = (provider: string): boolean =>
        personalNotificationClassSchema.options.some(
          (notificationClass) =>
            stored.find(
              (row) => row.notificationClass === notificationClass && row.provider === provider,
            )?.enabled ?? true,
        );
      const results: PersonalNotificationTestResponse['results'] = [];
      for (const channel of channels.filter((row) => enabledOn(row.provider))) {
        const { state, opened, address } = await stateOn(userId, channel);
        if (opened === null || address === null) {
          results.push({
            channel_id: channel.id as never,
            provider: channel.provider,
            outcome: 'skipped',
            reason: state,
            detail: null,
          });
          continue;
        }
        const message = personalTestMessage();
        try {
          await sendPersonalMessage({
            executor: options.channels.executor,
            channel: opened.channel,
            redactor: opened.redactor,
            message: { recipient: address, subject: message.subject, text: message.text },
            mode: 'normal',
            projectId: null,
            taskId: null,
            idempotencyKey: null,
            payload: { provider: opened.provider, notification_class: 'test' },
          });
          results.push({
            channel_id: channel.id as never,
            provider: channel.provider,
            outcome: 'delivered',
            reason: null,
            detail: null,
          });
        } catch (error) {
          // Already redacted with the channel's credentials by `sendPersonalMessage`.
          const text = error instanceof Error ? error.message : 'the channel refused the message';
          results.push({
            channel_id: channel.id as never,
            provider: channel.provider,
            outcome: 'failed',
            reason: null,
            detail: opened.redactor.redactText(text).value.slice(0, 300),
          });
        }
      }
      await options.queries.recordTest({
        userId,
        results: results.map((result) => ({
          channel_id: result.channel_id,
          outcome: result.outcome,
        })),
      });
      return { results };
    },
  );
};
