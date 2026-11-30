/**
 * **Your notification addresses** — where a channel that has no address of its own reaches you:
 * Telegram's private chat with the organisation's bot (BD-036, TD-039 decision 4, S-31.3).
 *
 *   GET  /api/me/notification-addresses            the caller's state per channel that needs a link
 *   POST /api/me/notification-addresses/telegram   *Connect Telegram*: a one-time deep link
 *
 * Any signed-in person (`identity.link`, the permission of linking one's own account): a person
 * links only their own chat, and the token is bound to the caller.
 *
 * ## The token never travels further than the answer
 *
 * The `POST` draws 32 random bytes (`issueTelegramLinkToken`), stores **only their SHA-256** with
 * the caller and the channel, and answers `https://t.me/<bot>?start=<token>` once, `Cache-Control:
 * no-store`. The `human_actions` row names the channel and the expiry, never the token; no log line
 * names it. The person opens the link from their own browser and presses *Start*; the link loop in
 * the held-connection process (`notification-link-polling.ts`) reads the `/start` and links the
 * chat. A token is valid 30 minutes and works once; a new `POST` does not void an older token —
 * whichever reaches the bot first links, and either links the same person.
 */
import { randomUUID } from 'node:crypto';
import { issueTelegramLinkToken, telegramDeepLink } from '@platform/application';
import {
  apiErrorSchema,
  type IsoDateTime,
  type MyNotificationAddress,
  myNotificationAddressesResponseSchema,
  telegramLinkIssuedSchema,
} from '@platform/contracts';
import { TELEGRAM_BOT_USERNAME_PATTERN, TELEGRAM_PROVIDER_ID } from '@platform/integrations';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { requirePermission } from '../auth/rbac.js';
import type { VisibleProjectsReader } from '../auth/visibility.js';
import { HttpError } from '../errors.js';
import type { Database } from '../queries/identity-queries.js';
import { findProjectRole } from '../queries/identity-queries.js';
import {
  findLiveNotificationChannel,
  insertTelegramLinkToken,
  type LiveNotificationChannel,
  listMyNotificationAddresses,
  pendingTelegramLinkOf,
} from '../queries/notification-address-queries.js';

export interface NotificationAddressRoutesOptions {
  readonly database: Database;
  readonly visibleProjects: VisibleProjectsReader;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

/** The channel's bot username, when its stored configuration names a valid one. */
const botUsernameOf = (channel: LiveNotificationChannel): string | null => {
  const value = channel.config.bot_username;
  return typeof value === 'string' && TELEGRAM_BOT_USERNAME_PATTERN.test(value) ? value : null;
};

const iso = (value: Date): IsoDateTime => value.toISOString() as IsoDateTime;

export const registerNotificationAddressRoutes = async (
  app: FastifyInstance,
  options: NotificationAddressRoutesOptions,
): Promise<void> => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => randomUUID());
  const guard = {
    projectRole: async (projectId: string, userId: string) =>
      findProjectRole(options.database, projectId, userId),
    visibleProjects: options.visibleProjects,
  };
  const actorOf = (request: FastifyRequest) => {
    const actor = request.actor;
    if (actor === undefined) {
      // Unreachable through `requirePermission`; the token is bound to a person.
      throw new HttpError(401, 'unauthenticated', 'this endpoint needs an authenticated session');
    }
    return actor;
  };

  typed.get(
    '/api/me/notification-addresses',
    {
      preHandler: requirePermission(guard, 'identity.link'),
      schema: {
        summary: 'Your link to each notification channel that needs one (Telegram)',
        description:
          'One entry per live notification channel whose provider reaches a person at an address the person links (`telegram`): `not_linked`, `linked`, or `unreachable` after a send the provider refused (the person blocked the bot — connect again). `pending_until` says a link you started is waiting for your `/start`. The address itself (a chat id) is never answered. Any signed-in user (`identity.link`).',
        tags: ['identity'],
        response: { 200: myNotificationAddressesResponseSchema },
      },
    },
    async (request) => {
      const userId = actorOf(request).userId;
      const channel = await findLiveNotificationChannel(options.database, TELEGRAM_PROVIDER_ID);
      if (channel === undefined) {
        return { items: [] };
      }
      const mine = (await listMyNotificationAddresses(options.database, userId)).find(
        (row) => row.channelId === channel.id,
      );
      const pending = await pendingTelegramLinkOf(options.database, userId, channel.id);
      const item: MyNotificationAddress = {
        provider: channel.provider,
        channel_id: channel.id,
        bot_username: botUsernameOf(channel),
        state: mine?.status ?? 'not_linked',
        updated_at: mine === undefined ? null : iso(mine.updatedAt),
        pending_until: pending === null ? null : iso(pending),
      };
      return { items: [item] };
    },
  );

  typed.post(
    '/api/me/notification-addresses/telegram',
    {
      preValidation: requirePermission(guard, 'identity.link'),
      schema: {
        summary: 'Connect Telegram: a one-time link to the organisation’s bot',
        description:
          'Answers `https://t.me/<bot>?start=<token>`, where the token is 32 random bytes in base64url (43 characters), valid 30 minutes and single use, bound to you. Only its SHA-256 is stored, so no later read answers it. Open the link and press *Start* in a private chat with the bot: the platform links that chat within seconds. A `/start` from a group, an expired or used token, or another person’s token links nothing. `409 notification_channel_not_configured` when the organisation has no Telegram channel; `409 notification_channel_misconfigured` when its bot username is missing. `Cache-Control: no-store`. Any signed-in user (`identity.link`); one `human_actions` row, without the token.',
        tags: ['identity'],
        response: { 201: telegramLinkIssuedSchema, 409: apiErrorSchema },
      },
    },
    async (request, reply) => {
      const userId = actorOf(request).userId;
      const channel = await findLiveNotificationChannel(options.database, TELEGRAM_PROVIDER_ID);
      if (channel === undefined) {
        throw new HttpError(
          409,
          'notification_channel_not_configured',
          'this organisation has no Telegram channel; an administrator sets one up under Settings → Notification channels',
        );
      }
      const bot = botUsernameOf(channel);
      if (bot === null) {
        throw new HttpError(
          409,
          'notification_channel_misconfigured',
          'the Telegram channel names no bot username; an administrator sets it under Settings → Notification channels',
        );
      }
      const at = now();
      const issued = issueTelegramLinkToken(at);
      const id = newId();
      await insertTelegramLinkToken(options.database, {
        id,
        userId,
        channelId: channel.id,
        tokenSha256: issued.tokenSha256,
        createdAt: at,
        expiresAt: issued.expiresAt,
        audit: {
          userId,
          action: 'notification_address.link_token.issue',
          // The token's row and expiry, never the token (or its digest): an audit row is read by
          // more people than a token is.
          params: {
            provider: TELEGRAM_PROVIDER_ID,
            channel_id: channel.id,
            link_token_id: id,
            expires_at: iso(issued.expiresAt),
          },
        },
      });
      reply.header('cache-control', 'no-store');
      reply.code(201);
      return { url: telegramDeepLink(bot, issued.token), expires_at: iso(issued.expiresAt) };
    },
  );
};
