/**
 * Personal notification channels — the write-only credential door (BD-036 decisions 3–5, TD-039
 * decisions 1–2 and 8, S-31.1).
 *
 *   GET    /api/org/notification-channels                     one entry per shipped provider
 *   POST   /api/org/notification-channels                     create, pasting the credential once
 *   PATCH  /api/org/notification-channels/:channel_id         change; a field left out is kept
 *   DELETE /api/org/notification-channels/:channel_id         retire: credentials destroyed
 *   POST   /api/org/notification-channels/:channel_id/test    the administrator's *Send test* —
 *                                                              a real email to their own verified
 *                                                              address for `smtp` (S-31.2)
 *   GET    /api/org/notification-channels/setup-guides/:provider   the provider's setup guide
 *
 * Every route needs `integration.write` (admin): a channel's credential decides what the
 * organisation can send in its name, and BD-036 gives channels to the admin. Guarded in
 * `preValidation`, so an anonymous request with a body is `401`, never a `400` describing the
 * route's shape (`routes/onboarding.ts` says why).
 *
 * ## The one door through which a credential crosses the API (BD-002's and TD-020's amendments)
 *
 * `secrets` is `{field: value}`. The value is sealed into `secrets` by `createIntegration` (with
 * `requestSecretSource`) or `updateNotificationChannel`, inside the request's transaction, and is
 * then **unreachable**: no read carries it (`{set, updated_at}` per field), no audit row
 * (`secret_fields_set`), no idempotency record (the digest is over `keyedSecretValues`), no log line
 * (pino logs no request body, and nothing here logs one), no event (no save emits one). A value that
 * fails the schema's bound is a 400 whose body carries the path and zod's message only
 * (`toApiError`). *Send test* redacts the provider's answer with the channel's own credentials
 * before the executor records it (`probeNotificationChannel`). The canary is
 * `test/integration/server/notification-channel-canary.integration.test.ts`.
 *
 * ## One channel per provider, and what that costs
 *
 * `name` is the provider id (TD-039 decision 1), so a second **live** create of a provider is
 * `409 notification_channel_exists`. A retired channel stays for the audit but **frees the name**
 * (BACKLOG 1680, closed here): `DELETE` renames it `<provider>:retired:<id>` in the retire's own
 * transaction, so an administrator who removed a channel can configure that kind again — a new row,
 * with new credentials. The existing `unique (org_id, type, name)` constraint therefore still holds
 * one live channel per provider; a partial index over live rows would need that constraint dropped,
 * which no `additive` migration may do (TD-032).
 */
import { randomUUID } from 'node:crypto';
import {
  createIntegrationEgressPolicy,
  type IntegrationActionExecutor,
  IntegrationError,
  type NotificationChannelPort,
  type NotificationProbeOutcome,
  probeNotificationChannel,
  type SecretRedactor,
  sendThroughNotificationChannel,
} from '@platform/application';
import {
  apiErrorSchema,
  createNotificationChannelRequestSchema,
  type JsonObject,
  type NotificationChannelProvider,
  notificationChannelsResponseSchema,
  notificationChannelWriteResponseSchema,
  patchNotificationChannelRequestSchema,
  retireNotificationChannelResponseSchema,
  setupGuideResponseSchema,
  testNotificationChannelResponseSchema,
} from '@platform/contracts';
import { secrets as secretAdapters } from '@platform/infrastructure';
import {
  type ProviderCatalogueEntry,
  type ProviderRegistration,
  readSetupGuide,
  shippedNotificationProviders,
  toIntegrationProvider,
} from '@platform/integrations';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import * as z from 'zod';
import { requirePermission } from '../auth/rbac.js';
import type { VisibleProjectsReader } from '../auth/visibility.js';
import { HttpError, NotFoundError } from '../errors.js';
import { buildNotificationChannel } from '../notification-email.js';
import type { Database } from '../queries/identity-queries.js';
import { findEmailState, findProjectRole } from '../queries/identity-queries.js';
import {
  assertDeclaredSecretFields,
  findNotificationChannelRow,
  listNotificationChannelRows,
  type NotificationChannelRow,
  requestSecretSource,
  secretStatesOf,
  toNotificationChannel,
  updateNotificationChannel,
} from '../queries/notification-channel-queries.js';
import {
  assertNotRetired,
  createIntegration,
  ensureOrganisation,
  findIdempotentAttempt,
  recordHumanAction,
  retireIntegration,
  writeIntegrationHealth,
} from '../queries/onboarding-queries.js';
import {
  assertIdempotentRequest,
  configHashOf,
  idempotencySecretKey,
  keyedSecretValues,
  readIdempotencyKey,
  requireIdempotencyKey,
} from './idempotency.js';

/** What *Send test* needs to build a channel's adapter and call it. */
export interface NotificationChannelTesting {
  /** The registrations that build a channel's port, by provider id. */
  readonly registrations: readonly ProviderRegistration<'notification'>[];
  /** The process's one executor (audit, rate limit, egress). */
  readonly executor: IntegrationActionExecutor;
  /** TD-012 step 2 (and the run credentials), composed under the channel's own exact redactor. */
  readonly platformRedactor: SecretRedactor;
}

export interface NotificationChannelRoutesOptions {
  readonly database: Database;
  readonly visibleProjects: VisibleProjectsReader;
  /** `APP_SECRET_KEY`: the envelope a credential is sealed under, and the digest's HKDF input. */
  readonly secretKey: string;
  /** `APP_INTEGRATION_HOSTS` — every host a channel names must be on it (TD-039 decision 3). */
  readonly integrationHosts: readonly string[];
  /**
   * The notification providers this door serves. Absent: the shipped ones
   * (`shippedNotificationProviders()`); a test hands the fake channel's entry.
   */
  readonly providers?: readonly ProviderCatalogueEntry[];
  /** *Send test*'s composition, or `null` on a process with no integration stack (answered 503). */
  readonly testing: NotificationChannelTesting | null;
  readonly newId?: () => string;
  readonly now?: () => string;
}

const channelParamsSchema = z.strictObject({ channel_id: z.uuid() });
const providerParamsSchema = z.strictObject({
  provider: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/),
});

export const registerNotificationChannelRoutes = async (
  app: FastifyInstance,
  options: NotificationChannelRoutesOptions,
): Promise<void> => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guard = requirePermission(
    {
      projectRole: async (projectId: string, userId: string) =>
        findProjectRole(options.database, projectId, userId),
      visibleProjects: options.visibleProjects,
    },
    'integration.write',
  );
  const providers = options.providers ?? shippedNotificationProviders();
  const egress = createIntegrationEgressPolicy(options.integrationHosts);
  const secretKey = secretAdapters.deriveSecretKey(options.secretKey);
  const digestKey = idempotencySecretKey(options.secretKey);
  const newId = options.newId ?? (() => randomUUID());
  const now = options.now ?? (() => new Date().toISOString());

  const actorOf = (request: FastifyRequest): string => {
    const actor = request.actor;
    if (actor === undefined) {
      throw new HttpError(401, 'unauthenticated', 'this endpoint needs an authenticated session');
    }
    return actor.userId;
  };

  const providerOf = (id: string): ProviderCatalogueEntry => {
    const found = providers.find((entry) => entry.id === id);
    if (found === undefined) {
      throw new HttpError(
        400,
        'provider_not_shipped',
        `this build ships no notification provider "${id}"; the shipped ones are ${providers.map((entry) => entry.id).join(', ') || 'none'}`,
      );
    }
    return found;
  };

  const channelOf = async (row: NotificationChannelRow) => {
    const provider = providers.find((entry) => entry.id === row.provider);
    return toNotificationChannel(
      row,
      await secretStatesOf(options.database, secretKey, row, provider?.secretFields ?? []),
    );
  };

  const findChannel = async (channelId: string): Promise<NotificationChannelRow> => {
    const row = await findNotificationChannelRow(options.database, channelId);
    if (row === undefined) {
      throw new NotFoundError(`notification channel ${channelId}`);
    }
    return row;
  };

  /** The provider's **live** channel, or `undefined` (one per provider, TD-039 decision 1). */
  const channelOfProvider = async (provider: string) =>
    (await listNotificationChannelRows(options.database)).find(
      (row) => row.provider === provider && row.retiredAt === null,
    );

  /**
   * *Send test* as a real message to the administrator's own **verified** address (TD-039
   * decisions 4 and 8): one mutating executor call, so one `integration_actions` row whose payload
   * names the purpose, never the message. A refusal or an outage is a successful test reporting a
   * failed channel (`ok: false`, the provider's answer redacted with the channel's credentials); an
   * administrator with no verified address is told to verify it first — the test has nowhere else
   * to go, because a channel never emails an address its owner has not proven.
   */
  const sendTestToSelf = async (input: {
    readonly channel: NotificationChannelPort;
    readonly redactor: SecretRedactor;
    readonly testing: NotificationChannelTesting;
    readonly row: NotificationChannelRow;
    readonly userId: string;
  }): Promise<NotificationProbeOutcome> => {
    const address = await findEmailState(options.database, input.userId);
    if (address === null || !address.emailVerified) {
      throw new HttpError(
        409,
        'notification_test_address_unverified',
        `the test is sent to your own email address${address === null ? '' : ` (${address.email})`}, and it is not verified yet, so the platform will not send to it. Verify it under Settings → Session → Verify your email, then send the test again`,
      );
    }
    const redact = (text: string): string => input.redactor.redactText(text).value;
    try {
      await sendThroughNotificationChannel({
        executor: input.testing.executor,
        channel: input.channel,
        redactor: input.redactor,
        message: {
          recipient: address.email,
          subject: 'Test message from Agentic',
          text: [
            `This is a test of the ${input.row.provider} notification channel, sent at ${now()}.`,
            'If you can read it, the channel works: Agentic will email a person here when their own task needs them.',
          ].join('\n'),
        },
        payload: { provider: input.row.provider, purpose: 'channel_test' },
        mode: 'normal',
      });
      return { ok: true, checkedAt: now(), detail: `sent a test message to ${address.email}` };
    } catch (error) {
      if (error instanceof IntegrationError) {
        return {
          ok: false,
          checkedAt: now(),
          detail: redact(`${error.code}: ${error.message}`),
        };
      }
      throw error;
    }
  };

  typed.get(
    '/api/org/notification-channels',
    {
      preValidation: guard,
      schema: {
        summary: 'The personal notification channels: one entry per shipped provider',
        description:
          'Each shipped notification provider (`smtp`, `telegram`, `slack-dm`, TD-039) with its fields and its channel, or `channel: null` when none was saved. A channel publishes its non-secret `config` and, per credential field, `{set, updated_at}` — **never a value**: a pasted credential is write-only (BD-036). Admin only.',
        tags: ['org'],
        response: { 200: notificationChannelsResponseSchema },
      },
    },
    async () => {
      const rows = await listNotificationChannelRows(options.database);
      const items: NotificationChannelProvider[] = [];
      for (const provider of providers) {
        // The live channel only: a retired one is the audit's, and its kind may be set up again.
        const row = rows.find(
          (candidate) => candidate.provider === provider.id && candidate.retiredAt === null,
        );
        const listed = toIntegrationProvider(provider);
        items.push({
          id: provider.id,
          display_name: provider.displayName,
          secret_fields: listed.secret_fields,
          config_fields: listed.config_fields,
          channel: row === undefined ? null : await channelOf(row),
        });
      }
      return { items };
    },
  );

  typed.get(
    '/api/org/notification-channels/setup-guides/:provider',
    {
      preValidation: guard,
      schema: {
        summary: 'A notification provider’s setup guide',
        description:
          'The Markdown this repository ships beside the provider (TD-039 decision 8). Rendered as text, never as HTML (BD-022). `webhook_url` is always `null`: no notification channel receives webhooks. Admin only.',
        tags: ['org'],
        params: providerParamsSchema,
        response: { 200: setupGuideResponseSchema, 404: apiErrorSchema },
      },
    },
    async (request) => {
      const provider = providers.find((entry) => entry.id === request.params.provider);
      if (provider === undefined) {
        throw new NotFoundError(`notification provider ${request.params.provider}`);
      }
      const guide = await readSetupGuide(provider);
      return {
        provider: provider.id,
        title: guide.title,
        markdown: guide.markdown,
        webhook_url: null,
      };
    },
  );

  typed.post(
    '/api/org/notification-channels',
    {
      preValidation: guard,
      schema: {
        summary: 'Create a notification channel, pasting its credential once',
        description:
          '`secrets` maps each credential field the provider declares to its **value** — the one place a credential crosses this API (BD-002’s 2026-11-30 amendment). It is sealed with `APP_SECRET_KEY` in this request and is never readable again: every read answers `{set, updated_at}`. A value is 1–4096 characters; a longer one is 400 naming the field, never the value. Every host the configuration names must be on `APP_INTEGRATION_HOSTS` (`403 integration_host_not_permitted`). One live channel per provider: a second is `409 notification_channel_exists`; a retired one does not count, so a removed kind can be set up again. `Idempotency-Key` is required; the same key with the same body is a replay (`performed: false`), with a different body — a different credential included, compared through a keyed digest — `409 idempotency_key_reused`. Admin only; one `human_actions` row naming the credential **fields**.',
        tags: ['org'],
        body: createNotificationChannelRequestSchema,
        response: {
          200: notificationChannelWriteResponseSchema,
          201: notificationChannelWriteResponseSchema,
          400: apiErrorSchema,
          403: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const key = requireIdempotencyKey(request);
      const userId = actorOf(request);
      const action = 'notification_channel.create';
      const config = (request.body.config ?? {}) as JsonObject;
      // The keyed digest (TD-039 decision 2): never `configHashOf` over the pasted value.
      const digest = configHashOf({
        provider: request.body.provider,
        config,
        secrets: keyedSecretValues(digestKey, request.body.secrets),
      });
      const previous = await findIdempotentAttempt(options.database, { userId, action, key });
      assertIdempotentRequest({
        action,
        key,
        previousDigest: previous?.bodyDigest ?? null,
        digest,
      });
      const provider = providerOf(request.body.provider);
      if (previous !== null) {
        // A replay answers the channel the first attempt made (its audit row names it), even when
        // that channel was retired since — never a second create under the same key.
        const made = previous.params.integration_id;
        const row =
          typeof made === 'string'
            ? await findNotificationChannelRow(options.database, made)
            : undefined;
        if (row !== undefined) {
          return { channel: await channelOf(row), performed: false };
        }
      }
      const existing = await channelOfProvider(provider.id);
      if (existing !== undefined) {
        throw new HttpError(
          409,
          'notification_channel_exists',
          `a ${provider.displayName} channel already exists (${existing.id}); change it with PATCH /api/org/notification-channels/${existing.id}`,
        );
      }
      const fields = Object.keys(request.body.secrets).sort();
      assertDeclaredSecretFields(provider, fields);
      const missing = provider.secretFields.filter((field) => !fields.includes(field));
      if (missing.length > 0) {
        throw new HttpError(
          400,
          'notification_secret_missing',
          `a ${provider.displayName} channel needs ${missing.join(', ')}; paste ${missing.length === 1 ? 'it' : 'them'} in \`secrets\``,
        );
      }
      const orgId = await ensureOrganisation(options.database);
      const result = await createIntegration(options.database, {
        orgId,
        integration: {
          type: 'notification',
          provider: provider.id,
          // TD-039 decision 1: the provider id, so `(org_id, type, name)` allows one per provider.
          name: provider.id,
          config,
          // Field → field: `requestSecretSource` is keyed by field (its docblock says why).
          secretRefs: Object.fromEntries(fields.map((field) => [field, field])),
        },
        provider,
        egress,
        secretSource: requestSecretSource(request.body.secrets),
        secretKey,
        newId,
        audit: {
          userId,
          action,
          params: {
            provider: provider.id,
            config,
            // Field names, never values (TD-039 decision 2, "`human_actions`").
            secret_fields_set: fields,
            idempotency_key: key,
            body_digest: digest,
          },
        },
      });
      if (result.status === 'exists') {
        // A concurrent create of the same provider won the unique key between the read and here.
        throw new HttpError(
          409,
          'notification_channel_exists',
          `a ${provider.displayName} channel already exists (${result.integration.id})`,
        );
      }
      reply.code(201);
      return {
        channel: await channelOf(await findChannel(result.integration.id)),
        performed: true,
      };
    },
  );

  typed.patch(
    '/api/org/notification-channels/:channel_id',
    {
      preValidation: guard,
      schema: {
        summary: 'Change a notification channel; a credential field left out keeps its value',
        description:
          '`config` sets keys and `remove` deletes them; `secrets` replaces a credential field’s sealed value, in the same transaction, deleting the old row. A field not sent keeps its value; an empty value is 400 (never "clear"). The merged configuration goes through the create’s checks. `health` is reset. `Idempotency-Key` is optional; when sent, a replay performs nothing and a different body (a different credential included, through the keyed digest) is `409 idempotency_key_reused`. A retired channel is `409 integration_retired`. Admin only; one `human_actions` row naming the fields.',
        tags: ['org'],
        params: channelParamsSchema,
        body: patchNotificationChannelRequestSchema,
        response: {
          200: notificationChannelWriteResponseSchema,
          400: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const key = readIdempotencyKey(request);
      const userId = actorOf(request);
      const channelId = request.params.channel_id;
      const action = 'notification_channel.write';
      const row = await findChannel(channelId);
      const provider = providerOf(row.provider);
      const values = request.body.secrets ?? {};
      const digest = configHashOf({
        channel_id: channelId,
        config: request.body.config,
        remove: request.body.remove,
        secrets: keyedSecretValues(digestKey, values),
      });
      if (key !== null) {
        const previous = await findIdempotentAttempt(options.database, { userId, action, key });
        assertIdempotentRequest({
          action,
          key,
          previousDigest: previous?.bodyDigest ?? null,
          digest,
        });
        if (previous !== null) {
          return { channel: await channelOf(row), performed: false };
        }
      }
      const result = await updateNotificationChannel(options.database, {
        channelId,
        provider,
        set: (request.body.config ?? {}) as JsonObject,
        remove: request.body.remove ?? [],
        values,
        egress,
        secretKey,
        newId,
        idempotency: key === null ? null : { key, digest },
        audit: {
          userId,
          action,
          params: {
            channel_id: channelId,
            provider: provider.id,
            config_keys: Object.keys(request.body.config ?? {}).sort(),
            removed_keys: [...(request.body.remove ?? [])].sort(),
          },
        },
      });
      if (result.status === 'not_found') {
        throw new NotFoundError(`notification channel ${channelId}`);
      }
      if (result.status === 'replayed') {
        // A concurrent request under the key performed first; its digest decides the answer.
        const previous = await findIdempotentAttempt(options.database, {
          userId,
          action,
          key: key as string,
        });
        assertIdempotentRequest({
          action,
          key: key as string,
          previousDigest: previous?.bodyDigest ?? null,
          digest,
        });
      }
      return {
        channel: await channelOf(await findChannel(channelId)),
        performed: result.status === 'updated',
      };
    },
  );

  typed.delete(
    '/api/org/notification-channels/:channel_id',
    {
      preValidation: guard,
      schema: {
        summary: 'Retire a notification channel: destroy its credentials, keep the row',
        description:
          'Deletes the channel’s sealed credentials and marks it retired; the row stays, because `integration_actions` names it for every call it made (BD-003), and is renamed `<provider>:retired:<id>` so the kind can be set up again with `POST`. A repeat answers `performed: false`. Admin only; one `human_actions` row.',
        tags: ['org'],
        params: channelParamsSchema,
        response: { 200: retireNotificationChannelResponseSchema, 404: apiErrorSchema },
      },
    },
    async (request) => {
      const userId = actorOf(request);
      const channelId = request.params.channel_id;
      const row = await findChannel(channelId);
      const result = await retireIntegration(options.database, {
        integrationId: channelId,
        // BACKLOG 1680: the retired row frees its provider's name, so the kind can come back.
        freedName: `${row.provider}:retired:${channelId}`,
        audit: {
          userId,
          action: 'notification_channel.retire',
          params: { channel_id: channelId },
        },
      });
      if (result.status === 'not_found') {
        throw new NotFoundError(`notification channel ${channelId}`);
      }
      return {
        channel: await channelOf(await findChannel(channelId)),
        destroyed_secrets: result.status === 'retired' ? result.destroyedSecrets : 0,
        performed: result.status === 'retired',
      };
    },
  );

  typed.post(
    '/api/org/notification-channels/:channel_id/test',
    {
      preValidation: guard,
      schema: {
        summary: 'Send test: a real message to you, or the provider’s own probe',
        description:
          'Through `IntegrationActionExecutor` (audited, rate-limited, host-checked). A channel that can reach you (email) **sends you a test message** at your own verified address — `409 notification_test_address_unverified` when your address is not verified, with where to verify it; another channel asks its provider’s read-only probe (TD-039 decision 8). `ok: false` is a successful test reporting a failed channel. `detail` is the provider’s answer redacted with the channel’s own credentials — render it as text. The verdict is stored as the channel’s `health`. A retired channel is `409 integration_retired`; a process with no integration stack answers `503 notification_test_unavailable`. Admin only; one `human_actions` row.',
        tags: ['org'],
        params: channelParamsSchema,
        response: {
          200: testNotificationChannelResponseSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
          503: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const userId = actorOf(request);
      const channelId = request.params.channel_id;
      const row = await findChannel(channelId);
      assertNotRetired(channelId, row.retiredAt);
      const testing = options.testing;
      if (testing === null) {
        throw new HttpError(
          503,
          'notification_test_unavailable',
          'this process composed no integration stack, so it cannot call a channel; ask an instance that serves the API with its workers',
        );
      }
      const { channel, redactor } = await buildNotificationChannel({
        database: options.database,
        secretKey,
        testing,
        row,
      });
      // TD-039 decision 8: an email (or a Slack DM) is sent to the administrator themselves; a
      // channel with no address to send the administrator to asks its provider's probe.
      const outcome =
        channel.capabilities().adminTest === 'send_to_self'
          ? await sendTestToSelf({ channel, redactor, testing, row, userId })
          : await probeNotificationChannel({
              executor: testing.executor,
              channel,
              redactor,
              payload: { provider: row.provider },
              now,
            });
      await writeIntegrationHealth(options.database, channelId, outcome);
      await recordHumanAction(options.database, {
        userId,
        action: 'notification_channel.test',
        params: { channel_id: channelId, ok: outcome.ok },
      });
      return { ok: outcome.ok, checked_at: outcome.checkedAt as never, detail: outcome.detail };
    },
  );
};
