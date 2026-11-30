/**
 * The onboarding wizard's command surface — product/06 steps 1, 2, 3 and 4 (WP-21, WP-64).
 *
 *   POST /api/projects                          step 1, "connect"
 *   POST /api/integrations                      step 1
 *   POST /api/integrations/:integration_id/test step 1, "the platform validates access"
 *   PATCH /api/integrations/:integration_id     the repair of a refused configuration (WP-100)
 *   POST /api/integrations/:integration_id/secrets  re-seal the credentials (WP-114)
 *   DELETE /api/integrations/:integration_id    retire: credentials destroyed, row kept (WP-114)
 *   (the bindings pair, step 1, moved to `./project-bindings.ts` at WP-181 beside the statuses read)
 *   POST /api/projects/:project_id/discovery    step 2, "technical discovery"
 *   POST /api/projects/:project_id/interview    step 3, "business interview" (WP-64)
 *   PUT  /api/projects/:project_id/config       step 4, "operating mode and features"
 *
 * These are the first **commands** this server has served beyond the knowledge queue's decide, and
 * three properties are shared by all of them rather than being decided per route.
 *
 * ## Every one is audited
 *
 * technical/08 § "Rate limits and safety": *"all human actions recorded in `human_actions`"*. The
 * row is written when the command succeeds — a command that failed is not an action a human
 * performed — and carries the `Idempotency-Key` the client sent, so an operator reading the audit
 * can tell one double-clicked create from two deliberate ones. For the two creates whose effect is
 * a write in `queries/onboarding-queries.ts` it is written **inside that write's transaction**,
 * together with the key's `command_idempotency` row it completes (WP-67); `findIdempotentAttempt`
 * states what that does not cover.
 *
 * ## `Idempotency-Key` is required where a POST creates, and what it buys is enforced
 *
 * technical/08 § "Principles": *"idempotent where a client may retry (`Idempotency-Key` header on
 * POSTs that create)"*. The header is **required** on the four creating POSTs and refused when
 * absent, because a header that is optional is a header production omits (standing rule 31's
 * shape). (The fourth, WP-64's interview, has no natural key — two interviews are two sets of
 * proposals — so it answers a retry from the recorded attempt and claims its key **inside** the
 * proposals' transaction; discovery claims its key before the command runs, the task commands'
 * shape since WP-67. The two bullets below are the project and integration creates.) Two
 * mechanisms, and the second exists because the first cannot see the difference that matters:
 *
 * - **A retry is cheap because of the unique key** — `projects.key`,
 *   `(integrations.org_id, type, name)`, `(tasks.project_id, ticket_key, mode)`. The command finds
 *   the row and answers with it, so there is no stored *response* to keep consistent.
 * - **A repeat with a different body is refused**, by `idempotencyGuard` (`./idempotency.ts`, which
 *   is where the whole mechanism moved when WP-15i gave it eleven more callers): every performed
 *   command records a digest of its canonical request beside the key (`command_idempotency` since
 *   WP-67, completed by the `human_actions` row),
 *   and a later request **from that caller** under that key whose digest differs is
 *   `409 idempotency_key_reused` — the lookup is scoped `(user_id, action, key)`, so another
 *   account's identical string is not this caller's attempt (`findIdempotentAttempt`). A
 *   unique key alone cannot do this — a changed `name` on an existing project key is a silent
 *   replay, and `createIntegration` has no comparable key at all — and four places in this
 *   repository claim it can, so it is implemented rather than the sentences being narrowed.
 *
 * ## The guards run at `preValidation`, not `preHandler`, and that is forced rather than stylistic
 *
 * Fastify validates params and **body** before `preHandler`, so every command here — each of which
 * takes a body — would answer an anonymous caller `400` describing its own shape instead of `401`.
 * `routes/kb.ts` hit the same thing for a query parameter and a non-uuid path segment and moved its
 * guards for the same reason: an unauthenticated caller must not learn a route's shape. The census
 * is what found it, twice, and it now asks each command **by its own method** so a route that slips
 * back to `preHandler` fails there (`client-census.test.ts`).
 *
 * The cost is that the guard sees *unvalidated* params. {@link projectOf} therefore hands the
 * permission check a project id only when it is a uuid; anything else is treated as
 * organisation-scoped, the caller is still refused if they may not act, and the `400` arrives from
 * the validator a moment later. A malformed id never reaches a query.
 *
 * ## Nothing here accepts a credential
 *
 * `POST /api/integrations` takes `secret_refs` — the **names** of environment variables — and the
 * server reads the value from its own environment (or the `_FILE` companion, TD-020) and seals it.
 * A token is never typed into a browser, never travels through this API, and never appears in a
 * `human_actions` row: the audited params carry the provider, the name and the *field names*, which
 * is what an operator needs to reconstruct what was configured (BD-002, BD-003).
 *
 * **The one exception is not here** (BD-002's and TD-020's 2026-11-30 amendments, BD-036): a
 * personal notification channel's credential is pasted once, write-only, through
 * `routes/notification-channels.ts`. This module refuses a `notification` create by name and answers
 * a channel's id with `404` on every by-id route, so the two doors never cross.
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createIntegrationEgressPolicy, settingsNotApplied } from '@platform/application';
import {
  type AgenticConfig,
  apiErrorSchema,
  businessInterviewRequestSchema,
  businessInterviewResponseSchema,
  createIntegrationRequestSchema,
  createProjectRequestSchema,
  integrationSummarySchema,
  type JsonObject,
  patchIntegrationRequestSchema,
  projectRecordSchema,
  resealIntegrationSecretsRequestSchema,
  resealIntegrationSecretsResponseSchema,
  retireIntegrationResponseSchema,
  startDiscoveryResponseSchema,
  testIntegrationResponseSchema,
  updateProjectConfigRequestSchema,
  updateProjectConfigResponseSchema,
} from '@platform/contracts';
import { AUTONOMY_PRESET_VERSION, applyAutonomyPreset } from '@platform/domain';
import { secrets as secretAdapters } from '@platform/infrastructure';
import { findShippedProvider, SHIPPED_PROVIDERS } from '@platform/integrations';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import * as z from 'zod';
import { requirePermission } from '../auth/rbac.js';
import type { VisibleProjectsReader } from '../auth/visibility.js';
import { organisationSettingsForRequest } from '../config-layers.js';
import { HttpError, NotFoundError, projectStreamContention } from '../errors.js';
import type { OnboardingCommands } from '../onboarding.js';
import { OnboardingUnavailableError } from '../onboarding.js';
import { claimCommandAttempt, releaseCommandAttempt } from '../queries/idempotency-queries.js';
import type { Database } from '../queries/identity-queries.js';
import { findConfigLayers, findProjectRole } from '../queries/identity-queries.js';
import {
  findIntegrationRow,
  integrationSummaryOf,
  storedConfigRefusal,
} from '../queries/integration-queries.js';
import {
  assertNotRetired,
  createIntegration,
  createProject,
  ensureOrganisation,
  environmentSecretSource,
  ForbiddenSecretNameError,
  findIdempotentAttempt,
  findProjectById,
  MissingSecretError,
  recordHumanAction,
  resealIntegrationSecrets,
  retireIntegration,
  updateIntegrationConfig,
  writeIntegrationHealth,
  writeProjectConfig,
} from '../queries/onboarding-queries.js';
import { recordProjectWipRaise, type WipRaiseNotifier } from '../wip-raise.js';
import {
  claimIdempotentAttempt,
  configHashOf,
  idempotencyGuard,
  idempotentReplay,
  requireIdempotencyKey,
} from './idempotency.js';

export interface OnboardingRoutesOptions {
  readonly database: Database;
  /** The caller's visible projects (BD-035, `auth/visibility.ts`). */
  readonly visibleProjects: VisibleProjectsReader;
  /** `APP_SECRET_KEY`; the envelope an integration's credential is sealed under. */
  readonly secretKey: string;
  /**
   * The wizard's commands, or `null` on a process that composed none.
   *
   * `null` is answered with `503` rather than `404`, the shape `routes/kb.ts` uses: the path exists
   * and this process cannot serve it, which is a different thing from a URL that is not part of the
   * API.
   */
  readonly onboarding: OnboardingCommands | null;
  /** The process environment a `secret_refs` name is read from (TD-020). */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * `APP_INTEGRATION_SECRET_ENV` — the names a caller may read a credential out of.
   *
   * Empty (the default) means the command refuses every `secret_refs` entry by name, which is the
   * fail-closed direction: the name is chosen by an `integration.write` caller, and without a
   * declared list that caller could name the platform's own `APP_SECRET_KEY`.
   * `queries/onboarding-queries.ts` carries the full argument and the residual.
   */
  readonly integrationSecretEnv?: readonly string[];
  /**
   * `APP_INTEGRATION_HOSTS` — the hosts a binding's config may name (WP-51, PROGRESS backlog 48).
   *
   * Empty (the default) refuses every host, which is the fail-closed direction the two other
   * operator-declared lists on this process take: without it an `integration.write` caller who may
   * name a credential *field* but never sees its *value* can point a provider at a host they
   * control and have the probe deliver the token there. `createIntegrationEgressPolicy` carries the
   * argument; `assertHostIsDeclared` is the refusal.
   */
  readonly integrationHosts?: readonly string[];
  /**
   * S-25.21 (BACKLOG 1369): what the configuration write appends when it **raised** a WIP limit in
   * force, so the scheduler starts a queued task in the place it opened. Absent or `null`: nothing
   * is appended (a composition with no event store).
   */
  readonly wipRaise?: WipRaiseNotifier | null;
}

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const projectParamsSchema = z.strictObject({ project_id: z.uuid() });
const integrationParamsSchema = z.strictObject({ integration_id: z.uuid() });

/**
 * How long `POST /api/integrations/:id/test` waits for the account's rate-limit budget.
 *
 * Ten seconds: long enough that a probe behind one or two pipeline calls still answers, short
 * enough that a browser gets a message rather than a hung connection. It bounds the **wait**, not
 * the provider call — the provider's own timeout is the adapter's.
 */
export const PROBE_TIMEOUT_MS = 10_000;

/**
 * The audit's half of the remote-worker opt-in (WP-282, Q124 (a)): the value a `PATCH` set — or
 * `deny`, the default, for one that removed the key — and nothing for a `PATCH` that did not touch
 * it. Only `allow` and `deny` are recorded; any other text is the schema's to refuse, never the
 * audit's to copy.
 */
/**
 * `integration.create`'s audit params: the provider, the name, the credential **field names** (never
 * a value), the idempotency key and digest — and, since WP-282 (Q124 (a)), the remote-worker opt-in
 * when the create sets it.
 */
export const integrationCreateAuditParams = (
  body: {
    readonly provider: string;
    readonly name: string;
    readonly config?: Readonly<Record<string, unknown>> | undefined;
    readonly secret_refs?: Readonly<Record<string, string>> | undefined;
  },
  idempotencyKey: string,
  bodyDigest: string,
) => ({
  provider: body.provider,
  name: body.name,
  // Field names, not values: what was configured, never what it was configured with.
  secret_fields: Object.keys(body.secret_refs ?? {}),
  idempotency_key: idempotencyKey,
  body_digest: bodyDigest,
  ...remoteRunCredentialAudit(body.config, undefined),
});

export const remoteRunCredentialAudit = (
  config: Readonly<Record<string, unknown>> | undefined,
  remove: readonly string[] | undefined,
): { remote_run_credential?: 'allow' | 'deny' } => {
  const set = config?.remote_run_credential;
  if (set === 'allow' || set === 'deny') {
    return { remote_run_credential: set };
  }
  return remove?.includes('remote_run_credential') === true
    ? { remote_run_credential: 'deny' }
    : {};
};

/**
 * A written `pipeline.wip` limit above the organisation's maximum is **refused by name** (WP-91,
 * backlog 224): the organisation's value bounds the project's, and a write that states more is a
 * project trying to widen it. Refused rather than clamped, because the side that writes is the side
 * that can correct it (standing rule 20). A maximum lowered **after** the write applies at the next
 * read instead (`resolveWipLimits`), and `GET …/config` reports it.
 */
const refuseWipAboveOrganisation = async (
  database: Database,
  projectId: string,
  config: AgenticConfig,
): Promise<void> => {
  const stated = config.pipeline?.wip;
  if (stated === undefined) {
    return;
  }
  const organisation = organisationSettingsForRequest(
    (await findConfigLayers(database, projectId))?.orgSettings,
  ).pipeline?.wip;
  for (const key of [
    'max_parallel_tasks',
    'max_tasks_in_pipeline',
    'max_tasks_per_owner',
  ] as const) {
    const value = stated[key];
    const bound = organisation?.[key];
    if (value !== undefined && bound !== undefined && value > bound) {
      throw new HttpError(
        409,
        'wip_above_organisation',
        `pipeline.wip.${key} is ${value}, above the organisation's maximum of ${bound}; a project may lower a WIP limit, never raise it past the organisation's`,
        // S-25.18: which limit, and the maximum, so the screen's sentence names both.
        [
          { path: 'limit', message: key },
          { path: 'value', message: String(value) },
          { path: 'organisation_maximum', message: String(bound) },
        ],
      );
    }
  }
};

export const registerOnboardingRoutes = async (
  app: FastifyInstance,
  options: OnboardingRoutesOptions,
): Promise<void> => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const guard = {
    projectRole: async (projectId: string, userId: string) =>
      findProjectRole(options.database, projectId, userId),
    visibleProjects: options.visibleProjects,
  };
  /**
   * The project id, or `undefined` when the path segment is not one.
   *
   * `undefined` means "organisation-scoped" to `requirePermission`, which is the right reading: the
   * guards run **before** validation (see the module docblock), so this is the one place that has
   * to cope with a segment the schema has not checked yet, and handing a non-uuid to a `uuid`
   * column would turn a `400` into a `500`. The same shape `routes/kb.ts` uses.
   */
  const projectOf = (request: FastifyRequest): string | undefined => {
    const value = (request.params as { project_id?: unknown }).project_id;
    return typeof value === 'string' && UUID.test(value) ? value : undefined;
  };

  const commands = (): OnboardingCommands => {
    if (options.onboarding === null) {
      throw new HttpError(
        503,
        'onboarding_unavailable',
        'this process composed no onboarding commands: it serves the API without a pipeline, so it cannot start a discovery run or test an integration. Ask an instance that runs the workers',
      );
    }
    return options.onboarding;
  };

  /**
   * **A notification channel is not served by the by-id integration routes** (TD-039 decision 1):
   * it is `404` here exactly as a missing id is, and `/api/org/notification-channels` is its door —
   * so its credential cannot be re-sealed from an environment variable, its configuration changed
   * without the channel's checks, or its probe run without its redactor.
   */
  const refuseNotificationChannel = async (integrationId: string): Promise<void> => {
    const row = await findIntegrationRow(options.database, integrationId);
    if (row?.type === 'notification') {
      throw new NotFoundError(`integration ${integrationId}`);
    }
  };

  const actorOf = (request: FastifyRequest): { userId: string } => {
    const actor = request.actor;
    if (actor === undefined) {
      // Unreachable through `requirePermission`, which refuses an anonymous caller first; kept
      // because the audit row's user id is not optional and a 500 would be the wrong answer.
      throw new HttpError(401, 'unauthenticated', 'this endpoint needs an authenticated session');
    }
    return { userId: actor.userId };
  };

  /**
   * Built once per registration, from instance configuration — **never from the request** (WP-51).
   *
   * That is criterion 1 of the row spelled in code: a list a caller can extend is not a list, so
   * there is no body field, no query parameter and no per-project override that reaches this.
   */
  /** The `Idempotency-Key` record for the one wizard command that claims (WP-67): discovery. */
  const attemptRecords = {
    claimAttempt: async (query: Parameters<typeof claimCommandAttempt>[1]) =>
      claimCommandAttempt(options.database, query),
    releaseAttempt: async (query: Parameters<typeof releaseCommandAttempt>[1]) =>
      releaseCommandAttempt(options.database, query),
  };
  const egress = createIntegrationEgressPolicy(options.integrationHosts ?? []);

  const secretSource = environmentSecretSource(
    options.env ?? process.env,
    (path) => readFile(path, 'utf8'),
    options.integrationSecretEnv ?? [],
  );

  typed.post(
    '/api/projects',
    {
      preValidation: requirePermission(guard, 'project.create'),
      schema: {
        summary: 'Create a project (the wizard’s step 1)',
        description:
          'Idempotent on `key`: a repeated create answers with the project that already has it, and a **different** body under the same key is a 409 naming the conflict. The autonomy dial is step 4 (`PUT …/config`), not this command, so the project starts at the platform default.',
        tags: ['projects'],
        body: createProjectRequestSchema,
        response: { 200: projectRecordSchema, 201: projectRecordSchema, 409: apiErrorSchema },
      },
    },
    async (request, reply) => {
      const key = requireIdempotencyKey(request);
      // The actor first: a key is scoped to the caller who used it (`./idempotency.ts`).
      const actor = actorOf(request);
      const digest = await idempotencyGuard(options.database, {
        userId: actor.userId,
        action: 'project.create',
        key,
        request: request.body,
      });
      // Created on demand: `bootstrapAdministrator` makes the first user and no organisation, so
      // a fresh instance had an administrator who could not create a project (`ensureOrganisation`
      // has the reasoning and the lock).
      const orgId = await ensureOrganisation(options.database);
      const result = await createProject(
        options.database,
        orgId,
        {
          key: request.body.key,
          name: request.body.name,
          repoUrl: request.body.repo_url,
          ...(request.body.default_branch === undefined
            ? {}
            : { defaultBranch: request.body.default_branch }),
          ...(request.body.knowledge_dir === undefined
            ? {}
            : { knowledgeDir: request.body.knowledge_dir }),
        },
        // The audit row **inside** the insert's transaction: it is also the idempotency record, so
        // a crash between the two would leave a key with no digest (`findIdempotentAttempt`).
        {
          userId: actor.userId,
          action: 'project.create',
          params: { key: request.body.key, idempotency_key: key, body_digest: digest },
        },
      );
      if (result.status === 'exists' && result.project.repo_url !== request.body.repo_url) {
        // A different body under a taken key. The stored-response table technical/08's header
        // implies would replay the first answer; without one, saying so is the honest ending.
        throw new HttpError(
          409,
          'conflict',
          `project key "${request.body.key}" already names a different repository (${result.project.repo_url}); pick another key`,
        );
      }
      if (result.status === 'created') {
        reply.code(201);
      }
      return result.project;
    },
  );

  typed.post(
    '/api/integrations',
    {
      preValidation: requirePermission(guard, 'integration.write'),
      schema: {
        summary: 'Create an integration from credentials already in the process environment',
        description:
          '`secret_refs` maps a provider credential **field** to the name of an environment variable (or its `_FILE` companion, TD-020); the value is read by the server and sealed into `secrets`. No credential crosses this API and none is written to the audit. The name must be one the operator declared in `APP_INTEGRATION_SECRET_ENV` — otherwise 403 `secret_name_not_permitted`, because the name is caller-chosen and the platform’s own variables must never be readable this way. Every URL in `config` — and every URL the provider defaults a left-out field to, such as Sentry’s and Slack’s `base_url` — must name a host the operator declared in `APP_INTEGRATION_HOSTS` and must be `http`/`https` — otherwise 403 `integration_host_not_permitted`, naming the host and the setting, because the host is caller-chosen too and the credential this binding is built with would go there. `config` is then parsed with the provider’s own schema (WP-100): a document it refuses — a required field missing, a key it does not declare, a value of the wrong shape — is 400 `invalid_integration_config` naming each key path, and no row is written. `GET /api/integrations/providers` lists each provider’s fields. Idempotent on `(type, name)`; a name held by a **retired** integration is `409 integration_name_retired` (WP-114).',
        tags: ['org'],
        body: createIntegrationRequestSchema,
        response: {
          200: z.strictObject({ id: z.uuid(), provider: z.string(), name: z.string() }),
          201: z.strictObject({ id: z.uuid(), provider: z.string(), name: z.string() }),
          400: apiErrorSchema,
          403: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const key = requireIdempotencyKey(request);
      const actor = actorOf(request);
      if (request.body.type === 'notification') {
        // TD-039 decision 1: a channel's credential is pasted, never named, and it has its own door.
        throw new HttpError(
          400,
          'notification_channel_not_here',
          'a personal notification channel is created under /api/org/notification-channels, where its credential is pasted once; this endpoint configures the integrations a project binds',
        );
      }
      const digest = await idempotencyGuard(options.database, {
        userId: actor.userId,
        action: 'integration.create',
        key,
        request: request.body,
      });
      const orgId = await ensureOrganisation(options.database);
      const provider = findShippedProvider(request.body.provider);
      if (provider === undefined) {
        throw new HttpError(
          400,
          'provider_not_shipped',
          // Named rather than pointed at a directory: this refusal is what a create form shows an
          // operator who has no integration yet and therefore no setup guide to read (backlog 55).
          `this build does not ship provider "${request.body.provider}"; the shipped ones are ${SHIPPED_PROVIDERS.map((entry) => `${entry.id} (${entry.type})`).join(', ')}`,
        );
      }
      if (provider.type !== request.body.type) {
        throw new HttpError(
          400,
          'invalid_request',
          `provider "${provider.id}" is a ${provider.type} integration, not a ${request.body.type} one`,
        );
      }

      let result: Awaited<ReturnType<typeof createIntegration>>;
      try {
        result = await createIntegration(options.database, {
          orgId,
          integration: {
            type: request.body.type,
            provider: request.body.provider,
            name: request.body.name,
            config: request.body.config as JsonObject,
            secretRefs: (request.body.secret_refs ?? {}) as Readonly<Record<string, string>>,
          },
          provider,
          egress,
          secretSource,
          secretKey: secretAdapters.deriveSecretKey(options.secretKey),
          newId: () => randomUUID(),
          // In the same transaction as the `secrets` and `integrations` inserts — see above.
          audit: {
            userId: actor.userId,
            action: 'integration.create',
            params: integrationCreateAuditParams(request.body, key, digest),
          },
        });
      } catch (error) {
        if (error instanceof ForbiddenSecretNameError) {
          // A name this deployment does not permit. 403 rather than 400: the request is
          // well-formed and the caller is not allowed to ask for it, and the message names the
          // setting an operator changes rather than saying whether the variable exists.
          throw new HttpError(403, 'secret_name_not_permitted', error.message);
        }
        if (error instanceof MissingSecretError) {
          // The variable's **name**, never its value — the name is the operator's own
          // configuration and is exactly what they have to fix.
          throw new HttpError(400, 'missing_secret', error.message);
        }
        throw error;
      }

      if (result.status === 'created') {
        reply.code(201);
      }
      return {
        id: result.integration.id,
        provider: result.integration.provider,
        name: result.integration.name,
      };
    },
  );

  typed.post(
    '/api/integrations/:integration_id/test',
    {
      // `integration.write` (admin) rather than `integration.read` (maintainer): the probe spends a
      // request against a third party with the organisation's credential, and product/11 gives
      // integrations to the admin. It mutates nothing — that is every `testConnection`'s promise —
      // but "read-only" is not the same as "free".
      preValidation: requirePermission(guard, 'integration.write'),
      schema: {
        summary: 'Ask the provider whether this integration’s credential works',
        description:
          'The provider’s own read-only probe (`testConnection`), through `IntegrationActionExecutor` like every other outbound call — so it is audited (BD-003) and takes the account’s rate limit. `ok: false` is a **successful test** reporting a failed connection, not a server error. `detail` is provider text through the integration’s own redactor (TD-012): render it, never execute it. The verdict is stored in `integrations.health`, which is what `GET /api/integrations` publishes. A stored configuration the provider’s schema refuses answers `409 invalid_integration_config` naming the key paths and the `PATCH /api/integrations/:id` that repairs them, before any provider call. A probe still queued behind the account’s budget after ten seconds answers `429 probe_busy` with `Retry-After`; the call is not cancelled, so its verdict lands in `integrations.health` regardless. A retired integration is `409 integration_retired` (WP-114).',
        tags: ['org'],
        params: integrationParamsSchema,
        response: {
          200: testIntegrationResponseSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
          429: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const actor = actorOf(request);
      const integrationId = request.params.integration_id;
      const onboarding = commands();
      /**
       * **A stored row that no longer parses is refused by name before the probe** (WP-100,
       * criterion 4). The prober would build the adapter and throw `BindingLoadError` naming the
       * paths — a 500 to this caller — for a fault the caller can repair; the catalogue answers the
       * same question without constructing anything, and the 409 names the `PATCH` that repairs it.
       */
      const stored = await findIntegrationRow(options.database, integrationId);
      if (stored === undefined || stored.type === 'notification') {
        throw new NotFoundError(`integration ${integrationId}`);
      }
      // A retired integration has no credential to probe with and is never loaded (WP-114).
      assertNotRetired(integrationId, stored.retiredAt);
      const refusal = storedConfigRefusal(
        integrationId,
        stored.config,
        findShippedProvider(stored.provider),
      );
      if (refusal !== null) {
        throw new HttpError(
          409,
          refusal.code,
          refusal.message,
          refusal.paths.map((path) => ({ path, message: 'refused by the provider schema' })),
        );
      }
      /**
       * **The wait is bounded here, because the caller is an HTTP request.**
       *
       * The executor's rate limiter *delays* rather than refusing (`RateLimiter.acquire` "resolves
       * when a concurrency slot **and** a token are available"), and the budget is the account's —
       * shared with the pipeline's own calls, which technical/06 permits and which is the point of
       * one executor per process. For a job that is right: a job that waits is a job that eventually
       * runs. For a *request* it is not: a browser holding a connection open behind an unbounded
       * queue is an outage with no message, so this races the probe against a deadline and answers
       * `429` with `Retry-After` instead. The call the limiter is still holding is not cancelled —
       * it completes, is audited and writes `integrations.health` — so a retry finds the verdict.
       */
      const probe = await Promise.race([
        onboarding.testIntegration(integrationId as never),
        new Promise<'timeout'>((resolve) => {
          setTimeout(() => {
            resolve('timeout');
          }, PROBE_TIMEOUT_MS).unref();
        }),
      ]);
      if (probe === 'timeout') {
        reply.header('retry-after', String(Math.ceil(PROBE_TIMEOUT_MS / 1000)));
        throw new HttpError(
          429,
          'probe_busy',
          `this integration's outbound budget is saturated, so the connection test is still queued behind other calls to the same provider. It will finish and record its verdict in integrations.health; read GET /api/integrations in a moment, or try again`,
        );
      }
      if (probe === null) {
        throw new NotFoundError(`integration ${integrationId}`);
      }
      // A narrow write: `health` only (standing rule 79). `config` belongs to the create and the
      // PATCH, `secret_ids` to the create, and this statement runs while either may be writing.
      await writeIntegrationHealth(options.database, integrationId, {
        ok: probe.ok,
        checkedAt: probe.checkedAt,
        // WP-137: a failed run-credential check is what the stored verdict says when it failed.
        detail: probe.checks.find((check) => !check.ok)?.detail ?? probe.detail,
      });
      await recordHumanAction(options.database, {
        userId: actor.userId,
        action: 'integration.test',
        params: { integration_id: integrationId, ok: probe.ok },
      });
      return {
        ok: probe.ok,
        // `connection`, and since WP-137 `run_credential` for a static run credential.
        checks: probe.checks.map((check) => ({ ...check })),
      };
    },
  );

  /**
   * `PATCH /api/integrations/:id` — the repair criterion 4's refusal points at, and the second
   * writer of `integrations.config` (WP-100, PROGRESS backlog 328).
   *
   * `integration.write` (admin), like the create: the configuration decides where the account's
   * credential is sent. Every check the create makes runs over the **merged** document
   * (`updateIntegrationConfig`), and one `human_actions` row is written per accepted request, in
   * the write's transaction, with the changed key **names** — the audit says what was changed,
   * and a config value is not a credential but is still text an administrator typed.
   *
   * **No `Idempotency-Key`**: technical/08 asks for it on POSTs that create, and this creates
   * nothing — the same `config`/`remove` applied twice is the same document, so a retry cannot make
   * a second anything; it writes a second audit row, which is what it is.
   */
  typed.patch(
    '/api/integrations/:integration_id',
    {
      preValidation: requirePermission(guard, 'integration.write'),
      schema: {
        summary: 'Change an integration’s non-secret configuration',
        description:
          '`config` sets keys and `remove` deletes them; a key named in neither is kept. The merged document goes through every check the create makes: a credential field in `config` is `400 credential_in_config`; a URL on a host outside `APP_INTEGRATION_HOSTS` is `403 integration_host_not_permitted`; a document the provider’s schema refuses is `400 invalid_integration_config` naming the key paths. The stored `health` is reset to `unknown`, because it was a verdict about the configuration this replaced. Credentials are not changed here — `POST /api/integrations/:id/secrets` re-seals them (WP-114). A retired integration is `409 integration_retired`. Admin only; audited.',
        tags: ['org'],
        params: integrationParamsSchema,
        body: patchIntegrationRequestSchema,
        response: {
          200: integrationSummarySchema,
          400: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const actor = actorOf(request);
      const integrationId = request.params.integration_id;
      await refuseNotificationChannel(integrationId);
      const result = await updateIntegrationConfig(options.database, {
        integrationId,
        set: (request.body.config ?? {}) as JsonObject,
        remove: request.body.remove ?? [],
        egress,
        // WP-137: a PATCH into `run_credential: static` compares the sealed run token with the API token.
        secretKey: secretAdapters.deriveSecretKey(options.secretKey),
        audit: {
          userId: actor.userId,
          action: 'integration.config.write',
          params: {
            integration_id: integrationId,
            // WP-282 (TD-031 decision 5, Q124 (a)): the remote-worker opt-in is a trust decision, so
            // its audit row says which way it went — a value from a closed list, never a credential.
            ...remoteRunCredentialAudit(request.body.config, request.body.remove),
          },
        },
      });
      if (result.status === 'not_found') {
        throw new NotFoundError(`integration ${integrationId}`);
      }
      const row = await findIntegrationRow(options.database, integrationId);
      if (row === undefined) {
        throw new NotFoundError(`integration ${integrationId}`);
      }
      // The command's answer does not decrypt anything: `credentials_readable` is the list's (WP-157).
      return integrationSummaryOf(options.database, row, null, new Date());
    },
  );

  /** The summary a re-seal or a retire answers with, read after the write committed. */
  const summaryOf = async (integrationId: string) => {
    const row = await findIntegrationRow(options.database, integrationId);
    if (row === undefined) {
      throw new NotFoundError(`integration ${integrationId}`);
    }
    // Unchecked (`null`): the list answers it, and the SPA re-reads the list after a command.
    return integrationSummaryOf(options.database, row, null, new Date());
  };

  /**
   * `POST /api/integrations/:id/secrets` — re-seal the credentials (WP-114, PROGRESS backlog 331).
   *
   * The create's rules for `secret_refs` exactly — names of environment variables on the
   * operator-declared allow-list, read and sealed by the server — and `integration.write` (admin),
   * like the create: a credential decides what the account can do. **`Idempotency-Key` required**:
   * the effect re-reads the environment and replaces rows, so a retry must be a replay, never a
   * second seal. The claim is taken **with the effect** (`resealIntegrationSecrets`); a request
   * under a key this caller already performed answers from the current row with `performed: false`,
   * and a different body under it is `409 idempotency_key_reused`.
   */
  typed.post(
    '/api/integrations/:integration_id/secrets',
    {
      preValidation: requirePermission(guard, 'integration.write'),
      schema: {
        summary: 'Re-seal an integration’s credentials from the process environment',
        description:
          '`secret_refs` maps a credential **field** to the name of an environment variable (or its `_FILE` companion, TD-020), exactly as on the create: the server reads the value and seals it into `secrets`, and no credential crosses this API or reaches the audit. The name must be on `APP_INTEGRATION_SECRET_ENV` — otherwise 403 `secret_name_not_permitted`; an unset variable is 400 `missing_secret`; a field the provider does not declare is 400. Each named field’s old sealed row is **deleted** and replaced; a field not named keeps its own, and a stored row that cannot be opened is deleted too (it already failed every load). `health` is reset to `unknown`. `Idempotency-Key` is required: a replay re-reads and re-seals nothing and answers `performed: false`. A retired integration is 409 `integration_retired`. Admin only; one `human_actions` row naming the fields, never the values (WP-114).',
        tags: ['org'],
        params: integrationParamsSchema,
        body: resealIntegrationSecretsRequestSchema,
        response: {
          200: resealIntegrationSecretsResponseSchema,
          400: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const key = requireIdempotencyKey(request);
      const actor = actorOf(request);
      const integrationId = request.params.integration_id;
      await refuseNotificationChannel(integrationId);
      const action = 'integration.secrets.write';
      // The digest is over the path's integration and the body: the same refs for another
      // integration under one key is a different request.
      const canonical = { integration_id: integrationId, ...request.body };
      const findAttempt = (query: { userId: string; action: string; key: string }) =>
        findIdempotentAttempt(options.database, query);
      const first = await idempotentReplay(findAttempt, {
        userId: actor.userId,
        action,
        key,
        request: canonical,
      });
      const replay = async () => ({
        integration: await summaryOf(integrationId),
        sealed_fields: Object.keys(request.body.secret_refs).sort(),
        performed: false,
      });
      if (first.replayed) {
        return replay();
      }
      const digest = first.digest ?? configHashOf(canonical);
      let result: Awaited<ReturnType<typeof resealIntegrationSecrets>>;
      try {
        result = await resealIntegrationSecrets(options.database, {
          integrationId,
          secretRefs: request.body.secret_refs as Readonly<Record<string, string>>,
          secretSource,
          secretKey: secretAdapters.deriveSecretKey(options.secretKey),
          newId: () => randomUUID(),
          idempotency: { key, digest },
          audit: { userId: actor.userId, action, params: { integration_id: integrationId } },
        });
      } catch (error) {
        if (error instanceof ForbiddenSecretNameError) {
          throw new HttpError(403, 'secret_name_not_permitted', error.message);
        }
        if (error instanceof MissingSecretError) {
          throw new HttpError(400, 'missing_secret', error.message);
        }
        throw error;
      }
      if (result.status === 'not_found') {
        throw new NotFoundError(`integration ${integrationId}`);
      }
      if (result.status === 'replayed') {
        // A concurrent request under the same key performed first; its digest decides the answer
        // (`409 idempotency_key_reused` for a different body), and nothing was sealed here.
        await idempotentReplay(findAttempt, {
          userId: actor.userId,
          action,
          key,
          request: canonical,
        });
        return replay();
      }
      return {
        integration: await summaryOf(integrationId),
        sealed_fields: [...result.sealedFields],
        performed: true,
      };
    },
  );

  /**
   * `DELETE /api/integrations/:id` — retire the integration (WP-114, PROGRESS backlog 331).
   *
   * Keeps the row (the audit names it), deletes its credentials, and refuses while a binding names
   * it or an unexpired, unconfirmed minted credential of it exists — `retireIntegration` carries the
   * argument and the lock. No `Idempotency-Key`: a `DELETE` is idempotent by itself, and a repeat on
   * a retired row answers `performed: false` and writes nothing.
   */
  typed.delete(
    '/api/integrations/:integration_id',
    {
      preValidation: requirePermission(guard, 'integration.write'),
      schema: {
        summary: 'Retire an integration: destroy its credentials and keep the row for the audit',
        description:
          'Deletes the integration’s sealed credentials and marks it `retired_at`; the row stays, because `integration_actions` names it for every call it made (BD-003). A retired integration is never loaded, is listed as retired by `GET /api/integrations`, and refuses every write (`409 integration_retired`); its name stays taken. Refused `409 integration_bound` while a project binds it (naming the projects) and `409 integration_has_live_credential` while a run credential it minted is unexpired and not confirmed revoked, because that integration is where the revoke is sent (TD-028 decision 10). A repeat on a retired integration answers `performed: false` and changes nothing. Admin only; one `human_actions` row (WP-114).',
        tags: ['org'],
        params: integrationParamsSchema,
        response: {
          200: retireIntegrationResponseSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const actor = actorOf(request);
      const integrationId = request.params.integration_id;
      await refuseNotificationChannel(integrationId);
      const result = await retireIntegration(options.database, {
        integrationId,
        audit: {
          userId: actor.userId,
          action: 'integration.retire',
          params: { integration_id: integrationId },
        },
      });
      if (result.status === 'not_found') {
        throw new NotFoundError(`integration ${integrationId}`);
      }
      return {
        integration: await summaryOf(integrationId),
        destroyed_secrets: result.status === 'retired' ? result.destroyedSecrets : 0,
        performed: result.status === 'retired',
      };
    },
  );

  typed.put(
    '/api/projects/:project_id/config',
    {
      // `project.settings.write` is admin and `project.autonomy.write` is maintainer, so the
      // stricter of the two governs the one endpoint that writes both. A maintainer who only wants
      // to move the dial uses `PUT /api/projects/:id/autonomy` (WP-30), which writes the two
      // autonomy columns and never the configuration document.
      preValidation: requirePermission(guard, 'project.settings.write', { project: projectOf }),
      schema: {
        summary: 'Write this project’s configuration and autonomy dial (the wizard’s step 4)',
        description:
          "The **whole** `.agentic/config.yml` document through the strict schema — an unknown key is refused, never dropped (technical/12). `autonomy_level` is materialised through the domain preset (BD-027), and a document whose `policies.autonomy` disagrees with it is refused rather than silently resolved. `base_hash` is optimistic concurrency: send the `hash` the last read gave you, or omit it to overwrite. The answer's `not_applied` names every key of the document this build parses and does not read (`template_overrides.*.enabled`, `custom_stages`, and a per-stage prompt key whose value names a file outside `.agentic/prompts/`; the prompt files themselves are read since WP-92), with the reason — the write is accepted, never silently inert. A `pipeline.wip` limit above the organisation's maximum is `409 wip_above_organisation`. A write that **raises** a limit in force appends `config.changed` on the project's stream, so the scheduler starts a queued task in the place it opened (S-25.21).",
        tags: ['projects'],
        params: projectParamsSchema,
        body: updateProjectConfigRequestSchema,
        response: {
          200: updateProjectConfigResponseSchema,
          409: apiErrorSchema,
          404: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const projectId = request.params.project_id;
      const actor = actorOf(request);
      const { config, autonomy_level: requested, base_hash: baseHash } = request.body;
      const inDocument = config.policies?.autonomy;
      if (requested !== undefined && inDocument !== undefined && inDocument !== requested) {
        throw new HttpError(
          400,
          'invalid_request',
          `the dial says "${requested}" and policies.autonomy says "${inDocument}"; they have to agree`,
        );
      }
      const level = requested ?? inDocument;
      await refuseWipAboveOrganisation(options.database, projectId, config);
      // S-25.21: the limits admission uses before this write, so a raise is told to the scheduler.
      const wipRaise = options.wipRaise ?? null;
      const wipBefore = wipRaise === null ? null : await wipRaise.limitsInForce(projectId);
      // Materialised at selection time, never at read time (BD-027): the preset's own version is
      // stored beside the level so a release that changes a preset does not silently change a
      // project's effective policies.
      const preset = level === undefined ? null : applyAutonomyPreset(level);
      const stored: JsonObject = {
        ...(config as JsonObject),
        ...(level === undefined
          ? {}
          : {
              policies: {
                ...((config.policies ?? {}) as JsonObject),
                autonomy: level,
              },
            }),
      };
      const hash = configHashOf(stored);
      const result = await writeProjectConfig(options.database, projectId, {
        config: stored,
        hash,
        ...(level === undefined ? {} : { autonomyLevel: level }),
        ...(baseHash === undefined ? {} : { baseHash }),
      });
      if (result.status === 'not_found') {
        throw new NotFoundError(`project ${projectId}`);
      }
      if (result.status === 'conflict') {
        throw new HttpError(
          409,
          'config_conflict',
          `this project's configuration has moved since you read it (its hash is now ${result.currentHash ?? 'unconfigured'}); re-read it and apply your change again`,
        );
      }
      await recordHumanAction(options.database, {
        userId: actor.userId,
        action: 'project.config.write',
        params: {
          project_id: projectId,
          hash,
          ...(level === undefined
            ? {}
            : {
                autonomy_level: level,
                autonomy_preset_version: AUTONOMY_PRESET_VERSION,
                // The materialised policies, so the audit records what the dial *meant* at the time
                // rather than only which word was chosen (BD-027's whole point).
                probation_tasks: preset?.probationTasks ?? null,
                plan_approval: preset?.planApproval ?? null,
              }),
        },
      });
      // S-25.21 (BACKLOG 1369): a limit in force that rose opens a place the scheduler hears of
      // only through an event — appended after the write committed, on the project's stream.
      if (wipRaise !== null) {
        await recordProjectWipRaise(wipRaise, {
          projectId,
          before: wipBefore,
          userId: actor.userId,
          log: request.log,
        });
      }
      // WP-91: accepted, and never silently inert — every key this build parses and does not read
      // is named with the reason, as the repository read names the file's (the row's ruling).
      const { version: _version, ...values } = config;
      return {
        hash,
        autonomy_level: level ?? 'unchanged',
        not_applied: [...settingsNotApplied(values)],
      };
    },
  );

  typed.post(
    '/api/projects/:project_id/discovery',
    {
      preValidation: requirePermission(guard, 'discovery.run', { project: projectOf }),
      schema: {
        summary: 'Start the Discovery agent on this project (the wizard’s step 2)',
        description:
          'Creates a one-off task on the `discovery` template and enqueues its single read-only agent stage, so the run is budgeted, transcribed and cost-accounted exactly like every other run. Idempotent on the project: a second call answers `started: false` with the task the first one created, because re-running discovery would spend a second budget for the same question. Follow the task with `GET /api/tasks/:id`.',
        tags: ['projects'],
        params: projectParamsSchema,
        response: {
          200: startDiscoveryResponseSchema,
          202: startDiscoveryResponseSchema,
          409: apiErrorSchema,
          503: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const key = requireIdempotencyKey(request);
      const projectId = request.params.project_id;
      // The body is empty, so the request *is* the project the path names: a key reused for a
      // different project is the reuse this guard exists to catch. Claimed before the command runs
      // (WP-67), because the effect is a pipeline transaction this route does not hold.
      const actor = actorOf(request);
      const replay = await claimIdempotentAttempt(attemptRecords, {
        userId: actor.userId,
        action: 'project.discovery.start',
        key,
        request: { project_id: projectId },
      });
      if (replay.replayed) {
        const taskId = replay.previous?.task_id;
        if (typeof taskId !== 'string') {
          throw new HttpError(
            409,
            'idempotency_key_reused',
            'this Idempotency-Key has already started discovery, and the attempt that did predates the task id being audited; use a new key',
          );
        }
        return {
          task_id: taskId,
          started: false,
          detail: 'this Idempotency-Key already started this project’s discovery; follow the task',
        };
      }
      return replay.run(async (effectReturned) => {
        if ((await findProjectById(options.database, projectId)) === null) {
          throw new NotFoundError(`project ${projectId}`);
        }
        let result: Awaited<ReturnType<OnboardingCommands['startDiscovery']>>;
        try {
          result = await commands().startDiscovery({
            projectId: projectId as never,
            userId: actor.userId as never,
          });
        } catch (error) {
          if (error instanceof OnboardingUnavailableError) {
            throw new HttpError(503, 'onboarding_unavailable', error.message);
          }
          throw error;
        }
        if (result.status === 'unavailable') {
          throw new HttpError(409, 'discovery_unavailable', result.detail);
        }
        if (result.status === 'started') {
          // A task exists now; `already_started` performed nothing and gives the key back.
          effectReturned();
          await recordHumanAction(options.database, {
            userId: actor.userId,
            action: 'project.discovery.start',
            params: {
              project_id: projectId,
              task_id: result.taskId,
              idempotency_key: key,
              body_digest: replay.digest,
            },
            taskId: result.taskId,
          });
          reply.code(202);
        }
        return {
          task_id: result.taskId,
          started: result.status === 'started',
          detail: result.detail,
        };
      });
    },
  );
  /**
   * product/06 step 3, the business interview (WP-64).
   *
   * One queued knowledge proposal per answered or not-applicable section, source `human` — never a
   * commit: the proposal queue's decision and its merge request are the only way a page reaches the
   * repository (`onboarding/interview.ts` in the application ring carries the argument, the bounds
   * and the redaction). `kb.write` (maintainer), the knowledge base's own write permission.
   *
   * It creates, so `Idempotency-Key` is required; and it has **no natural key** to re-read — two
   * interviews of one project are two sets of proposals — so a replay is answered from the recorded
   * attempt (`idempotentReplay`, the task commands' shape) with `performed: false` and nothing
   * written again. The `human_actions` row carries the sections, the proposal ids and the redaction
   * count, **never an answer**: the text is untrusted and lives in the redacted proposal rows. It is
   * written **in the proposals' transaction**, together with the key's `command_idempotency` row
   * (WP-67; an advisory lock until then), so a crash cannot leave proposals without their audit row
   * and two racing submits queue the pages once.
   */
  typed.post(
    '/api/projects/:project_id/interview',
    {
      preValidation: requirePermission(guard, 'kb.write', { project: projectOf }),
      schema: {
        summary: 'Record the business interview (the wizard’s step 3) as knowledge proposals',
        description:
          'product/19 §8’s eight sections, each optional: absent skips it, `answered` carries the interviewee’s text, `not_applicable` marks it as not applying to this project. Every answered or not-applicable section becomes one knowledge proposal in the queue (source `human`), never a commit; approving it opens a merge request like any other proposal. Answers are redacted, then cut to their cap, and a cut is announced in the page. Requires `Idempotency-Key`; a replay answers `performed: false` and writes nothing.',
        tags: ['projects'],
        params: projectParamsSchema,
        body: businessInterviewRequestSchema,
        response: {
          200: businessInterviewResponseSchema,
          201: businessInterviewResponseSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
          503: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const key = requireIdempotencyKey(request);
      const projectId = request.params.project_id;
      const actor = actorOf(request);
      const action = 'project.interview.record';
      const replay = await idempotentReplay(
        (query) => findIdempotentAttempt(options.database, query),
        {
          userId: actor.userId,
          action,
          key,
          request: { project_id: projectId, answers: request.body.answers },
        },
      );
      if (replay.replayed) {
        const recorded = businessInterviewResponseSchema.shape.pages.safeParse(
          replay.previous?.pages,
        );
        return { performed: false, pages: recorded.success ? recorded.data : [] };
      }
      if ((await findProjectById(options.database, projectId)) === null) {
        throw new NotFoundError(`project ${projectId}`);
      }
      const result = await commands()
        .recordInterview({
          projectId: projectId as never,
          userId: actor.userId as never,
          answers: request.body.answers,
          // Written in the proposals' own transaction, never after it (WP-64 review round 1).
          audit: {
            action,
            key,
            params: { project_id: projectId, idempotency_key: key, body_digest: replay.digest },
          },
        })
        // WP-109 (backlog 357): a lost race is retried in place; four in a row is a retryable 409.
        .catch((error: unknown) => {
          throw projectStreamContention(error) ?? error;
        });
      if (result.status === 'not_found') {
        throw new NotFoundError(`project ${projectId}`);
      }
      if (result.status === 'replayed') {
        // A concurrent submit under this key committed first: answer from its record.
        const previous = await findIdempotentAttempt(options.database, {
          userId: actor.userId,
          action,
          key,
        });
        const recorded = businessInterviewResponseSchema.shape.pages.safeParse(
          previous?.params.pages,
        );
        return { performed: false, pages: recorded.success ? recorded.data : [] };
      }
      const pages = result.pages.map((page) => ({
        proposal_id: page.proposalId,
        section: page.section,
        target_path: page.targetPath,
        status: page.status,
        truncated: page.truncated,
      }));
      reply.code(201);
      return { performed: true, pages };
    },
  );
};
