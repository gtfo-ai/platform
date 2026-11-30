/**
 * HTTP and SSE DTOs — docs/technical/08-api-and-realtime.md.
 *
 * REST + SSE on one origin; OpenAPI is generated from these route schemas at WP-06, and the SPA
 * client from the OpenAPI document. Every mutating endpoint is a command with an imperative name.
 *
 * Request bodies are strict: an unknown key is a client bug and is reported as one rather than
 * being dropped. Query DTOs are strict too, so a mistyped filter cannot silently widen a result
 * set.
 */
import * as z from 'zod';
import {
  acceptanceCriterionSchema,
  artifactRefSchema,
  askAnswerCitationSchema,
  kbHealthReportFindingSchema,
  MAX_BREAKDOWN_CHILDREN,
  shadowReportDataSchema,
} from './artifacts.js';
import {
  agentRoleSchema,
  artifactTypeSchema,
  autonomyLevelSchema,
  EXECUTION_ASSIGNEE_WINDOW_MAX_SECONDS,
  EXECUTION_FALLBACK_AFTER_MAX_SECONDS,
  EXECUTION_OFFER_TIMEOUT_MAX_SECONDS,
  EXECUTION_OFFER_TIMEOUT_MIN_SECONDS,
  effortSchema,
  executionModeSchema,
  executionPreferenceSchema,
  gitBranchNameSchema,
  httpUrlSchema,
  idSchema,
  integrationTypeSchema,
  isoDateSchema,
  isoDateTimeSchema,
  knowledgeProposalStatusSchema,
  MAX_PROPOSAL_DELTA_BYTES,
  MAX_TICKET_SEARCH_QUERY_CHARS,
  MAX_TICKET_SEARCH_RESULTS,
  MAX_TICKET_STATUSES,
  mergeRequestRefSchema,
  nonEmptyStringSchema,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  pathPatternSchema,
  personalNotificationClassSchema,
  runStatusSchema,
  runTerminalReasonSchema,
  sequenceSchema,
  severitySchema,
  sizeSchema,
  slugSchema,
  stageIdSchema,
  taskModeSchema,
  taskStateSchema,
  templateIdSchema,
  ticketRefSchema,
  ticketStatusSchema,
  ticketSuggestionSchema,
  timeOfDaySchema,
  unitIntervalSchema,
  urlSchema,
  usdSchema,
  userRoleSchema,
} from './common.js';
import {
  agenticConfigSchema,
  MAX_BOOTSTRAP_MERGE_REQUESTS,
  organisationSettingsSchema,
  riskClassSchema,
} from './config.js';
import { domainEventTypeSchema, ticketIntakeSkipReasonSchema } from './events.js';
import { liveDomainEventSchema, liveDomainEventTypeSchema } from './live-events.js';
import { taskStageOutcomeSchema, taskStageStateSchema } from './pipeline.js';
import {
  approvalViewSchema,
  autonomyPoliciesSchema,
  budgetRecordSchema,
  budgetWindowSchema,
  ciPipelineStatusSchema,
  configSourceSchema,
  contextPackRecordSchema,
  feedbackRecordSchema,
  humanTimeKindSchema,
  jsonObjectSchema,
  jsonValueSchema,
  knowledgeProposalRecordSchema,
  offerWaitingSchema,
  projectRecordSchema,
  providerSyncSchema,
  questionRecordSchema,
  runRecordSchema,
  sha256HexSchema,
  taskMergeSchema,
  taskOwnerViewSchema,
  taskRecordSchema,
} from './records.js';
import { transcriptEventSchema } from './transcript.js';
import { workerClaimBlockersSchema } from './worker-claim-blockers.js';

// ── Envelopes ────────────────────────────────────────────────────────────────

/** Problem shape returned by every non-2xx response. */
export const apiErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/, 'expected a lower_snake_case machine-readable error code'),
    message: nonEmptyStringSchema,
    /** Field-level detail, e.g. the zod issue list of a rejected body. */
    details: z.array(z.strictObject({ path: z.string(), message: z.string() })).optional(),
  }),
});

/** Opaque cursor pagination; `next_cursor` is null on the last page. */
export const paginationQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: nonEmptyStringSchema.optional(),
});

const page = <T extends z.ZodType>(item: T) =>
  z.strictObject({ items: z.array(item), next_cursor: nonEmptyStringSchema.nullable() });

// ── Org, users, integrations ─────────────────────────────────────────────────

export const versionResponseSchema = z.strictObject({
  version: nonEmptyStringSchema,
  commit: nonEmptyStringSchema.nullable(),
  built_at: isoDateTimeSchema.nullable(),
});

/**
 * `GET /api/setup-state` — the one fact the sign-in page needs before anybody signs in (WP-291).
 *
 * `first_sign_in_pending` is `true` only while **no account has ever signed in** on this instance,
 * which is the condition under which the sign-in page names `APP_BOOTSTRAP_ADMIN_EMAIL`. It is
 * public, so it is deliberately one bit and nothing more: technical/08 records the disclosure.
 */
export const setupStateResponseSchema = z.strictObject({
  first_sign_in_pending: z.boolean(),
});

export const healthResponseSchema = z.strictObject({
  status: z.enum(['ok', 'degraded', 'down']),
  checks: z.record(z.string(), z.enum(['ok', 'degraded', 'down'])),
  /**
   * Why a check is not `ok`, where the check says: `claimants: "unclaimed"` (WP-277) — no claimant is
   * composed here or connected, and an offer has waited past the bound — or `"unknown"`;
   * `schema: "ahead_additive"` (WP-272, TD-032 decision 2) — the database carries migrations this
   * build does not ship, every one of them additive, and the build serves it. Absent when nothing is
   * said.
   */
  details: z.record(z.string(), z.enum(['unclaimed', 'unknown', 'ahead_additive'])).optional(),
  /**
   * **Who claims agent runs** (WP-277, TD-031 decision 13): `server` when this process composes the
   * server claimant **or another process of the instance runs one** (its `server_claimants` row is
   * fresh — WP-281, backlog 722), `workers: <n>` when remote workers are connected (seen in the last
   * 60 s), or
   * `none`. `none` is **not** degraded by itself — a `workers_only` core with no worker online is a
   * valid state — only when an offer has waited past the bound (`oldest_unclaimed_offer`).
   */
  claimants: z
    .union([z.literal('server'), z.literal('none'), z.string().regex(/^workers: \d+$/)])
    .optional(),
  /** The oldest open offer that has waited past the bound with no claimant (WP-277). */
  oldest_unclaimed_offer: z
    .strictObject({
      run_id: idSchema,
      offered_at: isoDateTimeSchema,
      waited_seconds: z.number().nonnegative(),
    })
    .optional(),
});

export const userSummarySchema = z.strictObject({
  id: idSchema,
  email: z.email(),
  name: nonEmptyStringSchema.nullable(),
  role: userRoleSchema,
  status: z.enum(['active', 'invited', 'disabled']),
});

// ── Invite links (TD-022's 2026-11-26 amendment) ─────────────────────────────

/** How long a link may be valid, in hours: one hour to thirty days. */
export const INVITE_VALID_FOR_HOURS_MIN = 1;
export const INVITE_VALID_FOR_HOURS_MAX = 720;
export const INVITE_VALID_FOR_HOURS_DEFAULT = 24;
/** The longest name an account accepted from a link may carry. */
export const INVITE_NAME_MAX_LENGTH = 128;

/**
 * A link's state, as the database's `now()` reads it: `pending` until it is accepted, revoked or
 * past `expires_at`. An accepted (or revoked) link stays that whatever the time.
 */
export const inviteStateSchema = z.enum(['pending', 'accepted', 'expired', 'revoked']);

/**
 * The token as it travels in a POST body — never in a URL (the link carries it in the fragment).
 * A creation answers 43 base64url characters; anything of the alphabet up to 128 is looked up, so
 * a mangled link reads as an unknown one (`404 invite_not_found`) rather than a malformed request.
 */
export const inviteTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** `POST /api/org/users/invites` — role defaults to member, validity to 24 hours. */
export const createInviteRequestSchema = z.strictObject({
  role: userRoleSchema.optional(),
  valid_for_hours: z
    .number()
    .int()
    .min(INVITE_VALID_FOR_HOURS_MIN)
    .max(INVITE_VALID_FOR_HOURS_MAX)
    .optional(),
});

/** One link as the administrator's list shows it. Never the token, never its hash. */
export const inviteSummarySchema = z.strictObject({
  id: idSchema,
  role: userRoleSchema,
  state: inviteStateSchema,
  created_at: isoDateTimeSchema,
  created_by: idSchema.nullable(),
  expires_at: isoDateTimeSchema,
  accepted_at: isoDateTimeSchema.nullable(),
  accepted_user_id: idSchema.nullable(),
  revoked_at: isoDateTimeSchema.nullable(),
});

/** The creation's answer: the link, **once** — `<APP_BASE_URL origin>/invite#<token>`. */
export const inviteCreatedSchema = z.strictObject({
  invite: inviteSummarySchema,
  url: z.url(),
});

export const inviteListSchema = z.strictObject({ items: z.array(inviteSummarySchema) });

/** `POST /api/invites/inspect` — reading a link never consumes it. */
export const inviteInspectRequestSchema = z.strictObject({ token: inviteTokenSchema });

export const inviteInspectResponseSchema = z.strictObject({
  role: userRoleSchema,
  state: inviteStateSchema,
  expires_at: isoDateTimeSchema,
});

/**
 * `POST /api/invites/accept` — the password bounds are checked here, because Better Auth's
 * `create-user` checks no length.
 */
export const inviteAcceptRequestSchema = z.strictObject({
  token: inviteTokenSchema,
  email: z.email().max(254),
  name: z.string().trim().min(1).max(INVITE_NAME_MAX_LENGTH),
  password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
});

export const inviteAcceptedSchema = z.strictObject({
  user_id: idSchema,
  email: z.email(),
  role: userRoleSchema,
});

/** `GET /api/org/users` — the org's user list. */
export const orgUsersResponseSchema = z.strictObject({ items: z.array(userSummarySchema) });

/**
 * One row of `config_audit` (technical/03): an append-only record of a human configuration
 * change. `diff` is opaque to the API — secret values appear in it as the literal `"changed"`,
 * which is the writer's job, not the reader's.
 */
export const auditEntrySchema = z.strictObject({
  id: idSchema,
  entity_type: nonEmptyStringSchema,
  entity_id: idSchema.nullable(),
  user_id: idSchema.nullable(),
  diff: jsonObjectSchema,
  created_at: isoDateTimeSchema,
});

export const orgAuditQuerySchema = paginationQuerySchema.extend({
  entity_type: nonEmptyStringSchema.optional(),
});

export const orgAuditResponseSchema = page(auditEntrySchema);

/**
 * How long a piece of evidence about an integration counts as **now** (S-25.3, product/08's
 * 2026-11-06 amendment): 24 hours. A call, a delivery or a probe older than this says what was true
 * then, so an integration with nothing newer reads `not_checked_recently` — never `working`. A day,
 * because a project that runs tickets talks to its tracker and its git host many times a day, and a
 * quiet weekend should not alarm anybody.
 */
export const INTEGRATION_HEALTH_STALE_AFTER_HOURS = 24;

/**
 * What the platform knows about an integration **now**, read from its traffic (S-25.3):
 *
 * - `working` — inside the stale bound, the newest outbound call (or probe) succeeded, or there was
 *   no outbound call and a verified inbound delivery arrived;
 * - `degraded` — the newest outbound call (or probe) inside the bound failed, and an earlier one
 *   inside it succeeded;
 * - `failing` — outbound calls (or probes) inside the bound failed and none succeeded;
 * - `not_checked_recently` — nothing inside the bound, something before it;
 * - `never_checked` — no call, delivery or probe on record.
 *
 * `basis` names what decided it (`call`, `delivery` or `probe`) and `at` is its instant — for
 * `not_checked_recently`, the newest evidence of any age. Both are `null` for `never_checked`.
 */
export const integrationCurrentHealthSchema = z.strictObject({
  status: z.enum(['working', 'degraded', 'failing', 'not_checked_recently', 'never_checked']),
  basis: z.enum(['call', 'delivery', 'probe']).nullable(),
  at: isoDateTimeSchema.nullable(),
});

/** The longest failed-call message an integration's activity publishes (S-25.20). */
export const MAX_INTEGRATION_CALL_ERROR_CHARS = 500;

/**
 * One project that binds an integration, and what it uses it for (S-25.3). `uses` are the
 * provider's own identifying settings for that project — its label in platform words, its value as
 * configured (operator text, rendered as text): *Tickets from* `AUT`, *Picked up with label*
 * `agentic`. Empty when the provider declares none or none is set. Never a credential field.
 */
export const integrationUserSchema = z.strictObject({
  project_id: idSchema,
  project_key: nonEmptyStringSchema,
  project_name: nonEmptyStringSchema,
  uses: z.array(z.strictObject({ label: nonEmptyStringSchema, value: nonEmptyStringSchema })),
});

export const integrationSummarySchema = z.strictObject({
  id: idSchema,
  type: integrationTypeSchema,
  provider: nonEmptyStringSchema,
  name: nonEmptyStringSchema,
  /** Non-secret configuration only; secret values never leave the server (technical/03). */
  config: jsonObjectSchema,
  health: z.strictObject({
    status: z.enum(['ok', 'degraded', 'down', 'unknown']),
    checked_at: isoDateTimeSchema.nullable(),
    detail: z.string().nullable(),
  }),
  /**
   * Why the stored `config` would be refused by the provider's own schema, or `null` when it
   * parses (WP-100, PROGRESS backlog 328).
   *
   * A row written before the create parsed its configuration can fail at every binding load and
   * every connection test, and the list is where an operator finds it — so the refusal is part of
   * the read rather than a 500 or a silent row. `paths` are key paths, never values; `message` is
   * platform text that names the paths and the `PATCH /api/integrations/:id` that repairs them.
   * `null` too for a provider this build does not ship, whose schema is unknown here.
   */
  config_refusal: z
    .strictObject({
      code: z.literal('invalid_integration_config'),
      message: nonEmptyStringSchema,
      paths: z.array(nonEmptyStringSchema),
    })
    .nullable(),
  /**
   * When `DELETE /api/integrations/:id` retired it, or `null` while it is live (WP-114, PROGRESS
   * backlog 331). A retired integration's credentials are destroyed, it is never loaded and it
   * refuses every write; the row stays because the audit names the credential each call used.
   */
  retired_at: isoDateTimeSchema.nullable(),
  /**
   * Whether the platform can decrypt this integration's sealed credentials (WP-157 (a), PROGRESS
   * backlog 413). Decided server-side by the same loader that withholds a project's prompt files
   * (`packages/integrations/src/bindings/loader.ts`), and it says **whether**, never what: no value
   * and no store reason is carried.
   *
   * Answered for a live organisation **communication** account only, because that is the account
   * whose broken credential reaches every project at once. `null` for every other row — a retired
   * one, an account of another type (whose consequence is per project and is shown on that
   * project's settings card), or a process that composed no check — and `null` is *not checked*,
   * never *readable*.
   */
  credentials_readable: z.boolean().nullable(),
  /**
   * The consequence of `credentials_readable: false`, in platform text — *the prompt files of every
   * project are withheld* — or `null` whenever `credentials_readable` is not `false`.
   */
  credentials_consequence: nonEmptyStringSchema.nullable(),
  /**
   * Its traffic (S-25.3): the newest outbound call the platform made through it that reached the
   * provider (`ok` or `failed` in `integration_actions`; shadow `would_have` and idempotent
   * `replayed` rows reached nobody and are not evidence), and the newest **verified** inbound
   * delivery (`inbox`). `null` where there is none. `health` above is the last *Test connection*
   * alone; this is what happened since.
   */
  activity: z.strictObject({
    /**
     * `error` (S-25.20): for a **failed** last call, what failed — the message of that call's
     * `integration.action.failed` event, which `IntegrationActionExecutor` wrote **redacted** and
     * bounded (never provider text read again), cut here at {@link MAX_INTEGRATION_CALL_ERROR_CHARS}
     * with `message_cut` saying so; `null` for a call that succeeded, or a failed one whose event
     * holds no message. Rendered as untrusted text (BD-022).
     */
    last_call: z
      .strictObject({
        at: isoDateTimeSchema,
        ok: z.boolean(),
        error: z
          .strictObject({
            message: z.string().min(1).max(MAX_INTEGRATION_CALL_ERROR_CHARS),
            message_cut: z.boolean(),
          })
          .nullable(),
      })
      .nullable(),
    last_delivery_at: isoDateTimeSchema.nullable(),
  }),
  /** Derived server-side from `activity` and `health` against the stale bound (S-25.3). */
  current_health: integrationCurrentHealthSchema,
  /** The projects that bind it, by key, with what each uses it for (S-25.3). */
  used_by: z.array(integrationUserSchema),
});

/**
 * One configuration field of a provider, as the create form renders it (WP-100).
 *
 * Read off the provider's own schema by `packages/integrations/src/catalogue.ts`, never copied into
 * the SPA. Credential fields are **not** here: they are `secret_fields` and are configured as
 * environment-variable names (`secret_refs`, TD-020).
 */
/**
 * What a configuration field's value is, read off the provider's own schema (WP-114, PROGRESS
 * backlog 332) — so a form renders a typed control and sends a typed value. `other` is a shape the
 * catalogue does not name: a form offers no control for it and leaves it to the `PATCH`.
 */
export const integrationConfigFieldKindSchema = z.enum([
  'string',
  'integer',
  'number',
  'boolean',
  'string_list',
  'choice',
  'other',
]);

export const integrationProviderConfigFieldSchema = z.strictObject({
  name: nonEmptyStringSchema,
  /** The schema refuses a document without it and supplies no default. */
  required: z.boolean(),
  /** Set on the account only, never on a project's binding (`accountOnlyFields`). */
  account_only: z.boolean(),
  kind: integrationConfigFieldKindSchema,
  /** The values a `choice` field accepts, in the schema's order; `[]` for every other kind. */
  choices: z.array(z.union([z.string(), z.number()])),
});

export const integrationProviderSchema = z.strictObject({
  id: nonEmptyStringSchema,
  type: integrationTypeSchema,
  display_name: nonEmptyStringSchema,
  /** Credential fields, each configured by naming an environment variable in `secret_refs`. */
  secret_fields: z.array(nonEmptyStringSchema),
  /** Every non-credential field the provider's schema declares, in declaration order. */
  config_fields: z.array(integrationProviderConfigFieldSchema),
});

/** `GET /api/integrations/providers` — the providers this build ships (WP-100). */
export const integrationProvidersResponseSchema = z.strictObject({
  items: z.array(integrationProviderSchema),
});

/**
 * `PATCH /api/integrations/:id` — change an integration's non-secret configuration (WP-100).
 *
 * `config` sets keys and `remove` deletes them; a key the request names in neither is kept. Two
 * lists rather than JSON merge-patch's `null`, because `null` is a value several provider fields
 * accept (Jira's `pickup_label: null` turns label pickup off) and a delete spelled as a value could
 * not set it. The merged document is parsed with the provider's schema before it is written.
 */
export const patchIntegrationRequestSchema = z
  .strictObject({
    config: jsonObjectSchema.optional(),
    remove: z.array(nonEmptyStringSchema).optional(),
  })
  .refine((body) => body.config !== undefined || body.remove !== undefined, {
    message: 'send `config`, `remove` or both',
  });

/**
 * `GET /api/integrations` — the account list (WP-15h part 2).
 *
 * No `next_cursor`: an organisation has a handful of integrations and the client does not
 * paginate it. It was composed in `apps/web/src/api/endpoints.ts` until the route existed, which
 * is exactly what **Q45** said to do with it — *"move it into `packages/contracts` when the work
 * package that implements the route lands"* — so the shape is unchanged and now has one home.
 */
export const integrationsResponseSchema = z.strictObject({
  items: z.array(integrationSummarySchema),
  /**
   * Whether the **caller** may create, change, test, re-credential and retire integrations —
   * `integration.write` over their organisation role, the write routes' own `can()` (S-23.23). The
   * screens offer those controls only then; the routes refuse everyone else regardless. A reader
   * handed a list without it (a fake, an older server) reads `false`: absent never offers a write.
   */
  can_write: z.boolean().default(false),
});

export const createIntegrationRequestSchema = z.strictObject({
  type: integrationTypeSchema,
  provider: nonEmptyStringSchema,
  name: nonEmptyStringSchema,
  config: jsonObjectSchema,
  /**
   * Credential **field** → the name of the environment variable holding its value. Never a value.
   *
   * A record and not a list, which is a change WP-21 made when it served the route: a list says
   * *which* names to read and not which field each one fills, and a provider with two credential
   * fields — GitLab's API token and its webhook secret — cannot be configured from one. The server
   * reads each name from its own environment (or the `_FILE` companion, TD-020) and seals the
   * value into `secrets`, so no credential crosses this API (BD-002).
   *
   * A field the provider does not declare is refused rather than sealed: it would store a value
   * the binding loader will never merge.
   */
  secret_refs: z.record(nonEmptyStringSchema, nonEmptyStringSchema).optional(),
});

/**
 * `POST /api/integrations/:id/secrets` — re-seal an integration's credentials (WP-114, PROGRESS
 * backlog 331). The shape of the create's `secret_refs`: credential **field** → the name of the
 * environment variable the server reads the new value from (TD-020), on the operator-declared
 * `APP_INTEGRATION_SECRET_ENV` allow-list. Never a value. A field the request names replaces that
 * field's sealed row; a field it does not name keeps its own.
 */
export const resealIntegrationSecretsRequestSchema = z.strictObject({
  secret_refs: z
    .record(nonEmptyStringSchema, nonEmptyStringSchema)
    .refine((refs) => Object.keys(refs).length > 0, {
      message: 'name at least one credential field',
    }),
});

export const resealIntegrationSecretsResponseSchema = z.strictObject({
  integration: integrationSummarySchema,
  /** The credential fields this request re-sealed — names, never values. */
  sealed_fields: z.array(nonEmptyStringSchema),
  /** `false` when the `Idempotency-Key` had already performed this re-seal: nothing was read again. */
  performed: z.boolean(),
});

/** `DELETE /api/integrations/:id` — retire an integration (WP-114, PROGRESS backlog 331). */
export const retireIntegrationResponseSchema = z.strictObject({
  integration: integrationSummarySchema,
  /** How many sealed credentials this request destroyed; `0` on a repeat. */
  destroyed_secrets: z.int().nonnegative(),
  /** `false` when the integration was already retired: nothing changed. */
  performed: z.boolean(),
});

export const testIntegrationResponseSchema = z.strictObject({
  ok: z.boolean(),
  checks: z.array(
    z.strictObject({ name: nonEmptyStringSchema, ok: z.boolean(), detail: z.string() }),
  ),
});

// ── Personal notification channels (BD-036, TD-039 decision 2) ──────────────

/**
 * The longest credential value a notification channel accepts (TD-039 decision 2). A value past it
 * is a 400 whose body carries the field's path and zod's message only, never the value.
 */
export const NOTIFICATION_SECRET_MAX_CHARS = 4096;

/**
 * A pasted credential **value** — the one place an integration credential crosses this API
 * (BD-002's and TD-020's 2026-11-30 amendments). Never echoed, logged, audited or read back: it is
 * sealed into `secrets` in the request's transaction, and every read answers `{set, updated_at}`.
 */
export const notificationSecretValueSchema = z.string().min(1).max(NOTIFICATION_SECRET_MAX_CHARS);

/** Credential field → pasted value. A field the provider does not declare is refused. */
export const notificationSecretsSchema = z.record(
  z.string().min(1).max(64),
  notificationSecretValueSchema,
);

/** Whether a credential field holds a sealed value, and since when — never the value. */
export const notificationSecretStateSchema = z.strictObject({
  set: z.boolean(),
  updated_at: isoDateTimeSchema.nullable(),
});

/** One configured channel, as an administrator reads it: non-secret configuration only. */
export const notificationChannelSchema = z.strictObject({
  id: idSchema,
  provider: nonEmptyStringSchema,
  config: jsonObjectSchema,
  /** Every declared credential field, `set: false` for one with no sealed value. */
  secrets: z.record(nonEmptyStringSchema, notificationSecretStateSchema),
  /** The last *Send test*'s verdict, its detail redacted; `unknown` before the first. */
  health: integrationSummarySchema.shape.health,
  created_at: isoDateTimeSchema,
  updated_at: isoDateTimeSchema,
  /** When DELETE retired it (credentials destroyed, row kept for the audit); `null` while live. */
  retired_at: isoDateTimeSchema.nullable(),
});

/** One shipped notification provider and its channel, if one was ever saved. */
export const notificationChannelProviderSchema = z.strictObject({
  id: nonEmptyStringSchema,
  display_name: nonEmptyStringSchema,
  secret_fields: z.array(nonEmptyStringSchema),
  config_fields: z.array(integrationProviderConfigFieldSchema),
  channel: notificationChannelSchema.nullable(),
});

/** `GET /api/org/notification-channels` — one entry per shipped notification provider. */
export const notificationChannelsResponseSchema = z.strictObject({
  items: z.array(notificationChannelProviderSchema),
});

/** `POST /api/org/notification-channels` — the provider, its configuration, its credentials. */
export const createNotificationChannelRequestSchema = z.strictObject({
  provider: nonEmptyStringSchema,
  config: jsonObjectSchema.optional(),
  secrets: notificationSecretsSchema,
});

/**
 * `PATCH /api/org/notification-channels/:id` — `config` sets keys, `remove` deletes them, and a
 * credential field in `secrets` replaces its sealed value. **A field left out keeps its value**
 * (TD-039 decision 2: omit = keep); an empty value is refused, never read as "clear".
 */
export const patchNotificationChannelRequestSchema = z
  .strictObject({
    config: jsonObjectSchema.optional(),
    remove: z.array(nonEmptyStringSchema).optional(),
    secrets: notificationSecretsSchema.optional(),
  })
  .refine(
    (body) => body.config !== undefined || body.remove !== undefined || body.secrets !== undefined,
    { message: 'send `config`, `remove`, `secrets` or several' },
  );

/** What a create or a change answers: the channel, and whether this request performed it. */
export const notificationChannelWriteResponseSchema = z.strictObject({
  channel: notificationChannelSchema,
  /** `false` when the `Idempotency-Key` had already performed this request: nothing was sealed. */
  performed: z.boolean(),
});

/** `DELETE /api/org/notification-channels/:id` — retire: credentials destroyed, row kept. */
export const retireNotificationChannelResponseSchema = z.strictObject({
  channel: notificationChannelSchema,
  destroyed_secrets: z.int().nonnegative(),
  performed: z.boolean(),
});

/** `POST /api/org/notification-channels/:id/test` — the admin's *Send test* (TD-039 decision 8). */
export const testNotificationChannelResponseSchema = z.strictObject({
  ok: z.boolean(),
  checked_at: isoDateTimeSchema,
  /** One line, redacted with the channel's own credentials; render it as text. */
  detail: z.string(),
});

/**
 * `POST /api/me/email-verification` — the *Verify your email* link was sent to the caller's own
 * address (TD-039 decision 4, S-31.2). The link is never in the answer: it reaches the person only
 * through their mailbox, which is what proving the address means.
 */
export const emailVerificationRequestedSchema = z.strictObject({
  /** The address the link went to — the caller's own, the only one it can go to. */
  email: nonEmptyStringSchema,
  /** How long the link is valid. */
  expires_in_seconds: z.int().positive(),
});

// ── A person's own notifications (BD-036, TD-039 decisions 5–6, S-31.5) ─────

/**
 * Where a person stands on one configured channel, as their settings show it:
 *
 *  - `ready` — a message reaches them;
 *  - `unverified` — email: their address is not verified, so nothing is sent (TD-039 decision 4);
 *  - `not_linked` — Telegram or Slack: they have not linked an account on this channel;
 *  - `unreachable` — the provider refused them before (a Telegram user who blocked the bot);
 *  - `unavailable` — the channel cannot be built by this process (its configuration does not parse,
 *    or no process composed the integration stack);
 *  - `workspace_mismatch` — Slack DM: the channel's workspace is no longer the organisation's Slack
 *    account's, so it messages nobody (the channel port's `recipientScopeRefusal`).
 */
export const personalChannelStateSchema = z.enum([
  'ready',
  'unverified',
  'not_linked',
  'unreachable',
  'unavailable',
  'workspace_mismatch',
]);

/** One live channel of the organisation, and the caller's state on it. */
export const personalNotificationChannelSchema = z.strictObject({
  channel_id: idSchema,
  provider: nonEmptyStringSchema,
  display_name: nonEmptyStringSchema,
  state: personalChannelStateSchema,
});

/** One cell of the matrix: a class on a channel's provider, on or off. */
export const notificationPreferenceSchema = z.strictObject({
  class: personalNotificationClassSchema,
  provider: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/),
  enabled: z.boolean(),
});

/**
 * `GET /api/me/notification-preferences` — the six classes, the organisation's live channels with
 * the caller's state on each, and every class × channel cell (a cell the caller never set is its
 * default, on — BD-036's amendment item 1).
 */
export const notificationPreferencesResponseSchema = z.strictObject({
  classes: z.array(personalNotificationClassSchema),
  channels: z.array(personalNotificationChannelSchema),
  preferences: z.array(notificationPreferenceSchema),
});

/** `PUT /api/me/notification-preferences` — the cells to set; a cell left out keeps its value. */
export const putNotificationPreferencesRequestSchema = z.strictObject({
  preferences: z.array(notificationPreferenceSchema).min(1).max(64),
});

/** One channel's answer to a person's own *Send test*. */
export const personalNotificationTestResultSchema = z.strictObject({
  channel_id: idSchema,
  provider: nonEmptyStringSchema,
  outcome: z.enum(['delivered', 'skipped', 'failed']),
  /** Why it was skipped (`unverified`, `not_linked`, `unreachable`, `unavailable`); `null` otherwise. */
  reason: personalChannelStateSchema.nullable(),
  /** A failure's one line, redacted with the channel's own credentials; render it as text. */
  detail: z.string().nullable(),
});

/** `POST /api/me/notifications/test` — one result per channel the caller has any class on for. */
export const personalNotificationTestResponseSchema = z.strictObject({
  results: z.array(personalNotificationTestResultSchema),
});

/**
 * One channel a person must link before it can reach them — Telegram's private chat (TD-039
 * decision 4, S-31.3) — and where the caller stands with it. The address itself (a chat id) is
 * never published.
 */
export const myNotificationAddressSchema = z.strictObject({
  provider: nonEmptyStringSchema,
  channel_id: idSchema,
  /** The bot a person opens, `@`-less — for the words beside the button. */
  bot_username: z.string().max(64).nullable(),
  /**
   * `not_linked` before *Connect Telegram*; `linked` once the bot saw the person's `/start`;
   * `unreachable` once a send was refused (the person blocked the bot) — connect again.
   */
  state: z.enum(['not_linked', 'linked', 'unreachable']),
  /** When the state last changed; `null` while `not_linked`. */
  updated_at: isoDateTimeSchema.nullable(),
  /** Until when a link the caller started is waiting for their `/start`; `null` when none is. */
  pending_until: isoDateTimeSchema.nullable(),
});

/** `GET /api/me/notification-addresses` — the caller's own, one per live channel that needs one. */
export const myNotificationAddressesResponseSchema = z.strictObject({
  items: z.array(myNotificationAddressSchema),
});

/**
 * `POST /api/me/notification-addresses/telegram` — *Connect Telegram*: the deep link, answered once.
 * The token in it is never shown again, stored or logged; only its SHA-256 is kept.
 */
export const telegramLinkIssuedSchema = z.strictObject({
  /** `https://t.me/<bot>?start=<token>` — opened by the person, in their own browser. */
  url: urlSchema,
  expires_at: isoDateTimeSchema,
});

// ── A person's quiet hours (BD-036's amendment item 3, TD-039 amendment B, S-31.6) ─

/**
 * A person's daily quiet window: `[starts_at, ends_at)` in `time_zone`, crossing midnight when
 * `ends_at` is before `starts_at`. `time_zone` is an IANA name, or `null` for the organisation's
 * zone. The response carries what is stored; the request refuses equal ends here and a zone outside
 * the server's `Intl.supportedValuesOf('timeZone')` at the route (the list is the server's ICU, so
 * it is checked there, never in a schema a browser also parses).
 */
export const quietHoursWindowSchema = z.strictObject({
  starts_at: timeOfDaySchema,
  ends_at: timeOfDaySchema,
  time_zone: z.string().min(1).max(64).nullable(),
});

/** `PUT /api/me/notification-quiet-hours` — the window, or `null` to have none. */
export const putNotificationQuietHoursRequestSchema = z.strictObject({
  quiet_hours: quietHoursWindowSchema
    .refine((window) => window.starts_at !== window.ends_at, {
      message: 'a quiet window’s two ends may not be equal',
      path: ['ends_at'],
    })
    .nullable(),
});

/** One of the caller's messages the window holds now, and until when. */
export const heldPersonalNotificationSchema = z.strictObject({
  notification_id: idSchema,
  class: personalNotificationClassSchema,
  task_id: idSchema,
  ticket_key: nonEmptyStringSchema,
  held_until: isoDateTimeSchema,
});

/**
 * `GET`/`PUT /api/me/notification-quiet-hours` — the caller's window (or `null`), the organisation's
 * zone a `null` `time_zone` means, and the caller's messages held now, soonest first.
 */
export const notificationQuietHoursResponseSchema = z.strictObject({
  quiet_hours: quietHoursWindowSchema.nullable(),
  organisation_time_zone: nonEmptyStringSchema,
  held: z.array(heldPersonalNotificationSchema),
});

// ── Projects and configuration ───────────────────────────────────────────────

/** A key a configuration layer states that the platform does not apply, with the reason. */
export const configNotAppliedSchema = z.strictObject({
  key: nonEmptyStringSchema,
  reason: nonEmptyStringSchema,
});

/**
 * Why a repository reading serves no prompt text — and why a run planned from it was given none
 * (WP-121, TD-012's M7 amendment (3), PROGRESS backlog 363). `integrations` names each account whose
 * credentials could not be decrypted (`integration "<name>" (<provider>, <id>)` and the secret
 * store's reason, never a value); it is empty when the cause is a reading stored under the pattern
 * rules alone that has not been, or could not be, read again (backlog 359), which `reason` says.
 */
export const promptsWithheldSchema = z.strictObject({
  reason: nonEmptyStringSchema,
  integrations: z.array(
    z.strictObject({ integration: nonEmptyStringSchema, reason: nonEmptyStringSchema }),
  ),
});

/**
 * The platform's last reading of a project's own `.agentic/config.yml` on its default branch — the
 * `repo` layer's producer (WP-63, Q94, BD-025 §1).
 *
 *  - `unread` — nothing has read it: no knowledge mirror on this instance, no git binding, or no
 *    read has happened yet. The effective configuration then has no `repo` layer, and says so here.
 *  - `absent` — the default branch has no such file.
 *  - `valid` — it parsed and is merged over the settings, winning wherever it states a key (Q94 (a)).
 *  - `invalid` — it did not. `GET …/config` **refuses** with `409 invalid_repository_config` naming
 *    the key paths rather than answering without the layer, and no run of the project starts; the
 *    reading itself (with `detail`) is what `POST …/config/refresh` answers.
 *
 * `not_applied` names the keys the file stated that the platform does not apply, with the reason —
 * today only `policies.autonomy`, because the dial is moved in the platform (BD-027:14). Never a
 * silent drop.
 */
export const repositoryConfigReadingSchema = z.strictObject({
  path: z.literal('.agentic/config.yml'),
  status: z.enum(['unread', 'absent', 'valid', 'invalid']),
  /** The default-branch commit the reading describes; `null` when `unread`. */
  commit_sha: nonEmptyStringSchema.nullable(),
  read_at: isoDateTimeSchema.nullable(),
  /** The key paths an `invalid` file failed on — redacted, bounded, platform-worded. */
  detail: z.string().nullable(),
  not_applied: z.array(configNotAppliedSchema),
  /**
   * The prompt half of the same reading (WP-113, PROGRESS backlog 315 (a)) — `.agentic/prompts/` at
   * `commit_sha`, read in the same pass as the configuration file (WP-92).
   *
   * `null` is *"this reading holds no prompt directory"*, which has three causes and one meaning for
   * a run (a file a configuration names is `unread`, a convention file is not given): nothing has
   * read the repository yet, the reading was taken before WP-92, or the reading **withheld** the
   * prompt texts — and since WP-121 the third is told apart by {@link prompts_withheld}.
   *
   * **Never the text**: path, status, length and whether the cut applies (standing rules 13/37). The
   * text a run was given is that run's own `GET /api/runs/:id/prompt`.
   */
  prompts: z
    .strictObject({
      directory: z.literal('.agentic/prompts'),
      /** Characters of one file a stage is given (`MAX_PROJECT_PROMPT_CHARS`, 8 000). */
      cut_at_chars: z.int().positive(),
      /** More than 64 files matched; the ones past the bound (by path) were not listed. */
      truncated: z.boolean(),
      files: z
        .array(
          z.strictObject({
            path: nonEmptyStringSchema,
            /** `file` was read; `not_a_file` (a symlink, a directory, a submodule) and `oversized` (over 16 KiB) were refused unread. */
            status: z.enum(['file', 'not_a_file', 'oversized']),
            /** The stored text's length before the cut, after redaction; `null` unless `file`. */
            chars: z.int().nonnegative().nullable(),
            /** The blob size it was refused at; `null` unless `oversized`. */
            bytes: z.int().nonnegative().nullable(),
            /** Whether a stage given this file gets only its first `cut_at_chars` characters. */
            cut: z.boolean(),
          }),
        )
        .max(64),
    })
    .nullable(),
  /**
   * Why this reading serves no prompt text, or `null` when nothing was withheld (WP-121, backlog
   * 363): an integration whose credentials would not decrypt (WP-107), or a reading stored before
   * the exact-value redaction that has not been read again (backlog 359). `prompts` is then `null`.
   */
  prompts_withheld: promptsWithheldSchema.nullable(),
});

/**
 * Which project prompt file one key of one agent stage resolves to, and the status the planner
 * would render now (WP-113, PROGRESS backlog 315 (a)) — computed by the planner's own resolution
 * (`stagePromptResolutions`), over the effective configuration and the stored reading.
 */
export const stagePromptResolutionSchema = z.strictObject({
  stage: nonEmptyStringSchema,
  key: z.enum(['prompt', 'prompt_append']),
  /** The repository path — or, for `outside_directory`, the key's value as written. */
  path: nonEmptyStringSchema,
  /** The configuration names this file; `false` is the convention name `<stage>.md` / `<stage>.append.md`. */
  declared: z.boolean(),
  status: z.enum([
    'read',
    'absent',
    'not_a_file',
    'oversized',
    'unread',
    'outside_directory',
    'not_listed',
  ]),
  /**
   * Whether the stage's prompt carries a block for this key. `false` for a convention file the
   * project never wrote, and for a `prompt_append` naming the same file as `prompt` (given once).
   */
  given: z.boolean(),
  /** The file is longer than the cut, so the stage gets its first 8 000 characters. */
  cut: z.boolean(),
});

/**
 * The project's last configuration export as the platform recorded it (WP-91, PROGRESS backlog
 * 225) — read from the export's own `human_actions` row, so a reload no longer loses the merge
 * request the button opened.
 *
 * **As recorded at that press, not re-read**: whether the merge request is still open is the
 * provider's answer, and this read makes no provider call (a `GET` that called out on every page
 * load would spend the binding's rate limit on a card). The export itself re-validates it against
 * the provider before deciding whether to open another (`status: 'open'`).
 */
export const lastConfigExportSchema = z.strictObject({
  status: z.enum(['exported', 'unchanged', 'open']),
  config_hash: nonEmptyStringSchema,
  branch: nonEmptyStringSchema.nullable(),
  merge_request_url: urlSchema.nullable(),
  exported_at: isoDateTimeSchema,
});

/**
 * `GET /api/projects/:id/config` — the effective configuration with per-key provenance
 * (technical/12 § "Effective configuration"). `sources` is keyed by dotted config path.
 *
 * **Two documents since WP-63, and they answer different questions.** `config` is the **settings
 * layer** — the document `PUT …/config` writes and the screens edit, unchanged in meaning so a
 * round trip through the settings screens never copies a default or a repository value into it.
 * `effective` is what the platform runs on: `default < org < project < repo`, the repository
 * winning wherever it states a key (Q94 (a)), with `sources` naming the layer of every leaf — so a
 * key can answer `repo` now that something produces that layer.
 */
export const effectiveConfigResponseSchema = z.strictObject({
  config: agenticConfigSchema,
  /** The merged configuration, every layer applied; `version` is the file format's. */
  effective: agenticConfigSchema,
  sources: z.record(z.string(), configSourceSchema),
  repository: repositoryConfigReadingSchema,
  hash: nonEmptyStringSchema,
  computed_at: isoDateTimeSchema,
  /**
   * What the **settings layer** states that this build does not apply, with the reason (WP-91) —
   * the settings' twin of `repository.not_applied`.
   *
   * Two kinds. Keys nothing reads (`template_overrides.*.enabled` at either level, whose reader
   * waits on Q99; `custom_stages`; a per-stage prompt key whose value names a file outside
   * `.agentic/prompts/` — the prompt files themselves are read since WP-92), which `PUT …/config`
   * also answers with; and a WIP limit above the organisation's maximum, which is read and
   * **bounded** — the organisation's value is what `effective` shows and admission uses.
   */
  not_applied: z.array(configNotAppliedSchema),
  /** The last configuration export, or `null` when this project was never exported (backlog 225). */
  last_export: lastConfigExportSchema.nullable(),
  /**
   * Per agent stage of the shipped templates, which project prompt file each of `prompt` and
   * `prompt_append` resolves to and the status the planner would render (WP-113, backlog 315 (a)):
   * both keys of every stage, sorted by stage. An edit to a file applies at the **next reading**
   * (`repository.commit_sha`), never at the merge.
   */
  stage_prompts: z.array(stagePromptResolutionSchema),
  /**
   * `commands.allow` entries this project declares that **no run of any role** is granted — the
   * reader `ignoredAllow` did not have until WP-54 (PROGRESS backlog 49).
   *
   * BD-025 lets a project only narrow what a role's baseline grants, so an entry outside every
   * baseline is dropped rather than widening anything; before WP-54 it was dropped in silence. An
   * entry granted to *some* role is not listed (a read-only role not getting `npm test` is the
   * baseline working); the per-run, per-role answer is the stage planner's log line. Empty when
   * nothing is ignored, and when the project declares no `allow` at all.
   */
  ignored_allow_commands: z.array(nonEmptyStringSchema),
  /**
   * `true` when the project's task-management binding maps a lifecycle slot other than
   * `pick_up_from`, so `status_mapping` is **not applied at all** (TD-029 decision 3, technical/12's
   * M10-head amendment); the screen shows a warning beside the key. `false` when it is applied as
   * before — which includes a project with no task-management binding, two of them, or a block that
   * fails its schema, the three cases the pipeline's own reading treats as *no lifecycle* (WP-181).
   */
  status_mapping_superseded: z.boolean(),
  /**
   * Risk classes **proposed** for this project and not applied — product/18:52, WP-37.
   *
   * product/18 makes risk classes a wizard step rather than a default, so `policies.risk_classes`
   * above is empty until a human accepts: this field is what they are accepting, config-shaped, and
   * the acceptance is `PUT /api/projects/:id/config` with the map copied into `policies`.
   *
   *  - `source: 'discovery'` — a Discovery run read this repository and suggested these
   *    (`projects.proposed_risk_classes`, migration 0026).
   *  - `source: 'platform'` — nobody has proposed anything, so the platform offers product/19 §14's
   *    own table. The two are distinguished because *"the agent looked at your repository"* and
   *    *"here is the standard set"* are different claims, and a screen that conflated them would be
   *    putting words in the agent's mouth.
   *
   * **`checklists` is what accepting asks the operator to write** (WP-45, PROGRESS backlog 91). Two
   * of product/19 §14's classes require a *"stricter checklist"*, the platform ships no checklist
   * items (Q83), and the configuration schema refuses a class naming a list the document does not
   * define — so every `checklist:<name>` the proposed classes carry is listed here with the classes
   * that select it, product/19's own words for what it is for, and whether this project's document
   * already defines it. Data rather than prose, because the screen renders it: until WP-45 the
   * `payments` class was offered with one of its two documented requirements, and the other was
   * written only in a docblock (standing rule 18: the absent case must not be the quiet one). The
   * `not_expressible` list this replaced named `public_api`, which is now proposed.
   */
  risk_class_proposal: z.strictObject({
    source: z.enum(['discovery', 'platform']),
    classes: z.record(slugSchema, riskClassSchema),
    checklists: z.array(
      z.strictObject({
        name: slugSchema,
        /** The proposed classes whose `require` names this list, in declaration order. */
        required_by: z.array(slugSchema).min(1),
        /** Platform text: what product/19 §14 says the list is for. Never an item. */
        purpose: nonEmptyStringSchema,
        /** Whether this project's configuration already defines `policies.review_checklists.<name>`. */
        defined: z.boolean(),
      }),
    ),
  }),
});

/**
 * `PUT /api/projects/:id/config` — the whole document, never a patch (WP-21 serves it).
 *
 * `config` is the **whole** `.agentic/config.yml` through the strict schema: the wizard never
 * hand-builds a document and the server never merges a delta, so an unknown key is refused here
 * rather than stored and ignored (technical/12 § "Unknown keys are errors").
 *
 * `autonomy_level` travels **beside** the document rather than only inside
 * `config.policies.autonomy`, because the column and the document are two stores:
 * `projects.autonomy_level` is what the board badge and `suggestedAutonomyCap` read, and
 * `policies.autonomy` is what a repository may also set. The route materialises the dial through
 * the domain preset (`applyAutonomyPreset`) and **refuses** a document whose `policies.autonomy`
 * disagrees with it, so the two cannot drift apart. Optional, because a caller that is only
 * editing the pipeline limits should not have to restate the dial.
 */
export const updateProjectConfigRequestSchema = z.strictObject({
  config: agenticConfigSchema,
  /** Optimistic concurrency: the hash the client last read. */
  base_hash: nonEmptyStringSchema.optional(),
  autonomy_level: autonomyLevelSchema.optional(),
});

/**
 * `PUT /api/projects/:id/config`'s answer (WP-91). `not_applied` names every key of the written
 * document this build parses and does not read — the write is accepted, never silently inert
 * (the row's ruling: reported at the settings write as it already is at the repository read).
 */
export const updateProjectConfigResponseSchema = z.strictObject({
  hash: nonEmptyStringSchema,
  autonomy_level: nonEmptyStringSchema,
  not_applied: z.array(configNotAppliedSchema),
});

/**
 * `POST /api/projects/:id/config/export` — propose the settings layer as `.agentic/config.yml` (and
 * the `CLAUDE.md` pointer) in a merge request on an `agentic/*` branch (WP-63, Q94 (b) and (c)).
 *
 * `base_hash` pins the export to the document the operator was looking at: a settings write made
 * since is refused `409 config_conflict` rather than exported unseen.
 */
export const exportProjectConfigRequestSchema = z.strictObject({
  base_hash: nonEmptyStringSchema.optional(),
});

export const exportProjectConfigResponseSchema = z.strictObject({
  /**
   * `exported` opened (or, on a replay, had opened) a merge request; `unchanged` needed none;
   * `open` found the previous export's merge request **still open** at the provider and answers it
   * instead of opening a second (WP-91, backlog 225) — `notes` says whether it carries the
   * configuration being exported now.
   */
  status: z.enum(['exported', 'unchanged', 'open']),
  /** `false` when this `Idempotency-Key` had already performed the export: nothing was sent again. */
  performed: z.boolean(),
  config_hash: nonEmptyStringSchema,
  branch: nonEmptyStringSchema.nullable(),
  commit_sha: nonEmptyStringSchema.nullable(),
  merge_request_url: urlSchema.nullable(),
  paths: z.array(nonEmptyStringSchema),
  /** Platform text: what the export left out and why, and why nothing was needed. */
  notes: z.array(nonEmptyStringSchema),
});

/** `POST /api/projects/:id/config/refresh` — re-read the default branch's file now (WP-63). */
export const refreshProjectConfigResponseSchema = z.strictObject({
  repository: repositoryConfigReadingSchema,
  /**
   * Present when **this** reading stored the configuration and withheld the prompt files, because
   * the credentials of one or more of the project's integrations could not be decrypted (WP-107,
   * PROGRESS backlog 358): names each integration and why. Absent when nothing was withheld, and on
   * an `Idempotency-Key` replay, which reads again nothing.
   */
  prompts_withheld: nonEmptyStringSchema.optional(),
});

export const projectSummarySchema = projectRecordSchema.extend({
  open_tasks: z.int().nonnegative(),
  spent_usd_30d: usdSchema,
});

/**
 * `GET /api/projects` — every project the caller may read (WP-15h part 2, Q45's second envelope).
 *
 * No `next_cursor`, for the same reason as the integration list: the dashboard renders every
 * project it is given and nothing in the client asks for a second page.
 */
export const projectsResponseSchema = z.strictObject({
  items: z.array(projectSummarySchema),
  /**
   * Whether the **caller** may create a project — `project.create` over their organisation role,
   * `POST /api/projects`'s own `can()` (S-23.23). The screens offer *New project* only then; the
   * route refuses everyone else regardless. Absent reads `false`, as `can_write` does.
   */
  can_create: z.boolean().default(false),
});

/**
 * `POST /api/projects` — the wizard's step 1 (WP-21, product/06 § "Step 1 — Connect").
 *
 * Only the facts an operator types. `autonomy_level` is **not** here: the dial is step 4 and it is
 * materialised through `applyAutonomyPreset`, so accepting it beside the repository URL would give
 * a project two places to be configured from and one of them would skip the preset.
 */
export const createProjectRequestSchema = z.strictObject({
  key: slugSchema,
  name: nonEmptyStringSchema,
  repo_url: urlSchema,
  /**
   * The repository's default branch — what a run checks out, a merge request targets and the
   * mirror reads. A git branch name (`gitBranchNameSchema`: it is concatenated into git arguments
   * and into an audit row). Optional on the wire for an older client, and then the column's default
   * (`main`) is stored; the wizard always sends it (WP-139), and `PUT …/default-branch` changes it.
   */
  default_branch: gitBranchNameSchema.optional(),
  /**
   * Where the vault lives inside the repository, **bounded and relative**.
   *
   * The same `pathPatternSchema` every other repository path on the wire uses, plus the two things
   * a *directory the platform joins to* has to be: not absolute, and with no `..` segment. The
   * value ends up in `projects.knowledge_dir`, which `curateProposals` joins a model-chosen page
   * path onto and which the vault reader walks — the join already refuses a path that would land
   * outside, and refusing the *directory* too is the narrowing direction (BD-025).
   */
  knowledge_dir: pathPatternSchema
    .refine(
      (value) =>
        !value.startsWith('/') &&
        !value.split('/').some((segment) => segment === '..' || segment === '.'),
      'must be a repository-relative directory with no "." or ".." segment',
    )
    .optional(),
});

/**
 * `PUT /api/projects/:id/default-branch` — change the branch a project's runs check out, its merge
 * requests target and its mirror reads (WP-139). A maintainer's command, audited, refused `409
 * project_has_live_tasks` while any of the project's tasks is not finished: a live task's branch,
 * merge request and gates were made against the old branch.
 */
export const setDefaultBranchRequestSchema = z.strictObject({
  default_branch: gitBranchNameSchema,
});

/** Its answer: the project as written, and `performed: false` for a replay under the same key. */
export const setDefaultBranchResponseSchema = z.strictObject({
  project: projectRecordSchema,
  performed: z.boolean(),
});

/** Where the provider says a repository's CI configuration lives (`GitProviderPort`, WP-139). */
export const ciConfigLocationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('repository'), path: z.string().max(255) }),
  z.strictObject({ kind: z.literal('external'), location: z.string().max(255) }),
  z.strictObject({ kind: z.literal('unknown'), reason: z.string().max(1024) }),
]);

/**
 * `GET /api/projects/:id/repository` — the project's stored default branch beside what its git
 * provider says (WP-139): the wizard prefills the default-branch field from `provider` and the
 * settings screen shows a difference. `provider` is `null` when the project has no git binding or
 * the read failed — `provider_unavailable` then says which, in a sentence — and every provider
 * string is untrusted text (BD-022). `live_tasks` is what the change command would refuse on.
 */
export const projectRepositoryResponseSchema = z.strictObject({
  default_branch: nonEmptyStringSchema,
  provider: z
    .strictObject({
      provider: nonEmptyStringSchema,
      default_branch: z.string().max(255).nullable(),
      ci_config: ciConfigLocationSchema,
    })
    .nullable(),
  provider_unavailable: z.string().max(1024).nullable(),
  live_tasks: z.int().nonnegative(),
});

/**
 * `PUT /api/projects/:id/execution` — where this project's agent runs execute (WP-278, TD-031
 * decision 8, BD-032 decisions 3 and 5). The **whole** setting, in whole seconds;
 * `fallback_after_seconds: null` is the default for the preference (15 s when the server is
 * preferred, 300 s when workers are). Written by an administrator (`project.settings.write`) and
 * never by `.agentic/config.yml`, whose schema refuses an `execution` key by name.
 */
export const putProjectExecutionRequestSchema = z.strictObject({
  mode: executionModeSchema,
  prefer: executionPreferenceSchema,
  fallback_after_seconds: z.int().min(0).max(EXECUTION_FALLBACK_AFTER_MAX_SECONDS).nullable(),
  assignee_window_seconds: z.int().min(0).max(EXECUTION_ASSIGNEE_WINDOW_MAX_SECONDS),
  offer_timeout_seconds: z
    .int()
    .min(EXECUTION_OFFER_TIMEOUT_MIN_SECONDS)
    .max(EXECUTION_OFFER_TIMEOUT_MAX_SECONDS),
});

/**
 * `GET /api/projects/:id/execution` — the setting as stored (`stored: false` is TD-031 §8's
 * defaults, no row written), the fallback it resolves to, and whether **this instance** has a
 * server claimant now (`server_claimant`). With none, a `hybrid` project's offers go to workers
 * first and a `server_only` project's wait — `notice` says which, in a sentence the settings screen
 * shows (TD-031 §8: *"says so on the settings screen"*).
 */
/**
 * Why a project keeps one worker off its runs, beside the worker's own blockers (S-22.19):
 * `server_only` (its mode), `credential_refused` (its git connection's run credential may not reach
 * a developer's machine), `role` (the worker's user may not run there), `scope_excludes` (the
 * worker's claim scope leaves it out — the owner may still pick its runs).
 */
export const projectWorkerReasonSchema = z.enum([
  'server_only',
  'credential_refused',
  'role',
  'scope_excludes',
]);

/**
 * One worker as a project's execution read sees it (S-22.19, N2): whether it would take this
 * project's runs by itself (`automatically`), only when its owner picks one (`picked_only`), or not
 * at all (`no`) — and why: its own `blockers` (the Workers screen's, `no_eligible_project` aside)
 * and the project's `project_reason`.
 */
export const projectExecutionWorkerSchema = z.strictObject({
  worker_id: idSchema,
  name: z.string().min(1).max(200),
  /** The worker's owner, as the Workers screen names them. */
  owner: z.strictObject({ id: idSchema, name: z.string().min(1).nullable(), email: z.email() }),
  takes: z.enum(['automatically', 'picked_only', 'no']),
  blockers: workerClaimBlockersSchema,
  project_reason: projectWorkerReasonSchema.nullable(),
});
export type ProjectExecutionWorker = z.infer<typeof projectExecutionWorkerSchema>;

/**
 * The project's runs waiting for someone to start them (`run_offers` open), and how many of them no
 * worker may take now (S-22.19, N2), each counted once under the first reason that holds:
 * `credential_refused` (the project's run credential), `server_only` (the offer was routed never to
 * reach a worker — the project's mode when it was offered), `server_first` (the platform server's
 * head start has not ended yet).
 */
export const projectExecutionWaitingSchema = z.strictObject({
  open: z.int().nonnegative(),
  closed_to_workers: z.strictObject({
    credential_refused: z.int().nonnegative(),
    server_only: z.int().nonnegative(),
    server_first: z.int().nonnegative(),
  }),
});
export type ProjectExecutionWaiting = z.infer<typeof projectExecutionWaitingSchema>;

/** The most workers a project's execution read lists (the store's `limit`). */
export const PROJECT_EXECUTION_WORKERS_MAX = 500;

export const projectExecutionResponseSchema = putProjectExecutionRequestSchema.extend({
  effective_fallback_after_seconds: z.int().nonnegative(),
  stored: z.boolean(),
  server_claimant: z.enum(['running', 'none']),
  notice: z.string().max(1024).nullable(),
  /**
   * The registered (not revoked) workers the reader may see — every one for an administrator, their
   * own otherwise — and whether each would take this project's runs (S-22.19, N2).
   */
  workers: z.array(projectExecutionWorkerSchema).max(PROJECT_EXECUTION_WORKERS_MAX),
  waiting: projectExecutionWaitingSchema,
  /**
   * **Whether anybody else takes this project's unassigned tasks by themselves** (S-26.5, the M26
   * UX spec §1's consequence line): the server claimant is running and the project's mode lets it
   * claim, or **another person's** machine — not revoked, its user able to act and to run here,
   * its project list taking the project, its claim policy `everything` or `mine_and_unassigned`,
   * the project's mode and run credential letting workers in. A setting-level answer: such a
   * machine counts whether or not it is connected now. It names no machine — a member sees only
   * their own (`workers`). Required since S-26.8b part 2 (BACKLOG 1445).
   */
  others_take_unassigned: z.boolean(),
});

/**
 * The sentence `notice` carries when the project's git integration keeps its run credential off
 * developers' machines (WP-283, TD-031 decision 5, Q124 (a)). One constant for both ends: the server
 * writes it, and the settings screen recognises it to say it in its own words with a link to that
 * integration (S-23.20) rather than showing a configuration key.
 */
export const REMOTE_RUN_CREDENTIAL_REFUSED_NOTICE =
  'Remote workers take none of this project’s runs: its git integration gives runs a static token or a deploy key, and only an administrator’s remote_run_credential: allow on that integration lets either reach a developer’s machine.';

/** Its answer to a write: the setting as written, and `performed: false` for a replay. */
export const putProjectExecutionResponseSchema = z.strictObject({
  execution: projectExecutionResponseSchema,
  performed: z.boolean(),
});

/**
 * `PUT /api/projects/:id/bindings` — which of the organisation's integrations this project uses.
 *
 * The whole set, not a delta: a binding that disappears from the list is removed, which is what
 * makes the request idempotent and what lets the wizard's step 1 be re-submitted. `config` is the
 * per-project override `ProjectBinding` describes (a narrower pick-up rule, a project path).
 */
/**
 * How long back {@link projectBindingInboundSchema}'s `last_webhook_at` looks, in days — the read is
 * bounded so a poll-only binding's growing `inbox` is not scanned to its start (BACKLOG 1610).
 */
export const BINDING_WEBHOOK_LOOKBACK_DAYS = 90;

/**
 * Whether a binding hears its provider **by webhook** (BACKLOG 1610) — a ticket's status or
 * assignee change then reaches the platform within seconds; a poll-only binding hears it at its
 * next poll.
 *
 *  - `webhook_secret`: `configured` when one of the provider's webhook secret fields is set on the
 *    integration (so a signed delivery can be verified), `not_configured` when none is — every
 *    delivery is then refused and only the poll is heard — and `unreadable` when a sealed
 *    credential of the integration could not be opened, so the answer is not known. Never the value.
 *  - `last_webhook_at`: the newest **verified** delivery of the integration in `inbox` that a
 *    webhook brought — a poll's row (`<provider>:poll:…`) is not one — within
 *    {@link BINDING_WEBHOOK_LOOKBACK_DAYS} days; `null` when there is none in that window.
 *
 * Absent on a binding whose provider has no signed webhook door this read describes (Loki, Sentry,
 * Slack, a provider this build does not ship).
 */
export const projectBindingInboundSchema = z.strictObject({
  webhook_secret: z.enum(['configured', 'not_configured', 'unreadable']),
  last_webhook_at: isoDateTimeSchema.nullable(),
});

export const projectBindingSummarySchema = z.strictObject({
  integration_id: idSchema,
  type: integrationTypeSchema,
  provider: nonEmptyStringSchema,
  name: nonEmptyStringSchema,
  config: jsonObjectSchema,
  inbound: projectBindingInboundSchema.optional(),
});

export const projectBindingsResponseSchema = z.strictObject({
  items: z.array(projectBindingSummarySchema),
});

export const putProjectBindingsRequestSchema = z.strictObject({
  items: z.array(z.strictObject({ integration_id: idSchema, config: jsonObjectSchema.optional() })),
});

/**
 * `GET /api/projects/:project_id/ticket-statuses` — the statuses of the project's tracker, as the
 * task-management binding's `listStatuses()` answers them (WP-170 ruling (d); served since WP-181,
 * through `IntegrationActionExecutor`). They are what the lifecycle slots may name. Untrusted
 * provider text (BD-022). At most {@link MAX_TICKET_STATUSES}: a tracker with more is refused at the
 * port, so this answers `503 lifecycle_statuses_unavailable` rather than a cut list.
 */
export const ticketStatusesResponseSchema = z.strictObject({
  items: z.array(ticketStatusSchema).max(MAX_TICKET_STATUSES),
});

/**
 * `GET /api/projects/:project_id/ticket-search?q=` — the *Start a ticket* dialog's typeahead. `q`
 * is a key fragment (`ACME-12`) or words of a summary; trimmed, 1 to
 * {@link MAX_TICKET_SEARCH_QUERY_CHARS} characters, refused (`400`) past that rather than cut.
 */
export const ticketSearchQuerySchema = z.strictObject({
  q: z.string().trim().min(1).max(MAX_TICKET_SEARCH_QUERY_CHARS),
});

/**
 * One suggestion: the tracker's ticket ({@link ticketSuggestionSchema}) and whether starting it
 * would start work — `true` when the project's status policy takes its status (the check
 * `POST …/tasks` makes, `intakeStatusDecision`), `false` when it would be refused
 * `ticket_status_not_startable`. A hint for the person, never a decision: the start judges the
 * ticket again after its own read.
 */
export const ticketSearchItemSchema = ticketSuggestionSchema.extend({
  startable: z.boolean(),
});

export const ticketSearchResponseSchema = z.strictObject({
  items: z.array(ticketSearchItemSchema).max(MAX_TICKET_SEARCH_RESULTS),
});

/** How many skipped tickets `GET …/skipped-tickets` answers, at most (S-28.5): the newest. */
export const MAX_SKIPPED_TICKETS = 20;

/**
 * One matched ticket intake created **no** task for (`ticket.intake.skipped`, S-28.5, M28 ruling 6):
 * the ticket, why (`assigned` — somebody else holds it on a claiming binding; `status_not_startable`
 * — its status is not one work starts from, or means it is finished), the tracker's status name for
 * the second (untrusted provider text, BD-022, redacted at the read), and when.
 */
export const skippedTicketSchema = z.strictObject({
  ticket: ticketRefSchema,
  reason: ticketIntakeSkipReasonSchema,
  status: nonEmptyStringSchema.max(255).nullable(),
  skipped_at: isoDateTimeSchema,
});
export type SkippedTicket = z.infer<typeof skippedTicketSchema>;

/**
 * `GET /api/projects/:project_id/skipped-tickets` — the newest {@link MAX_SKIPPED_TICKETS} skips,
 * newest first, so the owner can see why a labelled ticket did not start (S-28.5, M28 ruling 6).
 */
export const skippedTicketsResponseSchema = z.strictObject({
  items: z.array(skippedTicketSchema).max(MAX_SKIPPED_TICKETS),
});
export type SkippedTicketsResponse = z.infer<typeof skippedTicketsResponseSchema>;

/**
 * The refusals of a `lifecycle` block at `PUT /api/projects/:project_id/bindings` (TD-029
 * decision 1): `422 lifecycle_status_unknown` names the slot and the name the tracker does not
 * have; `503 lifecycle_statuses_unavailable` says the tracker could not be read, and nothing was
 * saved. The codes travel in {@link apiErrorSchema}'s `error.code`. Since WP-181 the second is also
 * `GET …/ticket-statuses`' answer when the tracker cannot be read: one code for one fact.
 */
export const lifecycleErrorCodeSchema = z.enum([
  'lifecycle_status_unknown',
  'lifecycle_statuses_unavailable',
]);

/**
 * `POST /api/projects/:id/discovery` — the wizard's step 2.
 *
 * The answer is the **task** the discovery run belongs to (WP-21: discovery is a stage of a
 * one-off task, `DISCOVERY_TEMPLATE`), so a client follows it with `GET /api/tasks/:id` like any
 * other task rather than needing a shape of its own. `started` is false when the project already
 * had a discovery task — the command is idempotent on the project, and re-running it would spend a
 * second budget for the same answer.
 */
export const startDiscoveryResponseSchema = z.strictObject({
  task_id: idSchema,
  started: z.boolean(),
  detail: z.string(),
});

/**
 * Why a task waits for a person (WP-155; BACKLOG 850): its newest `task.escalated` event's `reason`
 * and `blocker_brief`, with the instant — published only while the task is `needs_human`, `null`
 * otherwise. The task page's needs-you callout and the onboarding wizard's discovery step show it.
 * The brief is platform text that can quote a provider or a run's own words, so a reader renders it
 * as untrusted text (BD-022). It is **bounded at 1 000 characters** (UTF-16 code units;
 * `NOTIFICATION_DETAIL_MAX`, the chat notification's bound on the same brief — WP-168): the read
 * cuts a longer one with no marker, and `brief_original_chars` is its length before the cut, `null`
 * when nothing was cut. `reason` is the event's own: a key (`ticket_assigned_elsewhere`) or a
 * sentence, as the producer wrote it.
 */
export const taskEscalationSchema = z.strictObject({
  at: isoDateTimeSchema,
  reason: nonEmptyStringSchema,
  brief: nonEmptyStringSchema.max(1_000),
  brief_original_chars: z.int().positive().nullable(),
});
export type TaskEscalation = z.infer<typeof taskEscalationSchema>;

/**
 * **Why a cancelled task was cancelled** (M28 ruling 4b, S-28.14) — its newest `task.cancelled`
 * event's `outcome`, with the instant, published only while the task is `cancelled`. `automatic`
 * says the platform cancelled it (the event's actor is the platform, not a person) — a task whose
 * ticket a person finished in the tracker is cancelled that way, and the task page says so in the
 * outcome's own words ("Cancelled automatically: AUT-123 is "Released" in Jira, …"). The outcome
 * is platform text around provider text (the status name), so it is rendered as untrusted text,
 * bounded at 1 000 characters like the escalation's brief, `outcome_original_chars` its length
 * before the cut (`null` when nothing was cut).
 */
export const taskCancellationSchema = z.strictObject({
  at: isoDateTimeSchema,
  outcome: nonEmptyStringSchema.max(1_000),
  outcome_original_chars: z.int().positive().nullable(),
  automatic: z.boolean(),
});
export type TaskCancellation = z.infer<typeof taskCancellationSchema>;

/** The longest reason a {@link taskManualPauseSchema} carries before it is cut. */
export const MAX_TASK_PAUSE_REASON_CHARS = 500;

/**
 * The reason a *Cancel run* records for the pause it causes (S-25.23, BACKLOG 1375): platform words
 * written into the `run.cancel` row of `human_actions`, so the row says why the task stopped — a
 * person typed none. The paused notice already says a run cancel paused it, so it does not repeat
 * these words as a person's *why*.
 */
export const RUN_CANCEL_PAUSE_REASON = 'the run was cancelled';

/**
 * **Who paused a task by hand, when, and why** (S-25.20) — while the task is `paused` for the
 * `manual` reason, read off its newest `task.pause` or `run.cancel` row of `human_actions` (a
 * *Cancel run* pauses the task, so its row is the pause). `by` is the person who did it — their
 * name `null` when the account has none — and `null` for a row with no user. `via` is which
 * command: `pause` (the task's *Pause*) or `run_cancel` (a run's *Cancel run*). `reason` is what the
 * person typed, **redacted by the command before it was written down** (TD-012), cut at
 * {@link MAX_TASK_PAUSE_REASON_CHARS} with `reason_cut` saying so — `null` when none was given. A
 * run cancel's is the platform's {@link RUN_CANCEL_PAUSE_REASON} (S-25.23; `null` for a row written
 * before it). It is rendered as untrusted text (BD-022).
 */
export const taskManualPauseSchema = z.strictObject({
  at: isoDateTimeSchema,
  by: z.strictObject({ user_id: idSchema, name: nonEmptyStringSchema.nullable() }).nullable(),
  via: z.enum(['pause', 'run_cancel']),
  reason: z.string().max(MAX_TASK_PAUSE_REASON_CHARS).nullable(),
  reason_cut: z.boolean(),
});
export type TaskManualPause = z.infer<typeof taskManualPauseSchema>;

/** The most *seen* words the task read serves (S-28.2). */
export const MAX_TASK_CONVERSATION_SEEN = 10;

/**
 * A person's word at a human stage that the platform read and **did not treat as a change request**
 * (S-28.2, M28 ruling R1): a ticket comment, a general merge-request note that cannot be resolved,
 * or a thread note a forward status move outranked — one row of the handled ledger
 * (`task_conversation_handled`, kind `seen`). The task page says *"Petr commented on the ticket at
 * 10:43 — not treated as a change request"* with *Open* and *Send back to Implementation…*.
 * `author` is the provider's display name, redacted and bounded at the write — untrusted text
 * (BD-022), `null` when the provider gave none. `written_at` is when the provider says it was
 * written, `null` when that could not be read; `seen_at` is when the platform read it.
 */
export const taskConversationSeenSchema = z.strictObject({
  source: z.enum(['mr_thread', 'mr_note', 'ticket_comment']),
  author: z.string().max(256).nullable(),
  written_at: isoDateTimeSchema.nullable(),
  seen_at: isoDateTimeSchema,
});
export type TaskConversationSeen = z.infer<typeof taskConversationSeenSchema>;

/**
 * `GET /api/projects/:id/rediscovery` — whether a maintainer may run discovery again, and what it
 * may cost (WP-94, PROGRESS backlog 230, Q107 (a)).
 *
 * The gate is published on the read so the screen says *why* the button is off rather than offering
 * one that answers 409 — the command answers from the same function. `ceiling_usd` is the
 * `discovery` stage's run budget, the figure the admission guard reserves: **a cap, not a
 * prediction**. `last_discovery.cost_usd` is what the project's most recent discovery task actually
 * cost (`tasks.cost_actual`), the nearest thing to an estimate the platform has measured.
 */
export const rediscoveryGateResponseSchema = z.strictObject({
  can_start: z.boolean(),
  blocker: z
    .strictObject({
      code: z.enum([
        'discovery_unavailable',
        'discovery_not_started',
        'discovery_in_flight',
        'rediscovery_attempts_spent',
      ]),
      detail: z.string(),
      /** The live discovery task, for `discovery_in_flight`; otherwise `null`. */
      task_id: idSchema.nullable(),
    })
    .nullable(),
  ceiling_usd: z.number().nonnegative(),
  last_discovery: z
    .strictObject({
      task_id: idSchema,
      state: taskStateSchema,
      cost_usd: z.number().nonnegative(),
      /**
       * Why this discovery's findings were never recorded — set when the recovery pass re-asked for
       * the recording once and gave up (WP-124, PROGRESS backlog 366): the run was paid for and the
       * project kept its previous evaluation. Platform text; `null` when nothing was lost.
       */
      findings_unrecorded: z
        .strictObject({ at: isoDateTimeSchema, reason: nonEmptyStringSchema })
        .nullable(),
      /**
       * Why this discovery task waits for a person — its newest `task.escalated` event's `reason`
       * and `blocker_brief`, with the instant (WP-155, PROGRESS backlog 452) — published only while
       * the task is `needs_human`, and `null` otherwise. The wizard's technical-discovery step shows
       * it beside the task's state. The brief is platform text that can quote a provider or a run's
       * own words, so a reader renders it as untrusted text (BD-022). It is **bounded at 1 000
       * characters** (UTF-16 code units; `NOTIFICATION_DETAIL_MAX`, the chat notification's bound
       * on the same brief — WP-168, PROGRESS backlog 525): the read cuts a longer one with no marker,
       * and `brief_original_chars` is its length before the cut, `null` when nothing was cut.
       */
      escalation: taskEscalationSchema.nullable(),
    })
    .nullable(),
});

/**
 * `POST /api/projects/:id/interview` — the wizard's step 3, the business interview (product/06,
 * product/19 §8; WP-64).
 *
 * The eight sections of product/19 §8's question bank, each optional: absent is **skip** (writes
 * nothing), `answered` carries the interviewee's text, `not_applicable` marks the section as not
 * applying to this project (product/06: a section is complete when *"filled or explicitly marked
 * 'not applicable'"*). Every string is untrusted (BD-022): the server redacts, then cuts, and a cut
 * is announced in the page rather than silent.
 */
export const BUSINESS_INTERVIEW_SECTION_IDS = [
  'product',
  'users',
  'business_rules',
  'glossary',
  'direction',
  'quality_bar',
  'review',
  'communication',
] as const;
export const businessInterviewSectionIdSchema = z.enum(BUSINESS_INTERVIEW_SECTION_IDS);

/**
 * Longest answer a section accepts, in characters — refused above it at the door, and the same
 * number is the cut applied **after** redaction (a redaction placeholder can be longer than what it
 * replaced). The page budget it is derived from is `MAX_PROPOSAL_DELTA_BYTES`; the derivation is at
 * `@platform/domain`'s `MAX_INTERVIEW_PAGE_OVERHEAD_BYTES`.
 */
export const MAX_INTERVIEW_ANSWER_CHARS = 12_000;
/** Longest "not applicable" reason. */
export const MAX_INTERVIEW_REASON_CHARS = 1_000;

/**
 * No NUL character: `kb_proposals.delta` is `text` and the event payload is `jsonb`, and PostgreSQL
 * refuses `\0` in both — accepting it here turned a caller's bad byte into a 500 at the insert.
 */
const NO_NUL = (value: string): boolean => !value.includes('\0');
const NUL_MESSAGE = 'must not contain a NUL character (U+0000)';

export const businessInterviewAnswerSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('answered'),
    text: z
      .string()
      .max(MAX_INTERVIEW_ANSWER_CHARS)
      .refine(NO_NUL, NUL_MESSAGE)
      .refine(
        (value) => value.trim().length > 0,
        'an answer must say something; omit the section to skip it',
      ),
  }),
  z.strictObject({
    status: z.literal('not_applicable'),
    reason: z.string().max(MAX_INTERVIEW_REASON_CHARS).refine(NO_NUL, NUL_MESSAGE).optional(),
  }),
]);

export const businessInterviewRequestSchema = z
  .strictObject({
    answers: z.strictObject(
      Object.fromEntries(
        BUSINESS_INTERVIEW_SECTION_IDS.map((id) => [id, businessInterviewAnswerSchema.optional()]),
      ) as Record<
        (typeof BUSINESS_INTERVIEW_SECTION_IDS)[number],
        z.ZodOptional<typeof businessInterviewAnswerSchema>
      >,
    ),
  })
  .refine(
    (request) => Object.values(request.answers).some((answer) => answer !== undefined),
    'the interview needs at least one answered or not-applicable section; every section is skipped',
  );

/** One page the interview proposed — a row of the knowledge proposal queue. */
export const businessInterviewResponseSchema = z.strictObject({
  /** `false` when this `Idempotency-Key` already recorded the interview: nothing was written again. */
  performed: z.boolean(),
  pages: z.array(
    z.strictObject({
      proposal_id: idSchema,
      section: businessInterviewSectionIdSchema,
      /** Repository-relative, as the proposal queue stores it. */
      target_path: nonEmptyStringSchema,
      status: knowledgeProposalStatusSchema,
      /** The platform cut the answer at its cap, and the page says so. */
      truncated: z.boolean(),
    }),
  ),
});

/**
 * The codes of {@link readinessResponseSchema}'s `notices` (WP-143). The first three are stored on an
 * evaluation and the domain's `READINESS_NOTICE_CODES` names them; the lifecycle notes and the
 * binding-account note (WP-181) are computed at the read and never stored, so the stored list does
 * not name them.
 */
export const readinessNoticeCodeSchema = z.enum([
  'ci_rules_skip_agent_branch',
  'ci_rules_not_seen',
  // BD-026's 2026-10-06 amendment: a criterion was not checked and the project has CI to read it from.
  'verification_mode_ci_suggested',
  // BD-031 ruling 7, product/17's 2026-10-08 amendment (WP-181): one note per unmapped ticket
  // lifecycle slot, and one for a task-management binding with no lifecycle block at all. Computed
  // at the read from the binding, never stored on the evaluation.
  'lifecycle_slot_unmapped',
  'lifecycle_not_configured',
  // Q118 (a), answered at WP-181's review: the task-management binding acts as a mapped person.
  'binding_account_is_a_person',
]);
export type ReadinessNoticeCode = z.infer<typeof readinessNoticeCodeSchema>;

/**
 * `GET /api/projects/:id/readiness` — the evaluation, since WP-21 wrote the first one.
 *
 * `criteria` is product/17's table: what passed, the evidence and **what it unlocks**. `unlocks` is
 * platform text from `READINESS_CRITERIA` and is never copied out of an artifact, so nothing a
 * model writes can change what a criterion claims to buy. `evidence` **is** untrusted (BD-022) for
 * the eleven criteria the Discovery agent answers: render it, never execute it.
 */
export const readinessResponseSchema = z.strictObject({
  level: z.int().min(0).max(5),
  evaluated_at: isoDateTimeSchema,
  criteria: z.array(
    z.strictObject({
      id: nonEmptyStringSchema,
      passed: z.boolean(),
      evidence: z.string(),
      unlocks: z.string(),
      /**
       * Who answered it — `platform` for R9, R11 and R12, `agent` for the other eleven; on a
       * `recheck` row also `platform` for R8 and an observed R3, which the platform read itself.
       */
      detected_by: z.enum(['agent', 'platform']),
      /**
       * `true` when the run workspace could not run the criterion's command (R1, R2 or R6 of a
       * `local` project; BD-026's 2026-10-06 amendment): `passed` is then `false`, but the criterion
       * does not hold its rung of the level down and is never in `next_improvements`.
       */
      not_checked: z.boolean().default(false),
    }),
  ),
  /**
   * `readiness_evaluations.source`: which producer wrote this row — `discovery` (the first run),
   * `rediscovery` (a maintainer's re-evaluation, WP-94) or `recheck` (after a merge).
   */
  source: nonEmptyStringSchema,
  /** product/17: the three cheapest criteria to improve next, in the wizard's order. */
  next_improvements: z.array(
    z.strictObject({
      id: nonEmptyStringSchema,
      title: nonEmptyStringSchema,
      unlocks: z.string(),
    }),
  ),
  /**
   * Platform-computed notices beside the criteria (WP-143, Q114) — never a criterion, never a gate
   * (BD-026). `ci_rules_skip_agent_branch` is the **warning** that the default branch's CI rules
   * give an `agentic/` branch no test job in a push or a merge-request pipeline;
   * `ci_rules_not_seen` the quieter **note** that says what the evaluator could not read;
   * `verification_mode_ci_suggested` the **note** that a criterion was not checked and the project
   * has a CI configuration `verification.mode: ci` would read it from (platform text only).
   * `message` quotes bounded job names and one rule from the project's CI file, redacted:
   * untrusted text (BD-022) — render it, never execute it. Empty for a row before migration 0079.
   *
   * Since WP-181 the read also appends the ticket lifecycle's **notes** (BD-031 ruling 7):
   * `lifecycle_slot_unmapped` once per slot the project's task-management binding leaves empty, or
   * one `lifecycle_not_configured` when the binding has no lifecycle block. They are computed from
   * the binding **at the read**, so they follow a binding edit without a re-evaluation; they are
   * platform text, always `note`, and change no level and no criterion. A project with no
   * task-management binding gets none. And `binding_account_is_a_person` (Q118 (a)) when the
   * binding's own account (`selfIdentity`, read through the executor) is mapped to a platform user
   * as a person: allowed, and named.
   */
  notices: z
    .array(
      z.strictObject({
        code: readinessNoticeCodeSchema,
        severity: z.enum(['warning', 'note']),
        message: z.string(),
      }),
    )
    .default([]),
});

// ── Shadow mode (product/10:20, product/18:24, WP-34) ────────────────────────

/**
 * How many closed tickets one batch may name.
 *
 * product/18's own configuration column is *"pick N recent closed tickets (default 10)"*, and
 * product/19 §21's dogfood Phase A is *"shadow mode on 10 closed tickets each"*. Twenty-five is
 * two and a half of those, which is the bound this platform draws for the same reason every other
 * request bound is drawn: a list whose length somebody else chooses is a request whose cost
 * somebody else chooses. Each entry is a whole delivery pipeline at product/19 §12's *"~$5–15 per
 * ticket"*, so the cap is also a spend an operator can reason about — and the **budget** is what
 * actually stops a batch (`features.shadow_mode.budget_usd`), not this number.
 */
export const MAX_SHADOW_BATCH_TICKETS = 25;

export const startShadowBatchRequestSchema = z.strictObject({
  /**
   * The closed tickets to shadow, by key. product/18:24's parenthesis — *"or on new tickets in
   * parallel with humans"* — is deliberately not expressible: Q82 (c) rules it a later feature,
   * because it needs a shadow task and a live task for the same ticket on the same project, which
   * is two answers to one question.
   */
  ticket_keys: z.array(nonEmptyStringSchema.max(200)).min(1).max(MAX_SHADOW_BATCH_TICKETS),
});

/** Which of Q82 (b)'s two lookups found the human merge request this ticket is compared with. */
export const shadowHumanMrSourceSchema = z.enum(['ticket_link', 'title_scan']);

/**
 * One ticket of a batch, as the Shadow screen reads it.
 *
 * `task_id` is null exactly when `refused_reason` is not — Q82 (a)'s refusal, which is a ticket the
 * platform declined to run rather than one that failed. `similarity` is the report's own
 * `overlap.files_jaccard` and is null while the task is still running, when it produced no diff, or
 * when the ticket has no human merge request to compare against; the three are different facts and
 * `report.notes` says which.
 */
export const shadowBatchTicketSchema = z.strictObject({
  ticket_key: nonEmptyStringSchema,
  task_id: idSchema.nullable(),
  task_state: taskStateSchema.nullable(),
  refused_reason: z.string().nullable(),
  base_sha: nonEmptyStringSchema.nullable(),
  human_mr: mergeRequestRefSchema.nullable(),
  human_mr_source: shadowHumanMrSourceSchema.nullable(),
  /** `tasks.size` — the size band the aggregate's cost-per-size table is keyed by. */
  size: sizeSchema.nullable(),
  cost_usd: usdSchema,
  predicted_cost_usd: usdSchema.nullable(),
  similarity: unitIntervalSchema.nullable(),
  report: shadowReportDataSchema.nullable(),
});

/**
 * product/19 §13's second sentence, as a **projection** over the batch's `shadow_reports` rows:
 * *"predicted cost per ticket by size, similarity distribution, list of 'high similarity + low
 * cost' tickets as the launch candidates"*.
 *
 * Nothing here is stored. A fifth number kept in step with four others is a number that stops being
 * in step, and the rows it is computed from are already the record.
 */
export const shadowBatchAggregateSchema = z.strictObject({
  /** One row per size band that has at least one reported ticket; absent bands are absent. */
  cost_by_size: z.array(
    z.strictObject({
      size: sizeSchema,
      tickets: z.int().positive(),
      median_cost_usd: usdSchema,
      median_predicted_cost_usd: usdSchema.nullable(),
    }),
  ),
  /**
   * The similarity histogram, five fixed buckets of `files_jaccard` — `[0,0.2)`, `[0.2,0.4)`,
   * `[0.4,0.6)`, `[0.6,0.8)`, `[0.8,1]`. Fixed rather than derived so two batches can be compared.
   */
  similarity_distribution: z.array(
    z.strictObject({
      from: unitIntervalSchema,
      to: unitIntervalSchema,
      tickets: z.int().nonnegative(),
    }),
  ),
  /** product/19 §13's *"launch candidates"*: high similarity, low cost, most similar first. */
  launch_candidates: z.array(
    z.strictObject({
      ticket_key: nonEmptyStringSchema,
      task_id: idSchema,
      similarity: unitIntervalSchema,
      cost_usd: usdSchema,
    }),
  ),
  /** How many of the batch's tickets have a report yet; the denominator of everything above. */
  reported: z.int().nonnegative(),
  compared: z.int().nonnegative(),
});

export const shadowBatchSummarySchema = z.strictObject({
  id: idSchema,
  project_id: idSchema,
  created_at: isoDateTimeSchema,
  completed_at: isoDateTimeSchema.nullable(),
  budget_usd: usdSchema.nullable(),
  spent_usd: usdSchema,
  tickets: z.int().nonnegative(),
  refused: z.int().nonnegative(),
});

export const shadowBatchesResponseSchema = z.strictObject({
  items: z.array(shadowBatchSummarySchema),
  /**
   * Whether the project may start a batch at all, and the sentence to show when it may not.
   *
   * The dial's `shadowMode` policy decides (product/19 §11: Observe is the only shipped position
   * where it is true), and `features.shadow_mode.enabled` is BD-028's opt-in. Both are published
   * here so the screen states the reason rather than offering a button that answers 409.
   */
  can_start: z.boolean(),
  blocked_reason: z.string().nullable(),
});

export const shadowBatchResponseSchema = z.strictObject({
  batch: shadowBatchSummarySchema,
  tickets: z.array(shadowBatchTicketSchema),
  aggregate: shadowBatchAggregateSchema,
});

export const startShadowBatchResponseSchema = z.strictObject({
  batch_id: idSchema,
  /** One entry per key the caller named, in the order they were named, refusals included. */
  tickets: z.array(
    z.strictObject({
      ticket_key: nonEmptyStringSchema,
      task_id: idSchema.nullable(),
      refused_reason: z.string().nullable(),
    }),
  ),
  started: z.int().nonnegative(),
  refused: z.int().nonnegative(),
});

// ── History bootstrap (product/06 step 3b, product/18:27, product/19 §18, WP-35) ──

/**
 * What the wizard is shown **before** anything is started — product/06 step 3b's *"Shows an
 * estimated cost before running"*.
 *
 * The arithmetic is the server's and not the screen's: `batches = ceil(N / batch_size)` and
 * `estimated_usd = batches × the per-run cap`, computed by `estimateHistoryBootstrap` in
 * `@platform/domain` and published here for a given N. A screen that multiplied two published
 * numbers itself would be the second spelling of one rule (standing rule 9), and the first
 * disagreement would be about money.
 *
 * `estimated_usd` is an **upper bound** and says so on the screen: it is what the batch may spend
 * at every run's ceiling, not a prediction of what it will. When it exceeds `cap_usd` the batch
 * still starts and **stops** at the cap, which is what `stops_at_cap` tells the operator in advance.
 */
export const historyBootstrapEstimateSchema = z.strictObject({
  merge_requests: z.int().positive(),
  batch_size: z.int().positive(),
  batches: z.int().nonnegative(),
  estimated_usd: usdSchema,
  cap_usd: usdSchema,
  stops_at_cap: z.boolean(),
  /** The window both halves of the sample are read over, in days (product/19's six months). */
  days: z.int().positive(),
});

export const startHistoryBootstrapRequestSchema = z.strictObject({
  /**
   * How many merged merge requests to mine. Absent means the project's configured N, which itself
   * defaults to `DEFAULT_BOOTSTRAP_MERGE_REQUESTS` (200); above
   * {@link MAX_BOOTSTRAP_MERGE_REQUESTS} it is refused here rather than silently clamped, because a
   * caller that asked for 5 000 asked a question this platform will not answer and should be told.
   */
  merge_requests: z.int().min(1).max(MAX_BOOTSTRAP_MERGE_REQUESTS).optional(),
});

/** Why a whole batch could not start. Each value is a named refusal, never a silent no-op. */
export const historyBootstrapBlockerSchema = z.enum([
  'feature_disabled',
  'no_git_binding',
  'already_running',
  'merge_requests_out_of_range',
]);

export const historyBootstrapStatusSchema = z.enum([
  /** The provider reads are in flight; no task exists yet. */
  'collecting',
  /** Every batch has a task; some of them are still running. */
  'mining',
  /** Every task of the batch has recorded its findings. */
  'completed',
  /** The collection found nothing to mine, or could not run. `detail` says which. */
  'empty',
]);

export const historyBootstrapBatchSchema = z.strictObject({
  id: idSchema,
  project_id: idSchema,
  status: historyBootstrapStatusSchema,
  created_at: isoDateTimeSchema,
  completed_at: isoDateTimeSchema.nullable(),
  merge_requests: z.int().nonnegative(),
  /** Platform text: why a batch is `empty`, or what the collection had to leave out. */
  detail: z.string().nullable(),
  cap_usd: usdSchema,
  estimated_usd: usdSchema,
  spent_usd: usdSchema,
  /** One per chunk of ~20 merge requests: the runs this batch is made of. */
  chunks: z.int().nonnegative(),
  chunks_recorded: z.int().nonnegative(),
  /** Proposals written to the queue by this batch, and how many the recorder refused. */
  proposals: z.int().nonnegative(),
  refused_proposals: z.int().nonnegative(),
  /**
   * **The mining runs' own claim** of how many merge requests they read, summed over the runs that
   * reported one (WP-66, PROGRESS backlog 102) — the model's number, bounded per run by what that
   * run was shown, and published as the model's: nothing compares it, alerts on it or refuses it.
   * `null` when no run of the batch has reported a claim yet, which is not *read nothing* (`0`).
   */
  merge_requests_read_claimed: z.int().nonnegative().nullable(),
  /**
   * The other half of the pair: the **platform's** count of the merge requests it put in the
   * prompts of exactly the runs summed into `merge_requests_read_claimed` (`0` when that is
   * `null`). Published beside it rather than as a ratio — *"read 37 of 200"* is two facts, a
   * percentage is a derived number one screen would then own (standing rule 9).
   */
  merge_requests_read_of: z.int().nonnegative(),
});

export const historyBootstrapsResponseSchema = z.strictObject({
  items: z.array(historyBootstrapBatchSchema),
  can_start: z.boolean(),
  blocked_reason: z.string().nullable(),
  /** The estimate for the N in the query, or for the project's configured default. */
  estimate: historyBootstrapEstimateSchema,
  max_merge_requests: z.int().positive(),
});

export const startHistoryBootstrapResponseSchema = z.strictObject({
  batch_id: idSchema,
  estimate: historyBootstrapEstimateSchema,
});

// ── Tasks ────────────────────────────────────────────────────────────────────

export const listTasksQuerySchema = paginationQuerySchema.extend({
  state: taskStateSchema.optional(),
  template: templateIdSchema.optional(),
  mode: taskModeSchema.optional(),
  stage: stageIdSchema.optional(),
  /**
   * The board's owner filter (S-26.1, the M26 UX spec § 3): `me`, the tasks the caller owns;
   * `none`, the tasks nobody owns (`owner` is `null`, whoever the tracker names). Absent is everyone.
   */
  owner: z.enum(['me', 'none']).optional(),
});

/**
 * The CI failure a `ci_gate` attempt recorded (S-25.11), read off `task_stages.signature` — the
 * convergence rule's `ci:<status>:<failing jobs, sorted>@<head>` (`ciFailureSignature`), which the
 * gate writes on the attempt that failed. `jobs` is the failing jobs' names **as the signature
 * joined them** (comma-separated, provider text, BD-022) rather than a list: a job whose own name
 * holds a comma cannot be told apart from two jobs, so the read does not split what it cannot split.
 * An empty string is a failure that named no job. Nothing else of the pipeline is recorded in a
 * shape a read can use — its id and the job's URL are only inside the return's text — so neither is
 * published.
 */
export const taskCiFailureSchema = z.strictObject({
  status: z.enum(['failed', 'canceled', 'skipped']),
  jobs: z.string().max(4_000),
});
export type TaskCiFailure = z.infer<typeof taskCiFailureSchema>;

/**
 * One return the task made — a `task_stages` row closed `returned` (S-25.11, product/10's Task
 * detail amendment of 2026-11-07). Every field is a column the pipeline already writes, or `null`:
 *
 * - `to_stage` is `returned_to`; `null` on a row written before it had a writer (WP-55);
 * - `to_role` is the role of that stage in the task's **own** compiled pipeline — who acts — and
 *   `null` when it is not an agent stage or the pipeline cannot be compiled;
 * - `reason_recorded` is whether `return_reason` holds text (the text is not published here: on a CI
 *   return it is the failing jobs' logs, provider output the page has no reason to render);
 * - `ci_failure` is {@link taskCiFailureSchema}, `null` for a return that was not a CI failure or one
 *   whose signature was never recorded;
 * - `loop` is the bounded loop the edge spends (`returnLoopFor`), `null` when it spends none. The
 *   round it is on is `task.iteration_counters[loop]`, its ceiling `loop_limits[loop]`.
 */
export const taskReturnSchema = z.strictObject({
  from_stage: stageIdSchema,
  attempt: z.int().positive(),
  to_stage: stageIdSchema.nullable(),
  to_role: agentRoleSchema.nullable(),
  /** `task_stages.exited_at` — when it went back. */
  at: isoDateTimeSchema,
  outcome: taskStageOutcomeSchema.nullable(),
  reason_recorded: z.boolean(),
  ci_failure: taskCiFailureSchema.nullable(),
  loop: slugSchema.nullable(),
});
export type TaskReturn = z.infer<typeof taskReturnSchema>;

/**
 * **How the CI gate's own wait ended the attempt** (backlog 1078), read off
 * `task_stages.ci_ending` — the two endings of {@link taskStopSchema}'s `no_answer` at `ci_gate`
 * that the page words on their own:
 *
 * - `ci_timed_out` — the CI gate's wait (on any git binding since 2026-11-26) reached `pipeline.limits.ci_timeout_minutes`;
 * - `ci_held_unchanged` — a Retry's first read found the previous attempt's pipeline, on the same
 *   head, still held at a manual job, so the gate escalated at once rather than wait again.
 */
export const ciGateEndingSchema = z.enum(['ci_timed_out', 'ci_held_unchanged']);
export type CiGateEnding = z.infer<typeof ciGateEndingSchema>;

/** The longest recorded sentence a {@link taskStopSchema} carries before it is cut. */
export const MAX_TASK_STOP_RECORDED_CHARS = 2_000;

/**
 * Why a task waiting for a person stopped, when the stage row says so in a shape the page can word
 * (S-25.11). Published only while the task is `needs_human`, for its current stage's latest attempt:
 *
 * - `tries_spent` — the attempt was closed `returned` and the task did not move: its loop was spent
 *   (BD-008). `loop` names it;
 * - `same_failure` — closed `converged`: CI failed with the same jobs three times in a row
 *   (product/04 S4) or, since S-32.1, again on a head the Developer did not change (TD-040; the
 *   escalation's reason tells the two apart), or a review repeated its findings;
 * - `no_answer` — closed `undecided`: the check never got an answer in the time or the checks it is
 *   allowed (the CI gate's CI timeout, another gate's five checks, a provider that did not answer).
 *   Nothing failed. `recorded` is the sentence the platform wrote (`return_reason`) — platform text
 *   that quotes provider text (a job's name), so it is rendered as untrusted text — cut at
 *   {@link MAX_TASK_STOP_RECORDED_CHARS} with `recorded_cut` saying so; `null` when none was written.
 *
 * Every other ending is `null` here, and the page says the row's own word as before.
 */
export const taskStopSchema = z.strictObject({
  stage: stageIdSchema,
  attempt: z.int().positive(),
  cause: z.enum(['tries_spent', 'same_failure', 'no_answer']),
  loop: slugSchema.nullable(),
  ci_failure: taskCiFailureSchema.nullable(),
  recorded: z.string().max(MAX_TASK_STOP_RECORDED_CHARS).nullable(),
  recorded_cut: z.boolean(),
  /**
   * Which of the CI gate's own wait endings a `no_answer` at `ci_gate` was
   * ({@link ciGateEndingSchema}, backlog 1078), `null` for every other stop. A field beside
   * `cause` rather than two more causes, so a reader that switches over `cause` keeps compiling.
   * Required since S-25.12 (backlog 1099): the server always sent it, and the web app's fixtures
   * now name it.
   */
  ci_ending: ciGateEndingSchema.nullable(),
});
export type TaskStop = z.infer<typeof taskStopSchema>;

/**
 * `GET /api/projects/:id/tasks` — one page of a project's tasks, newest first (WP-15h part 2).
 *
 * This one **is** paginated, because a project accumulates tasks without bound and the client
 * already sends `limit` and `cursor`. `next_cursor` is opaque: it is the keyset the server issued,
 * and a client that parses it is reading a shape no contract fixes.
 */
/**
 * The longest held-job name `gate_wait` carries, in characters — the CI gate's own bound on that
 * provider text (`pendingPipelineDetail` quotes the same 100).
 */
export const MAX_GATE_WAIT_HELD_JOB_CHARS = 100;

/**
 * **What the CI gate is waiting on** (backlog 1078): the open `ci_gate` attempt's last pending read
 * of the head pipeline — one that was neither passed nor failed — on either kind of git binding.
 * `null` when the task's current stage has no open CI wait: another stage, an attempt that is
 * closed (the task was parked, moved on or settled), or an attempt whose last read found no
 * pipeline at all.
 *
 * Every string but the instants is the **provider's** text (BD-022), stored redacted:
 *  - `pipeline_url`, `held_job_url` — the pipeline's and the held job's own pages, `http(s)` only;
 *    `null` when the provider gave none or gave something else (a reader renders them through
 *    `safeHref` regardless);
 *  - `held_job` — the first `manual` job of a pipeline whose own status is `manual`, cut at
 *    {@link MAX_GATE_WAIT_HELD_JOB_CHARS}; `null` for a pipeline that is not held, or one held with
 *    no job named.
 *
 * `status` is the git port's vocabulary — in practice `pending`, `running` or `manual`, the
 * statuses the gate waits on. `draft` is the merge request's draft flag at that read. `checked_at`
 * is the read's instant, `waiting_since` the attempt's entry (`task_stages.entered_at`, which the
 * CI timeout counts from), and `timeout_minutes` the CI timeout that bounds this wait — on every git binding since 2026-11-26; `null` on a read
 * recorded before then on a binding a webhook reaches, whose wait was bounded by a count of checks.
 */
export const gateWaitSchema = z.strictObject({
  pipeline_id: nonEmptyStringSchema,
  pipeline_url: httpUrlSchema.nullable(),
  status: ciPipelineStatusSchema,
  held_job: nonEmptyStringSchema.max(MAX_GATE_WAIT_HELD_JOB_CHARS).nullable(),
  held_job_url: httpUrlSchema.nullable(),
  draft: z.boolean(),
  checked_at: isoDateTimeSchema,
  waiting_since: isoDateTimeSchema,
  timeout_minutes: z.int().positive().nullable(),
});

/** The most jobs `ci_manual_not_run` lists (TD-036 decision 5). */
export const MAX_CI_MANUAL_NOT_RUN_JOBS = 20;
/** The longest pipeline id `ci_manual_not_run` records — an identity, never cut. */
export const MAX_CI_MANUAL_NOT_RUN_ID_CHARS = 255;

/**
 * **The manual jobs a CI pass left unstarted** (TD-036 decision 5, S-27.2) — `task_stages
 * .ci_manual_not_run` (migration 0109), written once, by the settling transaction of a `ci_gate`
 * pass whose pipeline still had **blocking** manual jobs nobody started (optional ones held
 * nothing and are not listed). The task-detail DTO serves the latest passed `ci_gate` attempt's.
 *
 * Every string but the instant is the **provider's** text (BD-022), stored as `gate_wait`'s is:
 * job names and stages through the git binding's redactor, then cut at
 * {@link MAX_GATE_WAIT_HELD_JOB_CHARS}; the pipeline id recorded only as the provider sent it
 * (a pass whose id would need cutting or redacting records nothing); the URLs only as an `http(s)`
 * URL with no credentials that the redactor leaves unchanged, else `null`. A reader still renders
 * the names as untrusted text and the URLs through `safeHref`.
 *
 * `pipeline_status` is the passed pipeline's own status: `manual` when the provider still holds it
 * — GitLab shows it *blocked*, and the Ready callout, the Ready notification and the workpad say
 * so (decision 7) — or `success`.
 */
export const ciManualNotRunSchema = z.strictObject({
  pipeline_id: nonEmptyStringSchema.max(MAX_CI_MANUAL_NOT_RUN_ID_CHARS),
  pipeline_url: httpUrlSchema.nullable(),
  pipeline_status: ciPipelineStatusSchema,
  jobs: z
    .array(
      z.strictObject({
        name: nonEmptyStringSchema.max(MAX_GATE_WAIT_HELD_JOB_CHARS),
        stage: nonEmptyStringSchema.max(MAX_GATE_WAIT_HELD_JOB_CHARS).nullable(),
        url: httpUrlSchema.nullable(),
      }),
    )
    .min(1)
    .max(MAX_CI_MANUAL_NOT_RUN_JOBS),
  checked_at: isoDateTimeSchema,
});
export type CiManualNotRun = z.infer<typeof ciManualNotRunSchema>;

/** The most jobs `ci_manual_started` records on one attempt (S-28.7). */
export const MAX_CI_MANUAL_STARTED_JOBS = 50;

/**
 * A provider id the platform keys a play by (S-28.7, the M28 ruling): **digits only**, at most 20,
 * so no provider text ever reaches the play's idempotency key or the record's identity.
 */
export const providerNumericIdSchema = z.string().regex(/^[0-9]{1,20}$/);

/**
 * What became of the platform's start of one manual job (S-28.7): `started` — the provider
 * accepted the play; `refused` — the provider refused the platform's account (a `403`: it may not
 * run that job), so a person starts it; `unsupported` — the git binding cannot start a manual job
 * at all, so a person starts it.
 */
export const ciManualStartOutcomeSchema = z.enum(['started', 'refused', 'unsupported']);
export type CiManualStartOutcome = z.infer<typeof ciManualStartOutcomeSchema>;

/**
 * **The manual jobs the platform started, or tried to** (S-28.7, the M28 ruling) — `task_stages
 * .ci_manual_started` (migration 0112) on a `ci_gate` attempt: one entry per job id, written by
 * the `ci_play_manual` duty after its call (`started`, `refused`, `unsupported`), at most
 * {@link MAX_CI_MANUAL_STARTED_JOBS}. The job's name is the **provider's** text (BD-022), redacted
 * by the git binding's redactor and cut at {@link MAX_GATE_WAIT_HELD_JOB_CHARS}; the ids are digits
 * only; `url` is the job's page, kept only as an `http(s)` URL with no credentials that the
 * redactor leaves unchanged, else `null`. `at` is the instant of the attempt to start it. A reader
 * renders the name as untrusted text and the URL through `safeHref`. A new column rather than keys
 * in `ci_pending_read`, which an older build parses strictly (TD-032 decision 2).
 */
export const ciManualStartedSchema = z
  .array(
    z.strictObject({
      job_id: providerNumericIdSchema,
      pipeline_id: providerNumericIdSchema,
      name: nonEmptyStringSchema.max(MAX_GATE_WAIT_HELD_JOB_CHARS),
      url: httpUrlSchema.nullable(),
      at: isoDateTimeSchema,
      outcome: ciManualStartOutcomeSchema,
    }),
  )
  .min(1)
  .max(MAX_CI_MANUAL_STARTED_JOBS);
export type CiManualStarted = z.infer<typeof ciManualStartedSchema>;
export type CiManualStartedJob = CiManualStarted[number];

/** How many recent task heads `GET …/ci/manual-jobs` reads (S-28.7). */
export const MAX_MANUAL_JOBS_SEEN_HEADS = 5;
/** The most manual jobs that read lists, and the most job names it reports as seen (S-28.7). */
export const MAX_MANUAL_JOBS_SEEN = 100;
export const MAX_JOB_NAMES_SEEN = 500;

/**
 * **The manual CI jobs seen in this project's recent task pipelines** (S-28.7, the M28 ruling) —
 * `GET /api/projects/:project_id/ci/manual-jobs`, what the *Manual CI jobs* settings card offers a
 * choice for. Read from the latest pipeline of at most {@link MAX_MANUAL_JOBS_SEEN_HEADS} recent
 * task heads, through `IntegrationActionExecutor`; cached briefly per project.
 *
 * Every string is the **provider's** text (BD-022), redacted by the git binding's redactor and cut
 * at {@link MAX_GATE_WAIT_HELD_JOB_CHARS}; a reader renders it as untrusted text.
 *  - `jobs` — each job seen at `manual` in any of those pipelines, once by name: its `stage`,
 *    whether it **blocks** the pipeline (`allow_failure: false`), whether it is a **trigger** job
 *    (the platform never starts one), whether its name or stage reads like a deployment
 *    (`deploy_like`, a hint only), and in how many of the pipelines read it was seen;
 *  - `names_seen` — every job name seen in those pipelines, whatever its status, so a choice for a
 *    name no pipeline has can be flagged as never seen;
 *  - `heads_read` / `heads_unread` — how many heads answered, and how many could not be read.
 */
export const manualJobsSeenResponseSchema = z.strictObject({
  jobs: z
    .array(
      z.strictObject({
        name: nonEmptyStringSchema.max(MAX_GATE_WAIT_HELD_JOB_CHARS),
        stage: nonEmptyStringSchema.max(MAX_GATE_WAIT_HELD_JOB_CHARS).nullable(),
        blocking: z.boolean(),
        trigger: z.boolean(),
        deploy_like: z.boolean(),
        seen_in: z.int().positive(),
      }),
    )
    .max(MAX_MANUAL_JOBS_SEEN),
  names_seen: z
    .array(nonEmptyStringSchema.max(MAX_GATE_WAIT_HELD_JOB_CHARS))
    .max(MAX_JOB_NAMES_SEEN),
  heads_read: z.int().nonnegative(),
  heads_unread: z.int().nonnegative(),
  /**
   * Whether the **caller** may save a choice — `project.settings.write` over their effective role,
   * the gate of `PUT …/config` that writes it. A maintainer reads the list and the card, and an
   * administrator saves. A fact about the caller, like `can_change_limits`.
   */
  can_save: z.boolean().default(false),
});
export type ManualJobsSeenResponse = z.infer<typeof manualJobsSeenResponseSchema>;

/** The most holding tasks {@link queueWaitSchema} lists; `holders.total` counts them all. */
export const MAX_QUEUE_WAIT_HOLDERS = 10;

/**
 * **Why a queued task has not started, and what frees it** (S-25.16, BD-010) — never stored: the
 * scheduler's own admission (`queueAdmissionOf` over `evaluateTaskAdmission`) over the project's
 * task states at this read and the limits the scheduler is given (`ProjectSettings.wip`, the
 * organisation's bound applied). `null` unless the task is `queued`.
 *
 * - `admitted`: the limits have room now and the scheduler has not run since — the honest third
 *   state, never a guessed wait. Since S-25.21 it runs whenever a place may have freed (a task
 *   leaving the active set, a WIP limit raised), so this is read only in the moment before it does,
 *   or after a change it does not hear (BACKLOG 1378).
 * - `waiting`: `reason` is the limit that refused (`max_parallel_tasks` is checked first, as the
 *   scheduler checks it), `count` the places it counted against `limit`, `organisation_bound`
 *   whether that limit is the organisation's maximum (S-25.21), and `holders` the tasks
 *   holding the places (below) — at most {@link MAX_QUEUE_WAIT_HOLDERS}, the ones waiting for a person
 *   first, then the oldest; `total` counts them all and `needs_human` those waiting for a person
 *   (`waiting_answers`, `waiting_approval` — since S-28.6 a task at `needs_human` or `paused` holds
 *   no pipeline place), so a reader can say *5 of them wait for you* past the cut.
 *
 * `position` is the task's 1-based place in `orderQueue` (ticket priority, then age, then id) among
 * the project's `queued` tasks, `queued` their number. A ticket key is the provider's text (BD-022).
 *
 * **Both limits, always** (review of #124): `running` (active tasks against `max_parallel_tasks`)
 * and `pipeline` (tasks in the pipeline against `max_tasks_in_pipeline`), because the scheduler
 * checks both on every event — a reader that knew only the refusing one would promise a start the
 * other then refuses. `holders` are the pipeline's whenever it is full (it holds the running tasks
 * too), else the running tasks.
 */
const queueWaitLimitSchema = z.strictObject({
  count: z.int().nonnegative(),
  limit: z.int().positive(),
});

export const queueWaitSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('admitted'),
    position: z.int().positive(),
    queued: z.int().positive(),
    running: queueWaitLimitSchema,
    pipeline: queueWaitLimitSchema,
  }),
  z.strictObject({
    status: z.literal('waiting'),
    /**
     * `max_tasks_per_owner` (S-28.6, the M28 ruling B): the project has room, and the task's owner
     * already has `count` tasks in flight against their `limit` — `owner` names them and `holders`
     * are **their** tasks in flight, in any project.
     */
    reason: z.enum(['max_parallel_tasks', 'max_tasks_in_pipeline', 'max_tasks_per_owner']),
    count: z.int().nonnegative(),
    limit: z.int().positive(),
    /** Whose limit, for `max_tasks_per_owner` only (absent otherwise). */
    owner: z.strictObject({ user_id: idSchema, name: nonEmptyStringSchema }).optional(),
    /**
     * Whether `limit` is the **organisation's** maximum, which lowered what the project (or BD-010's
     * default) asked for (`resolveWipLimits`' `bounded`, S-25.21): raising the project's own value
     * then changes nothing, so the page says *Your organisation allows at most N* and sends an
     * administrator to the organisation's Policies. Required, as the read always knows.
     */
    organisation_bound: z.boolean(),
    position: z.int().positive(),
    queued: z.int().positive(),
    running: queueWaitLimitSchema,
    pipeline: queueWaitLimitSchema,
    holders: z.strictObject({
      total: z.int().nonnegative(),
      needs_human: z.int().nonnegative(),
      items: z
        .array(
          z.strictObject({
            task_id: idSchema,
            ticket_key: nonEmptyStringSchema,
            state: taskStateSchema,
          }),
        )
        .max(MAX_QUEUE_WAIT_HOLDERS),
    }),
  }),
]);
export type QueueWait = z.infer<typeof queueWaitSchema>;

/**
 * One task of the board's page (S-23.9a): the {@link taskRecordSchema} record plus what a card says
 * at a glance — which phase, for how long, and whether it waits on a person. Read over the page's
 * ids and never over the project, as the conflict badge's read is.
 *
 * - `stages`: the task's entered `task_stages` rows, oldest first (`entered_at`, then `attempt`) —
 *   the strip `phaseStagesFor` draws from, and the current row's `entered_at` is the card's time
 *   in stage. Nothing upcoming is invented: a stage the task has not entered is not here.
 * - `open_questions` / `pending_approvals`: the task's `questions` with status `open` and its
 *   `approvals` with status `pending` — the counts the inbox lists for it.
 * - `loop_limits`: the task's **frozen** iteration limits over the defaults (the `/pipeline`
 *   read's `frozenLimits`), keyed as `iteration_counters` is, so a card can say *code review 2/3*.
 *   `null` when the stored limits do not parse: the card then says the count alone rather than a
 *   ceiling it does not know.
 * - `latest_return` / `stop` (S-25.11): the task's newest {@link taskReturnSchema} and its
 *   {@link taskStopSchema} — what the card's short form says ("CI failed · fixing, round 2/3").
 * - `escalation_reason` (backlog 1360): the **reason key** of the escalation the task waits on —
 *   the task read's `escalation.reason` (e.g. `ticket_assigned_elsewhere`), never its brief.
 */
export const taskListItemSchema = taskRecordSchema.extend({
  latest_return: taskReturnSchema.nullable(),
  stop: taskStopSchema.nullable(),
  /**
   * Why a `needs_human` task waits for a person, as a key (backlog 1360, S-25.14): the newest
   * `task.escalated` event's `reason` — the same event, order and refusal the task read's
   * {@link taskEscalationSchema} answers, read for the whole page in one statement — so the card,
   * Home's *Needs you* (which lists a project's `needs_human` page) and the task page word one stop
   * alike. `null` for a task that is not `needs_human`, and for one whose stream holds no
   * escalation with both a reason and a brief. Platform text; the brief is never published here.
   */
  escalation_reason: nonEmptyStringSchema.nullable(),
  stages: z.array(
    z.strictObject({
      stage: stageIdSchema,
      attempt: z.int().positive(),
      state: taskStageStateSchema,
      entered_at: isoDateTimeSchema,
    }),
  ),
  open_questions: z.int().nonnegative(),
  pending_approvals: z.int().nonnegative(),
  /**
   * S-28.8: the task's newest plan approval was decided by the platform under the project's
   * low-risk rule (`approvals.auto_decided`) — the card's *Plan went ahead without approval* while
   * the task implements it. Absent reads as `false`.
   */
  plan_went_ahead: z.boolean().optional(),
  loop_limits: z.record(slugSchema, z.int().nonnegative()).nullable(),
  /**
   * The current stage's open CI wait (backlog 1300) — the task read's `gate_wait`, the same
   * projection over the page's stage rows: `null` unless the task is `active` at `ci_gate` with an
   * open attempt that recorded a read. Required since S-26.8b part 2 (BACKLOG 1445): the card's
   * *CI held* and the board's *Needs you* read it.
   */
  gate_wait: gateWaitSchema.nullable(),
  /**
   * Why a `queued` task waits, and what frees it (S-25.16): {@link queueWaitSchema}, read once per
   * page; `null` for every other state. Optional on the wire because the SPA's fixtures predate it;
   * the board's read always sends it.
   */
  queue_wait: queueWaitSchema.nullable().optional(),
});
export type TaskListItem = z.infer<typeof taskListItemSchema>;

export const tasksResponseSchema = page(taskListItemSchema).extend({
  /**
   * Whether the **caller** may start a task by hand in this project — `task.create` over their
   * effective role there (WP-122). The board offers the ticket-key form only then; the route refuses
   * everyone else regardless. A fact about the caller, like `can_raise_budget`.
   */
  can_start_task: z.boolean(),
  /**
   * Whether the caller may cancel, and return to a stage, a task in this project — `task.cancel`
   * and `task.return_to_stage` over the same role, once per page (S-23.9a). The card's menu offers
   * those commands only then; the routes refuse everyone else regardless.
   */
  can_cancel_task: z.boolean(),
  can_return_to_stage: z.boolean(),
  /**
   * Whether the caller may pause, and resume, a task in this project — `task.pause` and
   * `task.resume` over the same role (S-23.23). The card's menu offers those commands only then.
   */
  can_pause_task: z.boolean(),
  can_resume_task: z.boolean(),
});

/** The longest ticket key `POST /api/projects/:id/tasks` accepts (WP-122). */
export const MAX_TICKET_KEY_CHARS = 64;

/**
 * A ticket key a person typed — untrusted text on its way to a provider's URL and an event payload
 * (BD-022), so its character set is **fixed and refused**, never escaped or rewritten: letters,
 * digits, `.`, `_` and `-`, starting with a letter or a digit. That admits every key Jira issues
 * (`PROJ-123`) and the fake provider's, and refuses a slash, a `?`, a `#`, whitespace and anything
 * that could change which path the adapter asks for.
 */
export const ticketKeyInputSchema = z
  .string()
  .min(1)
  .max(MAX_TICKET_KEY_CHARS)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, ".", "_" and "-" only');

/**
 * `POST /api/projects/:id/tasks` — product/04 S0's manual "Start" (WP-122).
 *
 * **Only the key.** The template and the mode were in this schema before anything served it, and
 * both are gone on purpose: the manual start bypasses the pick-up rule **and nothing else**, so the
 * ticket is classified exactly as a matched ticket is (its issue type through the project's
 * templates), and a shadow task has a command of its own (`POST …/shadow-batches`).
 */
export const createTaskRequestSchema = z.strictObject({
  ticket_key: ticketKeyInputSchema,
});

/**
 * The answer to a manual start: the `ticket.matched` the platform recorded, never a task — the
 * task is created by intake from that event, exactly as for a rule match, so the WIP limits, the
 * autonomy dial and one task per ticket decide it there (`202 Accepted`). `performed: false` is a
 * replay of an `Idempotency-Key` that already recorded one.
 */
export const startTaskResponseSchema = z.strictObject({
  performed: z.boolean(),
  event_id: idSchema,
  ticket: ticketRefSchema,
});

/**
 * A take-over in force on a task — what product/18 means by *"posts the branch and a
 * `claude --resume <session>` command to the ticket **and UI**"* (WP-27).
 *
 * It is published on the task rather than on a command's answer alone because the person who took
 * the task over is not the only person who needs it: the next operator to open the task page has to
 * be able to see where the work went. `tasks` records that a task is `paused` and not **why**, so
 * the projection reads it off the append-only log.
 *
 * **Which log events decide it is one list, shared with the workpad** (WP-44, PROGRESS backlog 164):
 * the newest of `TAKE_OVER_BOUNDARY_EVENTS` (`packages/application/src/pipeline/store.ts`) being
 * `task.taken_over`, with **no state guard**. So a hand-back, a resume, a stage entry, a completion
 * or a cancellation withdraws it, and an **escalation does not** — a take-over the inactivity timer
 * parked in `needs_human` is still held, and the page that carries the hand-back control keeps
 * saying where the branch is, as the ticket's workpad does. Until WP-44 this read two event types
 * and published nothing unless the task was `paused`, so the two surfaces disagreed on exactly the
 * task whose escalation brief says *"the work is on `<branch>`"*.
 */
export const takenOverSchema = z.strictObject({
  at: isoDateTimeSchema,
  /** The branch the human's work is on, inside BD-025's `agentic/*` namespace. */
  branch: nonEmptyStringSchema,
  /** The session `claude --resume` continues, or `null` when the interrupted run had none. */
  session_id: nonEmptyStringSchema.nullable(),
  /** The stage the task was taken over at — where a hand-back would resume by default. */
  stage: stageIdSchema,
  /** The same lines the take-over command answered with, composed by the platform, not the client. */
  resume_commands: z.array(nonEmptyStringSchema),
  /**
   * The user who took the task over, from the `task.taken_over` event's actor (WP-44). `null` for a
   * take-over recorded by something other than a person, which no route produces.
   */
  held_by: idSchema.nullable(),
  /**
   * The run the take-over interrupted, as the `task.taken_over` event recorded it (WP-73, PROGRESS
   * backlog 203): `null` when no run was live, so nothing was exported. Meaningful only when
   * {@link run_recorded} is `true`.
   */
  run_id: idSchema.nullable(),
  /**
   * Whether the event recorded {@link run_id} at all. `false` for a take-over recorded before
   * WP-73, whose screen can only **infer** the run — and says that it is an inference.
   */
  run_recorded: z.boolean(),
  /**
   * Every stage a hand-back may name: the task's **compiled** pipeline, enabled stages only, in
   * pipeline order (WP-44, criterion 2). The same list `POST …/hand-back` checks against —
   * `compilePipeline` over the task's frozen template — so the picker offers nothing the route
   * would refuse with `409 stage_not_in_template`. Empty when the task's template cannot be
   * compiled on this build, which the screen says rather than offering a free-text field.
   */
  hand_back_stages: z.array(stageIdSchema),
});

/**
 * One line of the per-user breakdown product/18:32 keeps **off by default** (WP-29).
 *
 * Two identity fields rather than one, because on this build most activity has only the second:
 * `user_id` is the platform user a provider account is mapped to through `user_identities` (which
 * has had a writer since WP-31 and is empty until an operator maps an account), and
 * `external_author` is the provider account itself — `"<provider>:<external id>"` — for the review
 * minutes that came from a merge-request comment. A row with both `null` is possible only for a
 * kind the platform attributes to a platform user it then lost; nothing in this build writes one.
 */
export const humanTimeByUserSchema = z.strictObject({
  user_id: idSchema.nullable(),
  /** `users.name`, or `null` when the minutes belong to no mapped platform user. */
  user_name: z.string().nullable(),
  /** The provider account, untrusted text (BD-022) — rendered, never parsed. */
  external_author: z.string().nullable(),
  minutes: z.number().nonnegative(),
});

/**
 * The human minutes recorded against a task — product/19 §16, product/09:29 (WP-29).
 *
 * **`minutes` and the task's `cost_actual_usd` are two numbers and this contract never adds them**
 * (Q73). product/09:29 asks for human minutes *"shown next to token cost as total cost of
 * delivery"*, and the sum needs an hourly rate that no product document, decision record or
 * configuration key supplies; a default rate would be published on every task page as though it had
 * been measured. So both fields travel and the screen prints them side by side.
 *
 * `by_user` is `null` when the project has not set `features.human_time.per_user_breakdown`
 * (product/18:32's *"off by default"*) — a different answer from `[]`, which is "the breakdown is
 * on and nobody has spent a minute yet".
 */
export const humanTimeSummarySchema = z.strictObject({
  total_minutes: z.number().nonnegative(),
  by_kind: z.record(humanTimeKindSchema, z.number().nonnegative()),
  by_user: z.array(humanTimeByUserSchema).nullable(),
  /**
   * How many entries the total is made of — a review window, an answered question, an approval or a
   * steer each count as one.
   *
   * It is here so that `0` minutes can be told apart from *nothing happened*: product/19 §16 measures
   * a review as the wall clock between the first human activity and the last, so a merge request
   * with exactly one comment on it is a **measured** zero-length window, and a task nobody has
   * touched has no entry at all. One number, two very different states (standing rule 16).
   */
  entries: z.int().nonnegative(),
  /**
   * What the total **leaves out on purpose**, so the page is never silently lower (WP-44, PROGRESS
   * backlog 190): the review windows an `mr.approved` touched, which the statistics withhold for the
   * same reason (backlog 188 — the approval's `user` is an inference until a real GitLab confirms
   * it). Neither `entries` nor any bucket above counts them. The rows of an account declared a
   * **machine** after the fact are not here at all: they are not human time, and the statistics drop
   * them the same way. The two predicates are one module, shared with the statistics read
   * (`apps/server/src/queries/human-time-predicates.ts`).
   */
  withheld: z.strictObject({
    entries: z.int().nonnegative(),
    minutes: z.number().nonnegative(),
  }),
});

/**
 * What the task read says about **the caller**: whether their effective role in the task's project
 * passes the permission each command's route asks — the route's own `can(role, action)`, computed
 * once on the server (`apps/server/src/routes/tasks.ts`), so the page offers a control only to
 * someone the route would admit and the route still refuses everyone else regardless. Role only:
 * the task's **state** is the aggregate's question, and the page answers it from the record.
 *
 * Kept as one shape because the export drops all of it ({@link TASK_CALLER_FACT_KEYS}): a document
 * handed to somebody else must not carry the exporter's permissions.
 */
export const taskCallerFactsShape = {
  /**
   * `budget.write` (WP-131 review round 2). The page offers *Raise this task's cap* only then.
   */
  can_raise_budget: z.boolean(),
  /** `task.export` (WP-122, PROGRESS backlog 381). The page offers *Download JSON* only then. */
  can_export: z.boolean(),
  /** `task.pause` (S-23.23). */
  can_pause: z.boolean(),
  /** `task.resume` (S-23.23). */
  can_resume: z.boolean(),
  /** `task.cancel` (S-23.23): maintainer. */
  can_cancel: z.boolean(),
  /** `task.return_to_stage` (S-23.23): maintainer. */
  can_return: z.boolean(),
  /** `task.rework` (S-23.23): maintainer. */
  can_rework: z.boolean(),
  /**
   * `task.approve_plan` (S-23.23) — the decide route's own gate; the approval's kind is checked
   * again by the aggregate, and every kind needs the same role today.
   */
  can_decide_approval: z.boolean(),
  /**
   * `project.settings.write` (S-25.16): whether the caller may change the project's limits, so a
   * queued task's callout offers *Change the limit* only then. Required, as every caller fact is.
   */
  can_change_limits: z.boolean(),
  /**
   * `run.retry` (S-25.21, BACKLOG 1393): the run page offers *Re-run ▾* and the *Ended* panel's
   * *Re-run as configured* only then. Role only, like every fact here: whether *this* run has
   * ended is the page's question, answered from the run record.
   */
  can_retry_run: z.boolean(),
  /**
   * `task.take_over` (S-25.21, BACKLOG 1393): the run page's `···` *Work on it yourself…* and the
   * *Ended* panel's twin are offered only then.
   */
  can_take_over: z.boolean(),
} as const;

/**
 * **The owner control** the task read offers the caller (S-26.1, the M26 UX spec § 2): *Take it*,
 * *Assign…* and *Unassign*. Not role-only like {@link taskCallerFactsShape} — each is the domain's
 * `ownerCapabilities` over the caller, the task's owner and whether its ticket is held elsewhere,
 * the same matrix `POST /api/tasks/:id/owner` decides with (`packages/domain/src/tasks/owner.ts`).
 * A shape of its own because they are per caller *and* per task, where every other fact is
 * role-only. Required since S-26.8b part 2 (BACKLOG 1445); the export drops them like every other
 * caller fact.
 */
export const taskOwnerCallerFactsShape = {
  can_take: z.boolean(),
  can_assign: z.boolean(),
  can_unassign: z.boolean(),
  /**
   * Whether *Take it* by **this caller** would also assign the ticket in the tracker (S-26.3, the
   * owner write-back): the binding does not set `lifecycle.assign_owner: false`, the task names a provider ticket
   * and is not shadow, and the caller has a `person` identity for the ticket's provider —
   * `ownerWriteBackReachesTracker` over the caller, the predicate the `ticket_owner_assign` duty
   * decides with. Independent of `owner_writes_back`, which is about the current owner: a task held
   * only by an unlinked tracker assignee has no owner, yet a linked caller's *Take it* replaces that
   * assignee in the tracker, which is what a confirmation must say.
   */
  take_writes_back: z.boolean(),
} as const;

/** The keys of {@link taskOwnerCallerFactsShape}, which the export omits too. */
export const TASK_OWNER_CALLER_FACT_KEYS = Object.keys(
  taskOwnerCallerFactsShape,
) as readonly (keyof typeof taskOwnerCallerFactsShape)[];

/** The keys of {@link taskCallerFactsShape}, which the export omits. */
export const TASK_CALLER_FACT_KEYS = Object.keys(
  taskCallerFactsShape,
) as readonly (keyof typeof taskCallerFactsShape)[];
export type TaskCallerFactKey = keyof typeof taskCallerFactsShape;

const taskCallerFactsMask = Object.fromEntries(
  [...TASK_CALLER_FACT_KEYS, ...TASK_OWNER_CALLER_FACT_KEYS].map((key) => [key, true] as const),
) as {
  readonly [K in TaskCallerFactKey | (typeof TASK_OWNER_CALLER_FACT_KEYS)[number]]: true;
};

export const taskDetailResponseSchema = z.strictObject({
  task: taskRecordSchema,
  ...taskCallerFactsShape,
  ...taskOwnerCallerFactsShape,
  /** The take-over in force, or `null` — see {@link takenOverSchema}. */
  taken_over: takenOverSchema.nullable(),
  /** Human minutes derived from events by the WP-29 projector; never summed with the USD. */
  human_time: humanTimeSummarySchema,
  /**
   * The failure a return out of this escalation would carry (WP-152, PROGRESS backlog 491): set
   * when the task is `needs_human` at a **gate** whose attempt recorded one — the box the return
   * dialog offers, ticked by default, with the excerpt's length. `null` for every other task, where
   * `attach_gate_feedback: true` is refused. A count, never the text: the excerpt is provider output
   * (BD-022) and the page has no reason to render it.
   */
  gate_feedback: z
    .strictObject({
      stage: stageIdSchema,
      attempt: z.int().positive(),
      /** The stored excerpt's length in characters (UTF-16 code units, as the prompt cap counts). */
      chars: z.int().positive(),
      /** The length before the gate cut it (WP-81), or `null` when nothing was cut. */
      original_chars: z.int().positive().nullable(),
    })
    .nullable(),
  /**
   * Whether a *Retry stage* of the task's **current** stage would hand a `reason` to an agent
   * (S-28.20, backlog 1619): `true` exactly when that stage is an **agent** stage of the task's
   * compiled pipeline — the command's own rule, so the dialog offers the reason box only where the
   * words reach a run, and a `reason` anywhere else is refused `409 retry_reason_not_deliverable`.
   * `false` for a gate, a human stage, `ready_for_merge`, no stage, or a pipeline this build cannot
   * compile. Optional on the wire as `manual_pause` is (the web app's fixtures predate it);
   * `GET /api/tasks/:id` always sends it, and absent reads as `false`.
   */
  retry_takes_reason: z.boolean().optional(),
  /**
   * Every return the task made, oldest first (S-25.11): {@link taskReturnSchema}. The newest is the
   * one the header and the callout word while its target stage is open; the stage timeline draws
   * each with its cause.
   */
  returns: z.array(taskReturnSchema),
  /** Why the task stopped for a person, when the row says so: {@link taskStopSchema}. */
  stop: taskStopSchema.nullable(),
  /**
   * The escalation's own words while the task is `needs_human` (BACKLOG 850): {@link
   * taskEscalationSchema}. The callout leads with its brief — what stopped the task and the way out,
   * as the platform wrote it when it stopped — and `null` for every other task, or a `needs_human`
   * task whose stream holds no escalation with both strings.
   */
  escalation: taskEscalationSchema.nullable(),
  /**
   * Why the task was cancelled, while it is `cancelled` (S-28.14): {@link taskCancellationSchema};
   * `null` for every other task. Optional on the wire as `queue_wait` is; `GET /api/tasks/:id`
   * always sends it.
   */
  cancellation: taskCancellationSchema.nullable().optional(),
  /**
   * The task's frozen iteration limits over the defaults — the board's {@link taskListItemSchema}
   * `loop_limits`, so the page can say *round 2 of 3*. `null` when the stored limits do not parse.
   */
  loop_limits: z.record(slugSchema, z.int().nonnegative()).nullable(),
  /**
   * The current stage's open CI wait (backlog 1078) — see {@link gateWaitSchema}; `null` when there
   * is none. Required since S-25.12 (backlog 1099), the slice that reads it on the task page.
   */
  gate_wait: gateWaitSchema.nullable(),
  /**
   * The **parked** CI wait's last read (backlog 1078) — {@link gateWaitSchema}'s shape, read off the
   * latest `ci_gate` attempt when the task is `needs_human` at `ci_gate` and that attempt was closed
   * `failed`/`undecided` (the gate's own no-answer escalation: its timeout, its checks or backstop,
   * a provider that did not answer, or a Retry on the unchanged held pipeline), with a recorded
   * read; `null` otherwise. `waiting_since` is that attempt's entry. Required, as `gate_wait` is.
   */
  last_gate_wait: gateWaitSchema.nullable(),
  /**
   * The manual jobs the latest **passed** `ci_gate` attempt left unstarted (S-27.2, TD-036
   * decision 5) — {@link ciManualNotRunSchema}; `null` when that attempt recorded none, or no
   * attempt has passed. Optional on the wire because the SPA's fixtures predate it, as the board
   * item's `gate_wait` is; the task read always sends it.
   */
  ci_manual_not_run: ciManualNotRunSchema.nullable().optional(),
  /**
   * The manual jobs the platform started, or tried to start, on the latest `ci_gate` attempt
   * (S-28.7) — {@link ciManualStartedSchema}, whatever that attempt's state; `null` when it
   * recorded none or the task never reached the gate. Optional on the wire as `ci_manual_not_run`
   * is; `GET /api/tasks/:id` always sends it.
   */
  ci_manual_started: ciManualStartedSchema.nullable().optional(),
  /**
   * What is **out of sync** with the provider (S-28.10, TD-029's amendment C) — a lifecycle move the
   * tracker refused, a merge request still a draft after it was marked ready — one entry per
   * subject, {@link providerSyncSchema}; `[]` when nothing is. Optional on the wire as
   * `ci_manual_not_run` is; `GET /api/tasks/:id` always sends it.
   */
  provider_sync: z.array(providerSyncSchema).optional(),
  /**
   * Who merges this task at Ready and what the platform waits for (S-28.15, TD-038 decision 7):
   * {@link taskMergeSchema}; `null` when nothing was decided yet and the platform never tried.
   * Optional on the wire as `provider_sync` is; `GET /api/tasks/:id` always sends it.
   */
  merge: taskMergeSchema.nullable().optional(),
  /**
   * Why a `queued` task waits, and what frees it (S-25.16): {@link queueWaitSchema}; `null` for
   * every other state, and for a reader that does not ask (an agent's `get_task_context`). Optional
   * on the wire as `ci_manual_not_run` is; `GET /api/tasks/:id` always sends it.
   */
  queue_wait: queueWaitSchema.nullable().optional(),
  /**
   * Who paused the task by hand, when and why (S-25.20): {@link taskManualPauseSchema}; `null` for
   * every task that is not `paused` for the `manual` reason, and for one whose pause no row records.
   * Optional on the wire as `queue_wait` is; `GET /api/tasks/:id` always sends it.
   */
  manual_pause: taskManualPauseSchema.nullable().optional(),
  /**
   * The people's words at the current human stage the platform did **not** treat as a change
   * request (S-28.2, M28 ruling R1): {@link taskConversationSeenSchema}, newest first, at most
   * {@link MAX_TASK_CONVERSATION_SEEN}, recorded since the task's latest entry into that stage; `[]`
   * at every other stage. Optional on the wire as `manual_pause` is; `GET /api/tasks/:id` always
   * sends it.
   */
  conversation_seen: z.array(taskConversationSeenSchema).max(MAX_TASK_CONVERSATION_SEEN).optional(),
  stages: z.array(
    z.strictObject({
      stage: stageIdSchema,
      attempt: z.int().positive(),
      /** `task_stages.state`, parsed rather than mapped (WP-55): see {@link taskStageStateSchema}. */
      state: taskStageStateSchema,
      entered_at: isoDateTimeSchema,
      exited_at: isoDateTimeSchema.nullable(),
      /** `task_stages.outcome` in its one vocabulary (WP-73): see {@link taskStageOutcomeSchema}. */
      outcome: taskStageOutcomeSchema.nullable(),
    }),
  ),
  artifacts: z.array(artifactRefSchema),
  questions: z.array(questionRecordSchema),
  /** Each with its subject and reasons (TD-035); `null` on either is "not recorded". */
  approvals: z.array(approvalViewSchema),
  runs: z.array(runRecordSchema),
});

/**
 * What a task command answers with (WP-15i).
 *
 * technical/08 fixes every command's *request* and leaves its response open, so this is a choice
 * rather than a transcription — and it is the smallest thing a caller cannot get otherwise: where
 * the task is **now**, read back from the row the command wrote, plus whether this particular
 * request is what moved it.
 *
 * `performed: false` is an `Idempotency-Key` replay: a request whose key has already performed this
 * command is answered with the task's current position and **nothing is performed twice**. It is
 * not a stored response — the position is re-read, so a replay and a first call answer the same
 * shape from the same source.
 */
export const taskCommandResponseSchema = z.strictObject({
  task_id: idSchema,
  state: taskStateSchema,
  current_stage: stageIdSchema.nullable(),
  performed: z.boolean(),
});

/**
 * `POST /api/tasks/:id/retry-stage` — where the task stands, and what the retry did (PROGRESS
 * backlog 494).
 *
 * `attempt` is the attempt the stage was entered at, `null` at `ready_for_merge`, which the request
 * does not enter (the head check does, WP-79). `stopped_run` is the stage's run that was still in
 * flight: its `command_id` names the stop recorded for the process holding it — the run reads
 * `running` until that process ends it `cancelled`, and the new attempt starts after — and is
 * `null` when no process held the run and its record was ended here. `null` when no run of the
 * stage was live. A replay answers what the first attempt recorded.
 */
export const retryStageResponseSchema = taskCommandResponseSchema.extend({
  attempt: z.number().int().positive().nullable(),
  stopped_run: z
    .strictObject({
      run_id: idSchema,
      command_id: idSchema.nullable(),
    })
    .nullable(),
});

/** What a run command answers with: the run, and where its task now stands (WP-15i). */
export const runCommandResponseSchema = z.strictObject({
  run_id: idSchema,
  task_id: idSchema,
  status: runStatusSchema,
  task_state: taskStateSchema,
  performed: z.boolean(),
});

/**
 * `POST /api/runs/:id/steer` — **accepted**, not delivered (WP-85, TD-028 decision 9).
 *
 * The process that answers a steer is, on the shipped topology, never the process holding the run,
 * so the answer is `202` and says only that the command was recorded: `command_id` names the
 * `run_commands` row, and the run screen reads whether it was then **applied** or **refused**
 * (`GET /api/runs/:id/commands`). Never a claim that the model heard it.
 */
export const steerRunResponseSchema = runCommandResponseSchema.extend({
  command_id: idSchema,
});

/**
 * `POST /api/runs/:id/cancel` — which of TD-028 decision 11's two branches it took (WP-101).
 *
 * `command_id` names the `run_commands` row the process holding the session applies as its stop,
 * and the answer is then `202`: the run's `status` is still live and becomes `cancelled` when that
 * process ends it, with the cost the session measured. `null` when no process held the run's lease,
 * and the answer is `200`: the record was ended in place and `status` already reads `cancelled`.
 */
export const cancelRunResponseSchema = runCommandResponseSchema.extend({
  command_id: idSchema.nullable(),
});

/** The three commands that reach a live run through the database (WP-85; `cancel` since WP-101). */
export const runCommandKindSchema = z.enum(['steer', 'take_over', 'cancel']);

/**
 * Why a recorded run command was not applied (WP-85). `run_ended`: the run ended while the command
 * was pending — closed by the run's own ending, so it is never applied late. `register_miss`: the
 * process holding the run's lease found no live session for it. `delivery_failed`: the holder took
 * the command and the live session refused it (the session was closing) — it is not retried.
 * `undecodable`: the stored command is in a shape this build cannot deliver.
 */
export const runCommandRefusalSchema = z.enum([
  'run_ended',
  'register_miss',
  'delivery_failed',
  'undecodable',
]);

/**
 * One `run_commands` row as the run screen reads it (WP-85).
 *
 * `state` is derived from the two stamps and is there so a client does not re-derive it. `message`
 * is the steer's text **as the platform stored it** — redacted once by the command (TD-012) — and
 * `null` for a take-over's or a cancel's stop; it is untrusted text (BD-022) and is rendered as such.
 */
export const runCommandRecordSchema = z.strictObject({
  id: idSchema,
  run_id: idSchema,
  kind: runCommandKindSchema,
  state: z.enum(['pending', 'applied', 'refused']),
  message: z.string().nullable(),
  author_user_id: idSchema.nullable(),
  created_at: isoDateTimeSchema,
  applied_at: isoDateTimeSchema.nullable(),
  refused_at: isoDateTimeSchema.nullable(),
  refused_reason: runCommandRefusalSchema.nullable(),
});

/** `GET /api/runs/:id/commands` — the run's commands, newest first, bounded (WP-85). */
export const runCommandsResponseSchema = z.strictObject({
  items: z.array(runCommandRecordSchema),
});

/** The most run commands one read returns. */
export const MAX_RUN_COMMANDS = 100;

/** `POST /api/tasks/:id/feedback` — the feedback the command recorded (WP-15i). */
export const submitFeedbackResponseSchema = z.strictObject({
  feedback_id: idSchema,
  task_id: idSchema,
  performed: z.boolean(),
});

/**
 * How much free text one command body may carry (WP-15i).
 *
 * Every `reason`, `instructions`, `answer` and feedback `text` below was an **unbounded** string
 * until the routes that read them existed, and each of them is persisted: a reason reaches
 * `task_stages.return_reason` and the `task.stage.returned` event, an answer reaches
 * `questions.answer` and from there the next prompt, and a `human_actions` row carries whichever
 * one the command was given. An unbounded string on a boundary is an unbounded row.
 *
 * 8 000 characters, the same number the prompt assembler caps return feedback at
 * (`MAX_FEEDBACK_CHARS`), because that is where most of this text ends up. It is a **refusal**
 * rather than a truncation: the client can show the writer their own text and let them shorten it,
 * where a server that silently halves a sentence changes what it means. `steerRunRequestSchema`'s
 * 10 000 is the precedent for bounding a command's text at all; it keeps its own number because a
 * steer message is a turn in a conversation rather than a stored note.
 */
export const MAX_COMMAND_TEXT_CHARS = 8_000;

const commandTextSchema = z.string().max(MAX_COMMAND_TEXT_CHARS);
const requiredCommandTextSchema = nonEmptyStringSchema.max(MAX_COMMAND_TEXT_CHARS);

export const pauseTaskRequestSchema = z.strictObject({ reason: commandTextSchema.optional() });
export const resumeTaskRequestSchema = z.strictObject({ reason: commandTextSchema.optional() });
export const cancelTaskRequestSchema = z.strictObject({ reason: commandTextSchema.optional() });
/**
 * `POST /api/tasks/:id/ticket-sync/retry` (S-28.10): the record names the move; `reason` is the
 * person's own words for the audit row, as on a resume.
 */
export const retryTicketSyncRequestSchema = z.strictObject({
  reason: commandTextSchema.optional(),
});
/**
 * `POST /api/tasks/:id/owner` — set the task's owner, or clear it (S-26.1, TD-031's 2026-11-06
 * amendment item 3). `user_id` is the new owner, `null` is nobody. Who may set whom is the domain's
 * `ownerChangePermitted` (`packages/domain/src/tasks/owner.ts`): a member takes an unassigned task
 * or gives back their own, a maintainer sets anyone of the project or nobody.
 */
export const setTaskOwnerRequestSchema = z.strictObject({
  user_id: idSchema.nullable(),
});

/**
 * `GET /api/projects/:id/owner-candidates` — the people the *Assign…* picker offers (S-26.1's
 * follow-up, the M26 UX spec § 2): exactly the users `POST /api/tasks/:id/owner` accepts as a new
 * owner of a task of that project — `member` or above in it (the higher of the organisation role
 * and a membership) and not disabled, asked through the command's own predicate
 * (`userMayOwnInProjectSql`). Sorted by `name`, then `user_id`. Each item is the task DTO's own
 * `owner` shape, so a picked candidate is what the task then publishes. `name` is a person's own
 * text, rendered as text.
 */
export const ownerCandidatesResponseSchema = z.strictObject({
  items: z.array(
    taskOwnerViewSchema.extend({
      /**
       * Whether assigning **this** person would also assign the ticket in the tracker (S-26.3, the
       * owner write-back): the binding does not set `lifecycle.assign_owner: false` and the person has a `person`
       * identity for the provider — `ownerWriteBackReachesTracker`, the `ticket_owner_assign`
       * duty's own predicate. Asked of the task named by `?task_id=` (a shadow or platform-issued
       * task reads `false`), else of the project's task-management binding's provider. Optional on
       * the wire like the other M26 fields; this build always sends it.
       */
      writes_back: z.boolean().optional(),
    }),
  ),
});

/** `GET /api/projects/:id/owner-candidates`' query: the task the picker was opened from (S-26.3). */
export const ownerCandidatesQuerySchema = z.strictObject({
  task_id: idSchema.optional(),
});
export type OwnerCandidatesResponse = z.infer<typeof ownerCandidatesResponseSchema>;

/** The largest figure `numeric(12,6)` holds — the ceiling of a task's own cap (WP-131). */
export const MAX_TASK_CAP_USD = 999_999.999999;

/**
 * `POST /api/tasks/:id/budget` — raise this task's own cap (WP-131 review round 1). Above zero, and
 * above the cap in force (the command's 409 otherwise); there is no field that lowers it.
 */
export const raiseTaskBudgetRequestSchema = z.strictObject({
  /**
   * `tasks.budget_cap_usd` is `numeric(12,6)`: at most 999 999.999999 and six decimals (WP-131
   * review round 2). Past the range is a 400 rather than a database overflow; a seventh decimal is
   * refused rather than rounded into the same cap and audited as a raise that did not happen.
   */
  cap_usd: z
    .number()
    .positive()
    .max(MAX_TASK_CAP_USD)
    .refine((value) => Number(value.toFixed(6)) === value, {
      message: 'at most six decimal places (the column is numeric(12,6))',
    }),
});
export const retryStageRequestSchema = z.strictObject({
  stage: stageIdSchema,
  reason: commandTextSchema.optional(),
});
/**
 * Whether a person's return out of an escalation **at a gate** carries the gate's last failure to
 * the stage beside their own note (WP-152, PROGRESS backlog 491) — on a CI gate, the failing jobs'
 * log excerpts the gate stored. Absent is the default: attached when the task is parked at a gate
 * whose attempt recorded a failure, nothing otherwise. `true` where there is nothing to attach is
 * refused `409 no_gate_feedback` and records nothing; `false` sends the note alone. The note's own
 * bound is unchanged ({@link requiredCommandTextSchema}); the excerpt is the platform's stored text,
 * never the caller's.
 */
const attachGateFeedbackSchema = z.boolean().optional();

export const returnToStageRequestSchema = z.strictObject({
  stage: stageIdSchema,
  reason: requiredCommandTextSchema,
  attach_gate_feedback: attachGateFeedbackSchema,
});
export const takeOverRequestSchema = z.strictObject({
  reason: commandTextSchema.optional(),
  /**
   * Whether the launcher writes a tarball of the workspace beside the pushed branch (WP-27).
   *
   * product/19 §19 calls it *"transcript JSONL + **optional** tarball"*, and the option is the
   * caller's because the cost is theirs: the archive is the whole checkout minus `.git` and
   * `node_modules`, written to the launcher's `exports` volume and kept for the same fourteen days
   * as the workspace. Default `false` — the branch is where the work is, and an operator who wants
   * the untracked files asks for them.
   */
  tarball: z.boolean().optional(),
});
export const handBackRequestSchema = z.strictObject({
  stage: stageIdSchema,
  summary: requiredCommandTextSchema,
});
export const reworkRequestSchema = z.strictObject({
  stage: stageIdSchema,
  instructions: requiredCommandTextSchema,
  /** {@link attachGateFeedbackSchema} — the same box, the same default (WP-152). */
  attach_gate_feedback: attachGateFeedbackSchema,
});

export const answerQuestionRequestSchema = z.strictObject({
  answer: requiredCommandTextSchema,
  option: nonEmptyStringSchema.optional(),
});

/**
 * `POST /api/tasks/:task_id/approvals/:approval_id/decide`.
 *
 * `subject_artifact_id` is the plan the person was **shown** (TD-035 decision 6): optional in the
 * schema, because a reject and a budget approval need none, and **required by the command to
 * approve a plan** — an approve whose echo is absent or names another artifact is refused
 * `409 approval_subject_mismatch`, one whose subject is no longer the task's latest plan
 * `409 approval_subject_superseded`, and one whose subject was never recorded
 * `409 approval_subject_unrecorded`. A click can only approve what was on screen.
 */
export const decideApprovalRequestSchema = z.strictObject({
  decision: z.enum(['approve', 'reject']),
  reason: commandTextSchema.optional(),
  subject_artifact_id: idSchema.optional(),
});

export const submitFeedbackRequestSchema = z.strictObject({
  scope: z.enum(['task', 'stage', 'artifact', 'project']),
  text: requiredCommandTextSchema,
  rating: z.int().min(1).max(5).optional(),
  stage: stageIdSchema.optional(),
  artifact_id: idSchema.optional(),
});

/**
 * `POST /api/tasks/:id/take-over` — what a human needs to carry on by hand (WP-27).
 *
 * The command's whole value is in this shape, which is why no button existed for it before: product/10
 * defines take-over as *"pause pipeline, get branch + resume command, export workspace"*, and an
 * operator who is told only that the pipeline stopped has been given the cost and not the thing it
 * bought. Every field is platform-written text or a provider value the platform already stores.
 *
 * `resume_commands` is a **list of shell lines** rather than one string: product/19 §19 names two
 * (`git fetch && git checkout agentic/PROJ-123`, plus `claude --resume` guidance), and a client that
 * has to split a blob on newlines to render them is a client that has to know the format.
 */
/**
 * `POST /api/tasks/:task_id/ask` — ask-the-task (technical/08:17, product/10:57, WP-31).
 *
 * The question is bounded at `MAX_ASK_QUESTION_CHARS` (4 000) rather than at
 * {@link MAX_COMMAND_TEXT_CHARS}, and the smaller number is derived at the constant in
 * `packages/domain/src/ask`: a question is one or two sentences, it is stored, and it reaches a
 * prompt beside a context pack whose own budget it must not crowd out. A **refusal** rather than a
 * truncation, like every other command's text: half a question is a different question.
 */
export const askTaskRequestSchema = z.strictObject({
  question: nonEmptyStringSchema.max(4_000),
});

export const askTaskResponseSchema = z.strictObject({
  ask_id: idSchema,
  task_id: idSchema,
  /** `false` for a replayed `Idempotency-Key` and for a ticket comment already turned into an ask. */
  performed: z.boolean(),
  /** `pending` — the run is enqueued. Nothing here waits for it; the thread reports the answer. */
  status: z.enum(['pending', 'answered', 'refused', 'failed']),
});

/** One entry of the ask thread (`GET /api/tasks/:task_id/asks`). Every string is untrusted. */
export const taskAskSchema = z.strictObject({
  id: idSchema,
  task_id: idSchema,
  source: z.enum(['ui', 'ticket']),
  asked_by_user_id: idSchema,
  question: z.string(),
  run_id: idSchema.nullable(),
  /**
   * Why the run behind this ask ended (S-25.17) — `runs.terminal_reason`, read beside the thread and
   * never stored on the ask: `null` while the run has not ended, for an ask no run was started for,
   * and for a run whose ending recorded none. The thread words a failed or cancelled ask from it, so
   * a person sees *why* rather than only that it failed (AUT-6655).
   */
  run_terminal_reason: runTerminalReasonSchema.nullable(),
  status: z.enum(['pending', 'answered', 'refused', 'failed']),
  answer: z.string().nullable(),
  citations: z.array(askAnswerCitationSchema),
  /**
   * How many citations the model wrote that named another task's or another project's row, and
   * were dropped (product/11:30).
   *
   * Published rather than hidden: a reader who can see that three claims lost their evidence knows
   * to trust the answer less, and an operator who sees it happen often knows the prompt is wrong.
   */
  dropped_citations: z.int().nonnegative(),
  /** The `AskAnswer` artifact this answer was stored as; `null` until the run finishes. */
  answer_artifact_id: idSchema.nullable(),
  refusal_reason: z.string().nullable(),
  mirrored_at: isoDateTimeSchema.nullable(),
  created_at: isoDateTimeSchema,
  answered_at: isoDateTimeSchema.nullable(),
});

export const taskAskListSchema = z.strictObject({ items: z.array(taskAskSchema) });

/**
 * One proposed child ticket in the epic-split queue — `GET /api/tasks/:task_id/breakdown` (WP-40).
 *
 * The queue's shape is `kb_proposals`' rather than `approvals`' and the reason is Q85's: a
 * breakdown is **N independent decisions** and an approval is one, so a PM who wants five of seven
 * children has to have a row per child to say so. `status` is therefore per row, `decided_by_user_id`
 * and `decided_at` are per row, and a **rejection leaves the row** with its reason — the Librarian
 * learns from rejections (product/10:52) and so does whoever reads this queue.
 *
 * **Every string on this row is untrusted** (BD-022) and none of them is the platform's:
 * `title`, `description`, `rationale` and every acceptance criterion are model output over an
 * untrusted epic, and `reason` is a human's free text. Render them as text, never as markup. They
 * are stored **redacted** — TD-012 step 2 at the write, in `pipeline/epic-split.ts` for the
 * model's fields and in `decideBreakdown` for `reason` — so what this endpoint publishes is the
 * redacted copy and a placeholder is what a reader sees where a credential was.
 *
 * `ticket_key` and `ticket_url` are what the `createTicket` call produced, and they stay `null`
 * for an accepted child whose call has not happened yet — which is the honest difference between
 * *"accepted"* and *"created"*.
 */
export const ticketBreakdownItemSchema = z.strictObject({
  id: idSchema,
  task_id: idSchema,
  /** Declaration order of the artifact's `children`, which is the order a PM reads them in. */
  position: z.int().nonnegative(),
  title: z.string(),
  description: z.string(),
  acceptance_criteria: z.array(acceptanceCriterionSchema),
  size: sizeSchema,
  rationale: z.string(),
  status: z.enum(['queued', 'accepted', 'rejected']),
  decided_by_user_id: idSchema.nullable(),
  decided_at: isoDateTimeSchema.nullable(),
  /**
   * **A human's own words about the decision, not the platform's** — untrusted text (BD-022).
   *
   * It is typed into the accept/reject command by whoever decided, bounded there by
   * {@link decideBreakdownRequestSchema}'s `MAX_COMMAND_TEXT_CHARS` and stored redacted (TD-012)
   * by `decideBreakdown`, which is why this field carries no cap and no redaction of its own: a
   * value bounded twice has two untestable guards (standing rule 41). Rendered as text like every
   * other string here.
   */
  reason: z.string().nullable(),
  ticket_key: z.string().nullable(),
  ticket_url: urlSchema.nullable(),
  created_at: isoDateTimeSchema,
});

export const taskBreakdownSchema = z.strictObject({
  items: z.array(ticketBreakdownItemSchema),
  /**
   * Whether **this caller** may accept or reject children — `task.approve_plan` at their effective
   * role in the task's project, decided by the server's own `can()` (WP-44, criterion 3).
   *
   * The screen reads it to leave the control **out** for a member and a viewer rather than drawing a
   * button that answers 403; the SPA's session carries only the organisation role, and a project
   * membership can raise it, so the answer has to come from where the guard is. It is advice about
   * the control, never the permission: the decide route checks the same thing again.
   */
  can_decide: z.boolean(),
});

/**
 * `POST /api/tasks/:task_id/breakdown/decide` — the acceptance product/04:117 asks for.
 *
 * **One request, N rows, one decision.** `item_ids` names the children this decision is about, so
 * accepting five of seven is one call and the other two stay `queued`; an empty list is refused by
 * `min(1)` because a decision about nothing is a request that meant to say something else.
 *
 * `reason` is the human's own words and is bounded like every other command's free text. It is
 * recorded on the rows the decision moved — on an acceptance too, because *"why we are building
 * this"* is worth as much as *"why we are not"*  — and it is **redacted where it is stored**
 * (`decideBreakdown`, TD-012), because a stored copy of untrusted human text is TD-012's business
 * wherever it came from (the answer `returnTaskToStage`'s `reason` already gets).
 */
export const decideBreakdownRequestSchema = z.strictObject({
  decision: z.enum(['accept', 'reject']),
  item_ids: z.array(idSchema).min(1).max(MAX_BREAKDOWN_CHILDREN),
  reason: z.string().max(MAX_COMMAND_TEXT_CHARS).optional(),
});

export const decideBreakdownResponseSchema = z.strictObject({
  task_id: idSchema,
  /** `false` for a replayed `Idempotency-Key`: the decision was made and nothing happened twice. */
  performed: z.boolean(),
  accepted: z.int().nonnegative(),
  rejected: z.int().nonnegative(),
  /** Children still waiting for a human after this decision. */
  remaining: z.int().nonnegative(),
});

/**
 * One `human_actions` row of a task — `GET /api/tasks/:task_id/audit` (WP-31 criterion 10,
 * PROGRESS backlog 52).
 *
 * WP-30 shipped the *project* half on the predicate `params->>'project_id'`, which a task command's
 * row never matches because `human_actions` has no `project_id` column. This is the other half, and
 * it is served from the same projection the ask's prompt is built from.
 *
 * `params` is **client-supplied JSON** — it carries the caller's own `Idempotency-Key` and whatever
 * the command chose to record — so it is untrusted at every reader (BD-022) and the SPA renders it
 * through the untrusted path like everything else.
 */
export const taskAuditEntrySchema = z.strictObject({
  id: idSchema,
  action: nonEmptyStringSchema,
  user_id: idSchema.nullable(),
  params: jsonObjectSchema,
  created_at: isoDateTimeSchema,
});

export const taskAuditPageSchema = z.strictObject({ items: z.array(taskAuditEntrySchema) });

/**
 * `POST /api/org/identities` — mapping a provider account to a platform user (WP-31, PROGRESS
 * backlog **79**).
 *
 * `user_identities` has had a reader since WP-15c and **no writer**, so on every instance the map
 * is empty, every ticket and chat author is unmapped, and every answer, approval or ask that
 * arrives from a provider is dropped as `unmapped_identity`. This is the writer, and it is an
 * **operator** saying so rather than either of the two automatic routes: an OAuth sign-in with the
 * provider (TD-022 ships email and password only) or an email match the platform performed itself,
 * which would let a *guessed* identity answer questions and approve plans (BD-022, Q10).
 *
 * `admin`, because the mapping decides who may act as whom.
 */
const identityAccountShape = {
  /** The provider id as the registry knows it (`jira-cloud`, `gitlab`, `slack`). */
  provider: nonEmptyStringSchema.max(64),
  /** The account's id **in the provider**, which is what a normaliser resolves against. */
  external_id: nonEmptyStringSchema.max(256),
  /** What the provider calls them, for an operator reading the list. Never used to resolve. */
  display_name: z.string().max(256).optional(),
} as const;

/**
 * The two statements an operator can make about a provider account (WP-61, PROGRESS backlog 88):
 * it is a **person's** — `user_id` names them — or it is a **machine** — a CI bot, a dependency
 * updater — which maps to nobody on purpose, so none of its merge-request activity is counted as a
 * human reviewing and nothing it writes is acted on.
 *
 * `kind` may be omitted for a person, so every request WP-31's command accepted is still accepted
 * and means what it meant. A machine carries **no** `user_id`: the union is two strict objects, so
 * `{kind: 'machine', user_id: …}` is refused rather than half-honoured. It is declared, never
 * inferred — the platform reads no `[bot]` suffix and no provider bot flag (BD-022, Q10).
 */
export const createIdentityMappingRequestSchema = z.union([
  z.strictObject({
    ...identityAccountShape,
    kind: z.literal('person').optional(),
    user_id: idSchema,
  }),
  z.strictObject({
    ...identityAccountShape,
    kind: z.literal('machine'),
  }),
]);

export const identityKindSchema = z.enum(['person', 'machine']);

export const identityMappingSchema = z.strictObject({
  provider: nonEmptyStringSchema,
  external_id: nonEmptyStringSchema,
  /** `person` — `user_id` is set; `machine` — an operator declared the account a bot (WP-61). */
  kind: identityKindSchema,
  /** The platform user, or `null` exactly when `kind` is `machine`. */
  user_id: idSchema.nullable(),
  display_name: z.string().nullable(),
  created_at: isoDateTimeSchema,
});

export const identityMappingListSchema = z.strictObject({
  items: z.array(identityMappingSchema),
});

/**
 * A provider account the platform refused a delivery for because nobody mapped it — a candidate
 * for `POST /api/org/identities` (WP-44, PROGRESS backlog 198).
 *
 * Read off `inbox.unmapped_identities` (migration 0047), excluding every account already mapped or
 * declared a machine. **A proposal, never a write**: the identities screen offers it to fill the
 * form, and an admin still decides who the account is. `external_id` is the provider's own account
 * id — untrusted text (BD-022), rendered, never parsed.
 */
export const identityCandidateSchema = z.strictObject({
  provider: nonEmptyStringSchema,
  external_id: nonEmptyStringSchema,
  /** How many refused deliveries named this account — `0` for an assignee seen only on tasks. */
  deliveries: z.int().nonnegative(),
  /**
   * How many live tasks the tracker assigns to this unlinked account (S-26.6, read off S-26.1's
   * `tasks.ticket_assignee`, never the platform's own account). Present only when it is at least 1.
   */
  assigned_tasks: z.int().positive().optional(),
  /**
   * The assignee's display name as the tracker last answered it, redacted and bounded at the write
   * (untrusted, BD-022). Present only for an account seen as an assignee.
   */
  display_name: z.string().nullable().optional(),
  last_seen_at: isoDateTimeSchema,
});

export const identityCandidateListSchema = z.strictObject({
  items: z.array(identityCandidateSchema),
});

// ── A person links their own account, proven by the provider (S-26.6) ───────

/**
 * The self-service link code — `agentic-link-` and ten Crockford base32 characters, 50 bits (TD-031's
 * 2026-11-06 amendment item 9). Answered **once**, by `POST /api/me/identity-links`; the platform
 * stores only its SHA-256, so no read answers it again.
 */
export const LINK_CODE_SHAPE = /^agentic-link-[0-9A-HJKMNP-TV-Z]{10}$/;

export const identityLinkCodeIssuedSchema = z.strictObject({
  id: idSchema,
  code: z.string().regex(LINK_CODE_SHAPE),
  expires_at: isoDateTimeSchema,
});

/** Why a code stopped before its expiry. */
export const identityLinkVoidReasonSchema = z.enum([
  'replaced',
  'second_author',
  'identity_linked_elsewhere',
]);

/**
 * One provider account a comment carrying the person's code proved — **a proposal, never a link**:
 * only `POST …/matches/:match_id/confirm` links it. `display_name` is the provider's untrusted text
 * (BD-022), shown beside `provider` and `external_id`, never resolved by.
 */
export const identityLinkMatchSchema = z.strictObject({
  id: idSchema,
  provider: nonEmptyStringSchema,
  external_id: nonEmptyStringSchema,
  display_name: z.string().nullable(),
  integration_id: idSchema,
  /** The integration's name (`integrations.name`), or `null` when it is gone. */
  integration_name: z.string().nullable(),
  matched_at: isoDateTimeSchema,
  confirmed_at: isoDateTimeSchema.nullable(),
});

/**
 * `GET /api/me/identity-links`: the person's newest code — never the code itself — and what it
 * matched. `status` is `live` until it is confirmed (`consumed`), voided or past `expires_at`.
 */
export const identityLinkStateSchema = z.strictObject({
  code: z
    .strictObject({
      id: idSchema,
      created_at: isoDateTimeSchema,
      expires_at: isoDateTimeSchema,
      status: z.enum(['live', 'expired', 'voided', 'consumed']),
      /** Set for `voided`: `second_author` is *someone else used this code* — issue a new one. */
      void_reason: identityLinkVoidReasonSchema.nullable(),
    })
    .nullable(),
  matches: z.array(identityLinkMatchSchema),
});

/**
 * `POST /api/me/identity-links/read` — *I wrote it on …*: the ticket key, or the merge request's
 * iid, of a task in a project where the caller is `member` or above.
 */
export const identityLinkThreadRequestSchema = z.union([
  z.strictObject({ project_id: idSchema, ticket_key: nonEmptyStringSchema.max(255) }),
  z.strictObject({ project_id: idSchema, merge_request_iid: z.int().positive() }),
]);

export const identityLinkThreadResponseSchema = z.strictObject({
  /** How many comments the read answered. */
  comments: z.int().nonnegative(),
  /** How many of them carried a link code. */
  carried_code: z.int().nonnegative(),
  /** How many new matches were recorded — `0` also when a match was already there. */
  matched: z.int().nonnegative(),
  state: identityLinkStateSchema,
});

/** `POST /api/me/identity-links/matches/:match_id/confirm` — the link it wrote. */
export const identityLinkConfirmedSchema = z.strictObject({
  provider: nonEmptyStringSchema,
  external_id: nonEmptyStringSchema,
  display_name: z.string().nullable(),
  user_id: idSchema,
  /** `false` for a retry of a confirmation already performed. */
  performed: z.boolean(),
  /**
   * The live tasks whose stored tracker assignee is this account and that nobody owned, which the
   * link made the person's (`task.owner.changed`, `via: link`, S-26.1's `adoptOwnersOnLink`).
   * Empty on a retry. When adoption fails partway it names the tasks adopted before the failure
   * (logged; the link stands).
   */
  adopted_task_ids: z.array(idSchema),
});

/** One of the caller's own linked accounts (`GET /api/me/identities`). */
export const myIdentitySchema = z.strictObject({
  provider: nonEmptyStringSchema,
  external_id: nonEmptyStringSchema,
  display_name: z.string().nullable(),
  created_at: isoDateTimeSchema,
});

export const myIdentityListSchema = z.strictObject({
  items: z.array(myIdentitySchema),
});

/** The answer of both unlinks — the person's own and an admin's. */
export const identityUnlinkedSchema = z.strictObject({
  provider: nonEmptyStringSchema,
  external_id: nonEmptyStringSchema,
});

export const identityAccountParamsSchema = z.strictObject({
  provider: nonEmptyStringSchema.max(64),
  external_id: nonEmptyStringSchema.max(255),
});

/**
 * One inbound delivery that produced no event, or was partly refused — `GET
 * /api/integrations/:integration_id/refused-deliveries` (WP-44, PROGRESS backlog 198).
 *
 * `error` is `inbox.error`: the adapter's and the aggregate's reasons, one per line, **redacted at
 * the write** and bounded there (`MAX_INBOX_ERROR_CHARS`). It is provider-derived text (BD-022).
 * `unmapped` is the accounts the delivery was refused for as `unmapped_identity` — `null` for a row
 * written before migration 0047, which recorded no list ("not recorded" is not "none").
 *
 * **Only refusals are served** (WP-73b, PROGRESS backlog 206): a row whose `reasons` include one
 * an operator must act on — `REFUSED_DELIVERY_REASONS` in `@platform/application`'s inbox port is
 * the one list — and never an ordinary ignore. `reasons` are the platform's own codes, `null` for
 * a row written before migration 0055, which recorded none and is served because it cannot be told
 * apart.
 */
export const refusedDeliverySchema = z.strictObject({
  delivery_id: z.string(),
  received_at: isoDateTimeSchema,
  error: z.string(),
  reasons: z.array(nonEmptyStringSchema).nullable(),
  unmapped: z
    .array(z.strictObject({ provider: nonEmptyStringSchema, external_id: nonEmptyStringSchema }))
    .nullable(),
});

export const refusedDeliveriesResponseSchema = z.strictObject({
  /** Newest first, at most {@link MAX_REFUSED_DELIVERIES}. */
  items: z.array(refusedDeliverySchema),
});

/** The most refused deliveries one read returns: a debugging surface, not an archive. */
export const MAX_REFUSED_DELIVERIES = 50;

// ── Dead letters (WP-95, PROGRESS backlog 126) ──────────────────────────────

/** The most dead letters one page of `GET /api/org/dead-letters` returns. */
export const MAX_DEAD_LETTERS_PAGE = 100;

/**
 * Longest `error` a dead letter is published with, **after** redaction. A handler's message can
 * quote a provider or a URL, so it is redacted by the platform's patterns and then bounded — in that
 * order, for the reason `routes/settings.ts`'s `auditedText` states.
 */
export const MAX_DEAD_LETTER_ERROR_CHARS = 2_000;

/**
 * One event whose dispatch spent `APP_DISPATCH_MAX_ATTEMPTS` (WP-49) — a row of `event_dispatch`
 * carrying `dead_lettered_at`, joined to its event in the log.
 *
 * `event_type` and `stream_type` are **strings, not the catalogue's enums**: a schema change under a
 * queued event is one of the ways an event is dead-lettered at all, and a read that refused a type
 * this build no longer knows would hide exactly the row an operator is looking for. `handler` is
 * the handler whose failure spent the bound (`dead_letter_handler`). `error` is the last failure's
 * text, redacted and bounded (`error_truncated` says whether the bound cut it); it is the platform's
 * own handler's words, but they may quote provider text, so it is rendered as text (BD-022).
 *
 * `task` is the task the dead-letter sink escalated — the event's own stream when that is a task,
 * else its `correlation_id` — **when that task exists**; `null` for an event that names none, which
 * is the population with no brief anywhere and the reason this read exists.
 */
export const deadLetterSchema = z.strictObject({
  position: z.int().positive(),
  event_type: nonEmptyStringSchema,
  stream_type: nonEmptyStringSchema,
  stream_id: idSchema,
  occurred_at: isoDateTimeSchema,
  dead_lettered_at: isoDateTimeSchema,
  handler: nonEmptyStringSchema.nullable(),
  attempts: z.int().nonnegative(),
  error: z.string().max(MAX_DEAD_LETTER_ERROR_CHARS).nullable(),
  error_truncated: z.boolean(),
  task: z
    .strictObject({
      id: idSchema,
      ticket_key: nonEmptyStringSchema,
      project_key: nonEmptyStringSchema,
    })
    .nullable(),
});

/**
 * `GET /api/org/dead-letters` — newest position first, paged by an **opaque** cursor.
 *
 * `total` is every dead letter there is (`countDeadLettered`, the gauge's own statement), so a page
 * of fifty is never read as "fifty poisoned events" (standing rule 16).
 */
export const deadLettersResponseSchema = z.strictObject({
  items: z.array(deadLetterSchema),
  total: z.int().nonnegative(),
  next_cursor: nonEmptyStringSchema.nullable(),
});

export const deadLetterParamsSchema = z.strictObject({
  position: z.coerce.number().int().positive(),
});

/**
 * `POST /api/org/dead-letters/:position/requeue` — the answer.
 *
 * `performed: false` is an `Idempotency-Key` replay: the first request under the key re-queued the
 * event and this one performed nothing. `requeued_at` is when the row went back to the queue — the
 * first request's instant on a replay, read from its audit row.
 */
export const requeueDeadLetterResponseSchema = z.strictObject({
  position: z.int().positive(),
  performed: z.boolean(),
  requeued_at: isoDateTimeSchema,
});

// ── Failed jobs (WP-108, PROGRESS backlog 325) ──────────────────────────────

/** The most failed jobs one read of `GET /api/org/failed-jobs` returns. */
export const MAX_FAILED_JOBS_PAGE = 100;

/** Longest `error` a failed job is published with, **after** redaction — the dead letter's bound. */
export const MAX_FAILED_JOB_ERROR_CHARS = MAX_DEAD_LETTER_ERROR_CHARS;

/**
 * Whether a queue's handler ends its own failures or relies on pg-boss's retries — the census in
 * `@platform/application`'s `job-exhaustion.ts` (WP-108).
 */
export const jobExhaustionKindSchema = z.enum(['bounds_itself', 'relies_on_retries']);

/**
 * What a queue's exhaustion does about the effect it lost — TD-004's M7 amendment (WP-124, PROGRESS
 * backlog 366): a recovery row finds it, the job's last try escalated its task, or it is listed
 * only because the next transition re-derives it. `per_duty` for `pipeline.outbound`, whose
 * duties differ and whose payload this list never reads.
 */
export const jobExhaustionShapeSchema = z.enum([
  'recovery_row',
  'bound_and_escalate',
  'notification_shaped',
  'per_duty',
]);

/**
 * One job pg-boss moved to `failed` after its last retry (WP-108, backlog 325).
 *
 * `queue` is a **string**, not an enum: a job of a queue this build no longer declares is one way to
 * be listed here, and `exhaustion` is then `null`. `attempts` is the first run plus every retry.
 * `error` is the failure's message, **redacted and then bounded** (`error_truncated` says whether the
 * bound cut it) and rendered as text (BD-022). The job's **payload is never published**: nothing an
 * operator decides here needs it, and it can carry provider text. There is no re-queue: what a lost
 * job left is the recovery pass's or a human's, named by `recovered_by`.
 *
 * `task` (S-25.20) is the task the payload's `task_id` names **when that task exists** — the one
 * field of the payload the read looks at, as a dead letter names its task — so the card links the
 * task to act on; `null` for a job that names none.
 */
export const failedJobSchema = z.strictObject({
  id: nonEmptyStringSchema,
  queue: nonEmptyStringSchema,
  attempts: z.int().positive(),
  retry_limit: z.int().nonnegative(),
  created_at: isoDateTimeSchema,
  failed_at: isoDateTimeSchema,
  error: z.string().max(MAX_FAILED_JOB_ERROR_CHARS).nullable(),
  error_truncated: z.boolean(),
  task: z
    .strictObject({
      id: idSchema,
      ticket_key: nonEmptyStringSchema,
      project_key: nonEmptyStringSchema,
    })
    .nullable(),
  exhaustion: z
    .strictObject({
      kind: jobExhaustionKindSchema,
      shape: jobExhaustionShapeSchema,
      loss: nonEmptyStringSchema,
      recovered_by: nonEmptyStringSchema.nullable(),
    })
    .nullable(),
});

/**
 * `GET /api/org/failed-jobs` — newest failure first, at most `limit`. `total` is every failed job
 * pg-boss still keeps (its retention, not the platform's), so a page is never read as the whole
 * (standing rule 16).
 */
export const failedJobsResponseSchema = z.strictObject({
  items: z.array(failedJobSchema),
  total: z.int().nonnegative(),
  /**
   * The next, older page — **opaque**, send it back unchanged as `cursor` — or `null` when this
   * page reached the oldest failed job (WP-114, PROGRESS backlog 324). A keyset over the instant
   * the job failed and its id, so a job failing between two reads does not shift a page.
   */
  next_cursor: nonEmptyStringSchema.nullable(),
});

export const failedJobsQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(MAX_FAILED_JOBS_PAGE).optional(),
  cursor: nonEmptyStringSchema.optional(),
});

export const takeOverResponseSchema = z.strictObject({
  task_id: idSchema,
  state: taskStateSchema,
  current_stage: stageIdSchema.nullable(),
  performed: z.boolean(),
  /** The branch the work is on, always inside BD-025's `agentic/*` namespace. */
  branch: nonEmptyStringSchema,
  /** The session `claude --resume` continues, or `null` when no run of this task ever had one. */
  session_id: nonEmptyStringSchema.nullable(),
  resume_commands: z.array(nonEmptyStringSchema),
  /**
   * What became of the workspace.
   *
   * `requested` — a live run was interrupted and its workspace is being committed, pushed and (if
   * asked for) archived by the launcher as the run ends. `no_live_run` — this task had no run in
   * flight in this process, so there is no workspace to export and the branch is whatever the last
   * run pushed. The two are different facts and a caller renders them differently (standing rule 18).
   */
  workspace_export: z.enum(['requested', 'no_live_run']),
});

/**
 * `GET /api/artifacts/:artifact_id` — one artifact's body (WP-52, PROGRESS backlog 85).
 *
 * `data` is published as **opaque JSON** rather than through `artifactSchema`'s discriminated
 * union, and that is a refusal rather than laziness: the union is strict, so a row written by an
 * older build — or by a type whose schema has since gained a field — would make this endpoint
 * answer 500 instead of showing a reader the document that exists. The SPA renders every string in
 * it as React text nodes (BD-022, `apps/web/src/ui/untrusted.tsx`); nothing here is markup and
 * nothing here is a link.
 *
 * `redaction_count` is on the wire because it is the only signal TD-012 ran at all, and it is
 * **not nullable**: the `null` spelling means *"written before migration 0038, when nothing
 * redacted an artifact"*, and such a row is refused by the route (409 `artifact_not_redacted`)
 * rather than published — this endpoint is a new read surface over exactly the defect backlog 35
 * measured, gated at `artifact.read`, which is `viewer`.
 *
 * **One exception, named rather than left in the gap between two true sentences.** `ShadowReport`
 * is written by `runShadowReport`, which has no run and therefore no TD-012 step-1 secret set, and
 * passes `noSecretsRedactor()` — so its row carries `redaction_count = 0` with **neither** step
 * applied, and it is served here normally. That is PROGRESS backlog **131**, which owns the write.
 * Exposure is unchanged either way: the same document is already served at `project.read`, which is
 * also `viewer`, by `apps/server/src/routes/shadow.ts`. This clause corrects a sentence, it does not
 * open a hole.
 */
export const artifactBodyResponseSchema = z.strictObject({
  id: idSchema,
  task_id: idSchema,
  artifact_type: artifactTypeSchema,
  version: z.int().positive(),
  schema_version: nonEmptyStringSchema,
  produced_by_run_id: idSchema.nullable(),
  created_at: isoDateTimeSchema,
  redaction_count: z.int().nonnegative(),
  markdown: z.string().nullable(),
  data: jsonValueSchema,
});

/** How many events one task export carries at most (WP-112, PROGRESS backlog 310). */
export const MAX_TASK_EXPORT_EVENTS = 1_000;

/** How many `human_actions` rows one task export carries at most (WP-112). */
export const MAX_TASK_EXPORT_HUMAN_ACTIONS = 1_000;

/**
 * One row of the event log as the export publishes it — **as stored**, not parsed against today's
 * catalogue (WP-112).
 *
 * `events` is append-only (TD-005) and holds every event written under every earlier version of
 * `domainEventSchema`: a `task.taken_over` from before WP-73 has no `run_id`, and a strict
 * parse of such a row would refuse the export of every task older than the schema change it
 * predates. So `type` is a string and `payload`/`actor` are opaque JSON, and the envelope's
 * columns are published beside them. `position` is the log's own order.
 *
 * `payload` has passed the platform's pattern redaction (TD-012 step 2) **at this read**, because
 * the log carries no record of what was redacted when the row was written; `events.redaction_count`
 * counts what this read replaced. Every string in it is untrusted (BD-022) — ticket comments,
 * review comments and steer messages are provider and human text.
 */
export const taskExportEventSchema = z.strictObject({
  position: z.int().nonnegative(),
  id: idSchema,
  type: nonEmptyStringSchema,
  stream_type: nonEmptyStringSchema,
  stream_id: idSchema,
  stream_seq: z.int().nonnegative(),
  correlation_id: idSchema.nullable(),
  cause_event_id: idSchema.nullable(),
  actor: jsonObjectSchema,
  occurred_at: isoDateTimeSchema,
  payload: jsonObjectSchema,
});

/**
 * `GET /api/tasks/:task_id/export` — product/09:45's *"Export as JSON per task"* (WP-112, PROGRESS
 * backlog 310), gated at `task.export` and scoped to the task's project.
 *
 * **One document built from the read projections that already exist**, never from a second reading
 * of the tables: everything `GET /api/tasks/:id` publishes (the task, its take-over, its human time,
 * its stage attempts, its artifacts' **metadata**, its questions, its approvals and its run
 * records — each run with its `settings_hash`), the task's `human_actions` rows as
 * `GET /api/tasks/:id/audit` projects them, and the task's events. What it does **not** carry is
 * stated rather than implied:
 *
 *  - **Transcripts** stay on their own download (`GET /api/runs/:id/transcript.jsonl`); a run's
 *    record names its id.
 *  - **Artifact bodies** stay on `GET /api/artifacts/:id`, which refuses a body stored before it
 *    was redacted; each reference carries that path as `url`.
 *  - **Settings snapshots** stay on `GET /api/runs/:id/settings`; the export carries the hash.
 *
 * Two parts grow without bound and are **capped**, with the cap and whether it cut stated:
 * `events` (the task's own stream and every event correlated to it, oldest first, at most
 * {@link MAX_TASK_EXPORT_EVENTS}) and `human_actions` (oldest first, at most
 * {@link MAX_TASK_EXPORT_HUMAN_ACTIONS}). `truncated: true` means rows exist past the cap and are
 * not in this document.
 *
 * **`human_actions` is `null` for a caller who may not read the task's audit** —
 * `GET /api/tasks/:id/audit` is `org.audit.read` (maintainer) while `task.export` is `member`, and
 * an export is not a way around the narrower read. `null` is that statement, never "no actions".
 */
export const taskExportResponseSchema = z.strictObject({
  /** The document's format; bumped when its shape changes, so a reader can tell. */
  format: z.literal(1),
  exported_at: isoDateTimeSchema,
  // None of `taskCallerFactsShape`: those are facts about the **caller** (WP-131 review round 2,
  // WP-122, S-23.23), and a document handed to someone else must not carry the exporter's
  // permissions.
  ...taskDetailResponseSchema.omit(taskCallerFactsMask).shape,
  human_actions: z
    .strictObject({
      items: z.array(taskAuditEntrySchema),
      limit: z.int().positive(),
      truncated: z.boolean(),
    })
    .nullable(),
  events: z.strictObject({
    items: z.array(taskExportEventSchema),
    limit: z.int().positive(),
    truncated: z.boolean(),
    /** Replacements the pattern redaction made in this document's event payloads, at this read. */
    redaction_count: z.int().nonnegative(),
  }),
});

// ── Runs and transcripts ─────────────────────────────────────────────────────

export const runMessagesQuerySchema = z.strictObject({
  after: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  /** `?partials=0` suppresses coalesced `stream_block` entries (technical/08). */
  partials: z.enum(['0', '1']).optional(),
});

export const runMessagesResponseSchema = z.strictObject({
  items: z.array(transcriptEventSchema),
  next_seq: sequenceSchema.nullable(),
});

export const runPromptResponseSchema = z.strictObject({
  prompt_version: nonEmptyStringSchema,
  system_prompt: z.string(),
  user_prompt: z.string(),
  /**
   * Why the project's prompt files were withheld from this prompt, frozen when the run was created
   * (`runs.prompts_withheld`, WP-121, PROGRESS backlog 363) — so a stage whose convention-append
   * file is missing says why. `null` is *"nothing was withheld"*, and every run created before
   * migration 0073, which recorded nothing either way.
   */
  prompts_withheld: promptsWithheldSchema.nullable(),
});

export const runContextPackResponseSchema = contextPackRecordSchema;

/**
 * `GET /api/runs/:run_id/settings` — the configuration a run was planned with (WP-112, PROGRESS
 * backlog 309), gated at `transcript.read`: the document carries text an operator typed (checklist
 * items, reviewer handles, status names), which is content rather than metadata.
 *
 * `snapshot` is `runs.settings_snapshot` **as stored** — redacted with the run's own TD-012
 * redactor at the write (WP-91) and opaque here, because its shape is the platform's
 * `format`-versioned document rather than a published record. A document over 256 KiB was stored
 * as the marker `{format, truncated: true, bytes}` and is served as that marker: the hash is then
 * the one record of the full document. A run created before WP-91 has no snapshot and is refused
 * `409 settings_not_recorded`, never served `{}`.
 */
export const runSettingsResponseSchema = z.strictObject({
  settings_hash: sha256HexSchema,
  snapshot: jsonObjectSchema,
});

/**
 * What *Retry run* runs when the person changes nothing (WP-167 ruling (a), PROGRESS backlog 514):
 * the stage's **configured** model and effort — the project's `stages.<stage>` value, else the
 * template's default — resolved by the same function the planner and the retry's listing check
 * call, **at the read**. It is not the run's own `model`/`effort`, which for a run that was itself
 * an override differ from it.
 *
 * **The configuration can change between this read and the submit**, and the server resolves the
 * model again at the job, so an unchanged submit runs what the configuration says *then*. The
 * field is the screen's best statement of it, not a promise.
 */
export const retryDefaultsSchema = z.strictObject({
  model: nonEmptyStringSchema,
  effort: effortSchema,
});

/**
 * Who holds a run (S-23.15, TD-033 decision 8 (b)): the server's own claimant or a named worker,
 * read off the run's offer (`run_offers.claimant_kind`, migration 0094) and the worker it names
 * (`run_offers.worker_id`, else `runs.worker_id`, migration 0096). `null` on the agents item is
 * *not claimed yet* — an open offer, or a run with no offer row. `worker_name` is the machine's
 * name its owner chose: untrusted text (BD-022), rendered as text.
 */
export const runSeatSchema = z.strictObject({
  kind: z.enum(['server', 'worker']),
  worker_id: idSchema.nullable(),
  worker_name: nonEmptyStringSchema.max(200).nullable(),
  /**
   * WP-283 (5): the worker's **user** — whose machine ran it — by display name, present on a worker
   * seat whose user is known. Untrusted text like the machine's name. Absent on a server seat.
   */
  user_name: nonEmptyStringSchema.max(200).optional(),
  /**
   * WP-285 (TD-031 §11): the seat's worker is **paused by a usage limit** now — until when, whether
   * that instant is the default pause rather than a reset the limit named (*until about*), and the
   * organisation's timezone the page shows it in. Absent or `null` when it is not paused by a limit
   * (a server seat, a worker taking work, a worker its owner paused).
   */
  usage_pause: z
    .strictObject({
      until: isoDateTimeSchema,
      estimated: z.boolean(),
      timezone: nonEmptyStringSchema.max(64),
    })
    .nullable()
    .optional(),
});
export type RunSeat = z.infer<typeof runSeatSchema>;

/**
 * `GET /api/runs/:run_id` — the run's record plus `retry_defaults` (WP-167). `retry_defaults` is
 * `null` exactly for an ask run (`stage: null`), which has no stage to run again.
 *
 * `seat` (WP-283 (5)) is who **executed** the run — the server's claimant or a named worker, the
 * agents list's own {@link runSeatSchema}, read off `runs.worker_id` and the run's offer — so the run
 * page can say *executed by*. `null` while no claimant took it. Optional on the wire for one change:
 * the server always sends it, and the run page reads it from S-23.10's summary strip.
 */
export const runReadResponseSchema = runRecordSchema.extend({
  retry_defaults: retryDefaultsSchema.nullable(),
  seat: runSeatSchema.nullable().optional(),
});

export const steerRunRequestSchema = z.strictObject({
  message: nonEmptyStringSchema.max(10_000),
});

export const cancelRunRequestSchema = z.strictObject({ reason: commandTextSchema.optional() });

export const retryRunRequestSchema = z.strictObject({
  /**
   * The model to run the new attempt on, bounded at 128 characters (WP-15i).
   *
   * The platform publishes its list of model ids since WP-159 — `GET /api/org/models`, the open
   * windows of `price_list` — and the server refuses an id outside it with `409 model_not_listed`,
   * unless the id is the run's own model, the stage's configured model, or
   * {@link retryRunRequestSchema}'s `allow_unlisted_model` is true. The field still cannot be an
   * enum: `agenticConfigSchema`'s `model` is a free string, because a project may pin a model this
   * build has never heard of, and a model can run before its price row exists. The bound is the
   * cost ledger's own: `MAX_LEDGER_MODEL_ID_LENGTH` is 128, and a name past it is refused a price
   * row, so a longer one would produce a run whose spend cannot be ledgered.
   */
  model: nonEmptyStringSchema.max(128).optional(),
  /**
   * Admit a `model` the list does not carry (WP-159 ruling (b)): a custom or not-yet-priced id a
   * person chose on purpose — the SPA's *Other…*. Absent or false, such an id is refused.
   */
  allow_unlisted_model: z.boolean().optional(),
  effort: effortSchema.optional(),
  budget_usd: usdSchema.optional(),
});

/**
 * `GET /api/org/models` (WP-159 ruling (a)): the distinct `price_list.model_id`s whose price window
 * is open now (`effective_from <= now` and `effective_to` null or later), ordered by id, with no
 * prices. It is the ledger's own definition of a model the platform can charge, maintained by the
 * operator, so the SPA keeps no list of its own.
 */
export const orgModelsResponseSchema = z.strictObject({
  // The retry's own bound: an id past 128 characters is not listed (`queries/cost-queries.ts`).
  models: z.array(z.strictObject({ model_id: nonEmptyStringSchema.max(128) })),
});

/** The longest tool name {@link runActivitySchema} publishes; a longer one is published as `other`. */
export const RUN_ACTIVITY_TOOL_NAME_MAX_CHARS = 64;

/**
 * A tool name as the activity line publishes it: an identifier, never free text. A name that does
 * not match is replaced by the literal `other` at the read (`activityOfEntry`), so this schema is
 * the second of two refusals, not the only one.
 */
export const runActivityToolNameSchema = z
  .string()
  .regex(
    new RegExp(`^[A-Za-z0-9_:.-]{1,${RUN_ACTIVITY_TOOL_NAME_MAX_CHARS}}$`),
    'expected a bounded tool identifier',
  );

/**
 * What a live run is doing now (S-23.15, TD-033 decision 6), from its **newest** transcript entry:
 * a tool call (`tool`, with the tool's name), a thinking block, assistant text, a `PreToolUse`
 * hook that asked a person (`waiting_permission`), a progress line, or anything else (`other`).
 *
 * **It never carries what the entry said** — no tool input, no text, no arguments, no progress
 * summary: the agents list is `run.read` (viewer), and the transcript itself is `transcript.read`.
 * The kind and the bounded tool name are all a seat's pose needs.
 */
export const runActivitySchema = z.strictObject({
  kind: z.enum(['tool', 'thinking', 'text', 'waiting_permission', 'progress', 'other']),
  tool_name: runActivityToolNameSchema.nullable(),
  /** The entry's own `created_at`. */
  at: isoDateTimeSchema,
});
export type RunActivity = z.infer<typeof runActivitySchema>;

export const agentsResponseSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      run: runRecordSchema,
      project_id: idSchema,
      task_id: idSchema,
      role: agentRoleSchema,
      last_output_at: isoDateTimeSchema.nullable(),
      /** `null`: not claimed yet (an open offer, or no offer row). */
      seat: runSeatSchema.nullable(),
      /** `null`: the run has written no transcript entry yet. */
      activity: runActivitySchema.nullable(),
      /**
       * **Why the run waits** (S-26.5): its open offer as {@link offerWaitingSchema} reads it, or
       * `null` when it has none (it was claimed). Required since S-26.8b part 2 (BACKLOG 1445).
       */
      waiting: offerWaitingSchema.nullable(),
    }),
  ),
});

// ── The compiled stage graph (S-23.15, TD-033 decision 8 (a)) ────────────────

/**
 * One stage of a compiled pipeline, as the flow canvas draws it. `model`/`effort` are an agent
 * stage's (null for every other kind, and for one whose value cannot be stated). The loops are on
 * the **edges**: one stage may leave backwards by more than one.
 */
export const pipelineGraphNodeSchema = z.strictObject({
  id: stageIdSchema,
  kind: z.enum(['system', 'agent', 'gate', 'human']),
  role: agentRoleSchema.nullable(),
  enabled: z.boolean(),
  advisory: z.boolean(),
  model: nonEmptyStringSchema.max(128).nullable(),
  effort: effortSchema.nullable(),
  /**
   * The artifact an agent stage writes (`produces` in the template, S-23.5): what the flow canvas's
   * stage dialog says the stage makes, and which of a task's artifacts it opens. `null` for a stage
   * that writes none (every gate, human and system stage, and an agent stage declaring none).
   */
  produces: artifactTypeSchema.nullable(),
});

/**
 * One transition the interpreter would take: `next` (a system stage completing), `approve` and
 * `return` (an agent's verdicts), `pass`/`fail` (a gate), `on` (a human stage's event, named in
 * `on_event`). `loop` is set exactly when the edge is a return — it goes backwards and spends that
 * bounded loop — and `loop_limit` is that loop's ceiling for the task (frozen) or the project.
 */
export const pipelineGraphEdgeSchema = z.strictObject({
  from: stageIdSchema,
  to: stageIdSchema,
  kind: z.enum(['next', 'approve', 'return', 'pass', 'fail', 'on']),
  on_event: domainEventTypeSchema.nullable(),
  loop: slugSchema.nullable(),
  loop_limit: z.int().nonnegative().nullable(),
});

/** `GET /api/tasks/:task_id/pipeline`, and one entry of the project read. */
export const pipelineGraphSchema = z.strictObject({
  template: templateIdSchema,
  nodes: z.array(pipelineGraphNodeSchema),
  edges: z.array(pipelineGraphEdgeSchema),
});
export type PipelineGraph = z.infer<typeof pipelineGraphSchema>;
export type PipelineGraphNode = z.infer<typeof pipelineGraphNodeSchema>;
export type PipelineGraphEdge = z.infer<typeof pipelineGraphEdgeSchema>;

/** `GET /api/projects/:project_id/pipeline[?template=<name>]`: one graph, or every enabled one. */
export const projectPipelinesResponseSchema = z.strictObject({
  items: z.array(pipelineGraphSchema),
});

export const projectPipelineQuerySchema = z.strictObject({
  template: templateIdSchema.optional(),
});

// ── Inbox, budgets, knowledge ────────────────────────────────────────────────

/**
 * A task whose CI pipeline is **held at a manual job** (backlog 1300): `active` at `ci_gate`, its
 * open attempt's last read `manual` — a person must start the job, so it needs somebody now, as
 * the task page's `ci_held` says. `gate_wait` is the task read's own projection.
 */
export const inboxCiHeldSchema = z.strictObject({
  task_id: idSchema,
  project_id: idSchema,
  ticket: ticketRefSchema,
  gate_wait: gateWaitSchema,
});

/**
 * The most `escalated` rows `GET /api/org/inbox` serves — the API's page maximum
 * (`paginationQuerySchema`): the oldest waits, as the list is a queue.
 */
export const MAX_INBOX_ESCALATED = 200;

/**
 * A task **escalated to a person** (`needs_human`; backlog 1360, S-25.14): what the Inbox and Home
 * say about it at a glance — whose ticket it is, why it stopped, and who holds the ticket in the
 * tracker — beside the questions, approvals and held CI jobs. `reason` is the escalation's key, the
 * task read's `escalation.reason` (never its brief: a row is not the callout), or `null` when the
 * stream holds no escalation with both strings; `at` is the newest escalation's instant, else the
 * task's last update. `ticket_title`, `tracker_assignee` and `unlinked_assignee` are the task
 * record's own fields (untrusted provider text, redacted and bounded at the write).
 */
export const inboxEscalatedSchema = z.strictObject({
  task_id: idSchema,
  project_id: idSchema,
  ticket: ticketRefSchema,
  ticket_title: taskRecordSchema.shape.ticket_title,
  current_stage: stageIdSchema.nullable(),
  reason: nonEmptyStringSchema.nullable(),
  at: isoDateTimeSchema,
  tracker_assignee: taskRecordSchema.shape.tracker_assignee,
  unlinked_assignee: taskRecordSchema.shape.unlinked_assignee,
});

export const inboxResponseSchema = z.strictObject({
  questions: z.array(questionRecordSchema),
  /** The task read's shape (TD-035): Home and the Inbox name the subject an approval is about. */
  approvals: z.array(approvalViewSchema),
  /**
   * The tasks waiting for a person to start a held CI job (backlog 1300), oldest wait first.
   * Required since S-26.8b part 2 (BACKLOG 1445): the Inbox and Home's *Needs you* list them.
   */
  ci_held: z.array(inboxCiHeldSchema),
  /**
   * The tasks escalated to a person (backlog 1360), oldest escalation first, at most
   * {@link MAX_INBOX_ESCALATED}. A task that also has an open question or a pending approval is
   * listed here **and** there: the reader decides which row it shows (Home shows the question or
   * approval).
   */
  escalated: z.array(inboxEscalatedSchema).max(MAX_INBOX_ESCALATED),
});

// ── Feedback, for the maintainers who read it (M32 S-32.2, TD-041) ───────────────

/** The most feedback rows one read of `GET /api/org/feedback` returns. */
export const ORG_FEEDBACK_PAGE_SIZE = 50;

/**
 * `GET /api/org/feedback?state=&project_id=&cursor=` — `state` is `unhandled` (the default) or
 * `all`; `project_id` narrows to one project (a hidden or missing one answers the same `404`);
 * `cursor` is the previous page's `next_cursor`.
 */
export const orgFeedbackQuerySchema = z.strictObject({
  state: z.enum(['unhandled', 'all']).optional(),
  project_id: idSchema.optional(),
  cursor: nonEmptyStringSchema.max(200).optional(),
});

/**
 * One feedback row as a maintainer reads it: the published record, the table's handled mark, and
 * where it is (`project_key`, `ticket_key`) and who wrote it (`author_name`) so the Inbox row needs
 * no second read. `text` and both keys are untrusted (BD-022) — render them as text, never as markup.
 * `text` was redacted where it was stored (TD-012, at the command).
 */
export const orgFeedbackItemSchema = feedbackRecordSchema.extend({
  handled_at: isoDateTimeSchema.nullable(),
  handled_by_user_id: idSchema.nullable(),
  project_key: projectRecordSchema.shape.key,
  ticket_key: nonEmptyStringSchema.nullable(),
  author_name: z.string().nullable(),
});

export const orgFeedbackResponseSchema = z.strictObject({
  items: z.array(orgFeedbackItemSchema).max(ORG_FEEDBACK_PAGE_SIZE),
  next_cursor: nonEmptyStringSchema.nullable(),
  /**
   * The unhandled rows across every project this read covers — the same filter as `items`, so the
   * count never names a project the caller may not read (TD-041 item 4). The Inbox badge adds it.
   */
  unhandled_total: z.int().nonnegative(),
  /**
   * Whether the caller may read the feedback of at least one project (they see it and are its
   * maintainer or above). The Inbox draws its *Feedback* filter only when this is `true`.
   */
  covers_projects: z.boolean(),
});

/** `POST /api/feedback/:feedback_id/handled` — mark it handled, or `undo: true` to clear the mark. */
export const markFeedbackHandledRequestSchema = z.strictObject({
  undo: z.boolean().optional(),
});

export const markFeedbackHandledResponseSchema = z.strictObject({
  feedback_id: idSchema,
  /** The mark after this request: `false` after an undo. */
  handled: z.boolean(),
  /** `false` for a replayed `Idempotency-Key`: the mark was set once and nothing happened twice. */
  performed: z.boolean(),
});

// `putBudgetRequestSchema` lived here from WP-01 until WP-30, unused, one key different from the
// schema the route it was written for actually takes: it had no nullable `limit_usd`, so it could
// set a cap and never remove one. It is deleted rather than kept beside `putBudgetsRequestSchema`,
// because two schemas for one request is the second thing to keep true and the wrong one is the one
// a later caller picks (standing rule 41 applied to a boundary).

export const budgetsResponseSchema = z.strictObject({ items: z.array(budgetRecordSchema) });

/** At most this many tasks in `GET /api/projects/:id/spend`'s `top_tasks`. */
export const PROJECT_SPEND_TOP_TASKS = 5;

/** `GET /api/projects/:id/spend?window=` — the budget window the breakdown is read over. */
export const projectSpendQuerySchema = z.strictObject({
  window: budgetWindowSchema.optional(),
});

/**
 * One line of a spend breakdown: what the cost ledger booked, and how much of it is an estimate.
 *
 * `estimated_usd` is the part of `usd` the platform priced from its price list because the provider
 * reported no cost (`cost_entries.is_estimate`, BD-011); it is never more than `usd`. A run the
 * ledger could not price at all has **no** ledger row and is in neither figure (rule 16): the
 * breakdown is what was booked, never a guess at what was not.
 */
const spendLineSchema = {
  usd: usdSchema,
  estimated_usd: usdSchema,
} as const;

/**
 * `GET /api/projects/:id/spend` — where a project's money went in one budget window (S-25.7,
 * product/10's 2026-11-06 IA amendment: *Budgets* shows the per-stage breakdown and the top tasks).
 *
 * A projection over `cost_entries` — the ledger's truth, which `budget_windows` is a rebuildable
 * projection of — cut at the same window start the budgets read uses (`budgetWindowStart`, in the
 * organisation's timezone), so the two figures agree about when the month turned. `window_start` is
 * that instant; the `total` window starts at the epoch. `stages` is every stage with booked spend,
 * most first; `top_tasks` the {@link PROJECT_SPEND_TOP_TASKS} most expensive tasks. Both are empty
 * when nothing was booked, which is a spend of zero rather than a missing answer.
 */
export const projectSpendResponseSchema = z.strictObject({
  window: budgetWindowSchema,
  window_start: isoDateTimeSchema,
  ...spendLineSchema,
  /**
   * `stage: null` is spend outside a pipeline stage — an ask of the task, which the ledger books
   * under its placeholder `'(none)'`, not a stage id.
   */
  stages: z.array(z.strictObject({ stage: stageIdSchema.nullable(), ...spendLineSchema })),
  top_tasks: z
    .array(
      z.strictObject({
        task_id: idSchema,
        /** The ticket's key and title are provider text (BD-022): render them, never execute them. */
        ticket_key: nonEmptyStringSchema,
        /** The ticket's title as the platform read it, or `null` when it never did. */
        ticket_title: z.string().nullable(),
        mode: taskModeSchema,
        ...spendLineSchema,
      }),
    )
    .max(PROJECT_SPEND_TOP_TASKS),
});

export const kbTreeResponseSchema = z.strictObject({
  commit_sha: nonEmptyStringSchema.nullable(),
  entries: z.array(
    z.strictObject({
      path: pathPatternSchema,
      kind: z.enum(['file', 'directory']),
      tokens: z.int().nonnegative().nullable(),
      updated_at: isoDateTimeSchema.nullable(),
    }),
  ),
});

export const kbDocResponseSchema = z.strictObject({
  path: pathPatternSchema,
  commit_sha: nonEmptyStringSchema.nullable(),
  frontmatter: jsonObjectSchema,
  content: z.string(),
});

export const putKbDocRequestSchema = z.strictObject({
  path: pathPatternSchema,
  content: z.string(),
  message: nonEmptyStringSchema.optional(),
});

export const kbSearchQuerySchema = paginationQuerySchema.extend({
  q: nonEmptyStringSchema,
});

export const kbSearchResponseSchema = page(
  z.strictObject({
    path: pathPatternSchema,
    heading_path: z.string(),
    excerpt: z.string(),
    score: unitIntervalSchema,
  }),
);

export const kbProposalsResponseSchema = page(knowledgeProposalRecordSchema);

/**
 * `GET /api/projects/:id/kb/health` — the most recent health report (technical/07 § 6, WP-15h
 * part 2; the row is `kb_health_reports`, migration 0018).
 *
 * **One report, not a page.** The nightly hygiene pass writes a row per project per night, so the
 * table is a history; what a reader wants is the current state of the vault, and a history is a
 * different endpoint with a different question behind it. `created_at` is what makes staleness
 * visible, and `commit_sha` is the indexed commit the findings were computed against — *not* the
 * repository's head, because the pass reads the index (BD-012).
 *
 * Every `path` and `detail` in `findings` is untrusted text: a finding quotes a page somebody
 * committed (BD-022). It is an observation and never an instruction — nothing in the platform
 * deletes or rewrites a page because a finding names it.
 */
export const kbHealthResponseSchema = z.strictObject({
  id: idSchema,
  project_id: idSchema,
  commit_sha: nonEmptyStringSchema.nullable(),
  documents: z.int().nonnegative(),
  findings: z.array(kbHealthReportFindingSchema),
  /** Which pass produced it: the nightly hygiene sweep, or a Librarian run's own report. */
  source: z.enum(['hygiene', 'librarian']),
  created_at: isoDateTimeSchema,
});

/**
 * Longest reason a maintainer may attach to a decision.
 *
 * It is stored on an event payload rather than in a page, so it is bounded far below the delta: a
 * sentence, not a document. Unbounded free text on a `jsonb` payload is the shape TD-012's write
 * list is about — and the value is redacted as well (`decide.ts`).
 */
export const MAX_PROPOSAL_DECISION_REASON_CHARS = 2_000;

export const decideKbProposalRequestSchema = z.strictObject({
  decision: z.enum(['approve', 'reject', 'edit']),
  /** Free text from a human; it reaches `knowledge.proposal.rejected` and is redacted on the way. */
  reason: z.string().max(MAX_PROPOSAL_DECISION_REASON_CHARS).optional(),
  /**
   * Present for `edit`: the replacement delta the maintainer accepted.
   *
   * Bounded by the **same** budget the curator applies to a model's page
   * ({@link MAX_PROPOSAL_DELTA_BYTES}): an edit reaches the row, the commit and every later context
   * pack, so a path that skipped the cap would make "a knowledge page is at most 64 KiB" true of one
   * producer and not of the other.
   */
  delta: z.string().max(MAX_PROPOSAL_DELTA_BYTES).optional(),
});

export const startShadowRunsRequestSchema = z.strictObject({
  ticket_keys: z.array(nonEmptyStringSchema).min(1).max(50),
  budget_usd: usdSchema,
});

/**
 * `PUT /api/projects/:id/autonomy` — select a dial position, or re-apply the one already selected.
 *
 * One command for both, because they are the same operation: BD-027 materialises a preset **at
 * selection time**, so "re-apply preset" is selecting the level the project already has and getting
 * this release's table for it. A `re_apply` flag would be a second name for one statement.
 *
 * `override_reason` is product/18's *"the maintainer can override, visibly"*: readiness **suggests**
 * a cap and never enforces one, so a level above the suggestion is accepted and the reason is
 * recorded in the audit row — redacted, because it is free text a person typed (TD-012).
 */
export const setAutonomyRequestSchema = z.strictObject({
  autonomy: autonomyLevelSchema,
  /** An override above what readiness supports must say why (BD-027). */
  override_reason: z.string().optional(),
});

/** One policy a project has moved away from its materialised preset — the *Custom* list. */
export const autonomyOverrideSchema = z.strictObject({
  /** The `AutonomyPreset` field name, camelCase because it is an identifier and not wire data. */
  policy: nonEmptyStringSchema,
  preset: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  effective: z.union([z.string(), z.number(), z.boolean(), z.null()]),
});

/**
 * `GET /api/projects/:id/autonomy` — the dial, as it is actually in force (WP-30).
 *
 * Everything a screen needs to render BD-027 honestly, and nothing it would have to derive:
 *
 * - `policies` is what the pipeline reads — the **materialised** preset with the project's own
 *   overrides applied — so a screen never re-derives a policy from `level`.
 * - `is_custom` and `overrides` are computed against the materialised preset, never against the
 *   current release's table (`describePresetOverrides`), so a release that edits a preset does not
 *   relabel every project *Custom*.
 * - `preset_outdated` is the reason the "re-apply preset" control exists: the stored
 *   `preset_version` or the stored values differ from what this release ships.
 * - `materialised` is `false` for a project whose dial has never been applied. It is not "the
 *   defaults"; `policies` is then this release's preset for the level, marked as such, and the
 *   pipeline uses its pre-WP-30 gate (standing rule 16).
 * - `suggested_cap` is readiness's **suggestion**, and `above_suggested_cap` says the chosen level
 *   is above it. Neither is a refusal: product/18 and Q21 are explicit that a maintainer overrides
 *   visibly.
 * - `organisation_maximum` is the organisation's `autonomy.maximum` (WP-93), or `null` when it
 *   states none, and **that one is a ceiling**: selecting above it is refused. `level_in_force` is
 *   the lower of `level` and it — a project chosen above a maximum lowered later runs at the
 *   maximum from the next read, and `policies` is then that position's preset in this release
 *   (the project never chose it, so it has no materialised copy of it). `level` stays what the
 *   project chose.
 */
export const autonomyResponseSchema = z.strictObject({
  level: autonomyLevelSchema,
  materialised: z.boolean(),
  preset_version: z.int().positive(),
  current_preset_version: z.int().positive(),
  preset_outdated: z.boolean(),
  applied_at: isoDateTimeSchema.nullable(),
  applied_by: idSchema.nullable(),
  policies: autonomyPoliciesSchema,
  is_custom: z.boolean(),
  overrides: z.array(autonomyOverrideSchema),
  readiness_level: z.int().min(0).max(5),
  suggested_cap: autonomyLevelSchema,
  above_suggested_cap: z.boolean(),
  organisation_maximum: autonomyLevelSchema.nullable(),
  level_in_force: autonomyLevelSchema,
});

/**
 * `PUT /api/projects/:id/budgets` and `PUT /api/org/budgets` — BD-010's caps, upserted by window.
 *
 * The natural key is `(scope, scope_id, window)` — the unique index `budgets` already carries — so a
 * project has at most one budget per window and sending the same window twice replaces it. That is
 * why the write is keyed by **window** and not by id: technical/08 sketches
 * `PUT /api/org/budgets/:id`, which has no creator, and until this work package `insert into budgets`
 * occurred in exactly two test files, so every budget in existence was seeded.
 *
 * `limit_usd: null` **deletes** the budget for that window. It is spelled as a null rather than as a
 * `DELETE` route because the whole surface is one upsert and a cap of zero is not the same thing as
 * no cap: zero would block every run for ever (`budgets_limit_positive` refuses it in SQL anyway).
 */
export const putBudgetsRequestSchema = z.strictObject({
  window: z.enum(['day', 'week', 'month', 'total']),
  limit_usd: usdSchema.nullable(),
  notify_pct: z.array(z.int().min(1).max(100)).max(10).optional(),
});

/**
 * `GET /api/org` — the organisation settings document (WP-93, technical/08 § Org).
 *
 * `settings` is `organizations.settings` **parsed** through `organisationSettingsSchema`: a stored
 * document it refuses is a `409 invalid_organisation_config` naming the key paths and the values,
 * never an empty document. `updated_at` is `null` on an instance whose organisation row does not
 * exist yet (it is created with the first project); `settings` is then `{}`.
 */
export const orgSettingsResponseSchema = z.strictObject({
  settings: organisationSettingsSchema,
  updated_at: isoDateTimeSchema.nullable(),
});

/**
 * `PATCH /api/org` — replace sections of the organisation settings document (WP-93).
 *
 * Each top-level key present **replaces** that section; `null` **removes** it; an absent key leaves
 * it as stored. The merged document is validated by `organisationSettingsSchema` before it is
 * written, so a value the readers would refuse is refused at the write. Admin only
 * (`org.settings.write`) and audited in `human_actions`.
 */
/** One section of the document, as the request may name it: replaced, or `null` to remove. */
const replacedSection = <T extends z.ZodType>(section: z.ZodOptional<T>) =>
  section.unwrap().nullable().optional();

export const patchOrgSettingsRequestSchema = z
  .strictObject({
    commands: replacedSection(organisationSettingsSchema.shape.commands),
    autonomy: replacedSection(organisationSettingsSchema.shape.autonomy),
    pipeline: replacedSection(organisationSettingsSchema.shape.pipeline),
    notifications: replacedSection(organisationSettingsSchema.shape.notifications),
    display: replacedSection(organisationSettingsSchema.shape.display),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'name at least one section to replace or remove',
  });

/**
 * One project whose value **in force** this write lowered (WP-113, PROGRESS backlog 318): its
 * autonomy level in force, or one of its two WIP limits, before and after the new maximum. A
 * project's own choice is never rewritten (raising the maximum again restores it), so `after` is
 * what its next read answers, not a stored value.
 */
export const cappedProjectSchema = z.discriminatedUnion('setting', [
  z.strictObject({
    project_id: idSchema,
    project_key: nonEmptyStringSchema,
    setting: z.literal('autonomy'),
    before: autonomyLevelSchema,
    after: autonomyLevelSchema,
  }),
  z.strictObject({
    project_id: idSchema,
    project_key: nonEmptyStringSchema,
    setting: z.enum(['pipeline.wip.max_parallel_tasks', 'pipeline.wip.max_tasks_in_pipeline']),
    before: z.int().positive(),
    after: z.int().positive(),
  }),
]);

export const patchOrgSettingsResponseSchema = z.strictObject({
  settings: organisationSettingsSchema,
  /** The top-level sections this request replaced or removed. */
  changed: z.array(z.enum(['commands', 'autonomy', 'pipeline', 'notifications', 'display'])),
  performed: z.boolean(),
  /**
   * The projects this write caps — whose autonomy level or WIP limit **in force** fell — with the
   * value before and after, computed from the project rows read **in the write's own transaction**,
   * under the organisation row's lock (WP-113, backlog 318). Empty when nothing fell, which is what
   * raising a maximum always answers. `null` on an `Idempotency-Key` replay, which performed nothing
   * now and computes nothing — never an empty list, which would claim the original write capped
   * nobody.
   */
  capped_projects: z.array(cappedProjectSchema).nullable(),
});

/**
 * `GET /api/projects/:id/audit` — who changed this project's settings (product/18:5, BD-003).
 *
 * `human_actions` had eighteen writers and no reader but the idempotency guard (PROGRESS backlog
 * 52), while product/18 requires *"every toggle records who changed it (audit)"* to be **visible**.
 * This is the settings page's reader.
 *
 * Two things are deliberate. `params` is **opaque**: it carries client-supplied JSON and a
 * client-chosen `Idempotency-Key`, so it renders through the untrusted path like everything else
 * (BD-022). And the scope is the **project's settings**, which is `params->>'project_id'` — a task
 * command's row names a task and not a project, so it is not here; that half of backlog 52 belongs
 * with whichever row builds the task activity feed, and the endpoint's description says so rather
 * than implying this is the whole audit.
 */
export const projectAuditEntrySchema = z.strictObject({
  id: idSchema,
  action: nonEmptyStringSchema,
  user_id: idSchema.nullable(),
  user_email: z.string().nullable(),
  params: jsonObjectSchema,
  created_at: isoDateTimeSchema,
});

export const projectAuditResponseSchema = z.strictObject({
  items: z.array(projectAuditEntrySchema),
});

export const reviewOnlySettingsSchema = z.strictObject({
  enabled: z.boolean(),
  severity_floor: severitySchema,
});

// ── Real-time (SSE, TD-014) ──────────────────────────────────────────────────

/** Topic names: `org`, `project:<uuid>`, `task:<uuid>`, `run:<uuid>` (technical/08). */
export const sseTopicSchema = z
  .string()
  .regex(
    /^(org|(project|task|run):[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/,
    'expected "org" or "<project|task|run>:<uuid>"',
  );

/** Control frames the server sends alongside catalogue events (technical/08 § "SSE contract"). */
export const sseControlEventSchema = z.enum(['ping', 'reset', 'shutdown']);

/**
 * One SSE frame's `data`. `id:` on the wire is `<topic>:<seq>`; `event:` is either a catalogue
 * event type, a transcript kind, or a control name.
 */
export const sseFrameSchema = z.discriminatedUnion('frame', [
  z.strictObject({
    frame: z.literal('domain_event'),
    topic: sseTopicSchema,
    /** The event's global `events.position` — one numbering for every topic it is fanned into. */
    seq: sequenceSchema,
    type: liveDomainEventTypeSchema,
    /**
     * A **projection** of the stored event — ids, the stage and three small enums, never free text
     * (S-23.14; `live-events.ts` has the allow-list and the reasons). The client refetches the
     * resource through the read API, which applies its own authorisation.
     */
    data: liveDomainEventSchema,
  }),
  z.strictObject({
    frame: z.literal('transcript'),
    topic: sseTopicSchema,
    seq: sequenceSchema,
    data: transcriptEventSchema,
  }),
  z.strictObject({
    frame: z.literal('control'),
    /**
     * The topic a control frame is about, or null when it is about the whole connection.
     *
     * `reset` is always topic-level — it says "your cursor for *this* topic is older than the
     * buffer, refetch it". `ping` and `shutdown` are connection-level and carry no topic: a
     * multiplexed stream has one socket, and announcing its end once per subscribed topic would
     * say the same thing N times (technical/08 § "SSE contract").
     */
    topic: sseTopicSchema.nullish(),
    type: sseControlEventSchema,
    /** `reset` tells the client its `Last-Event-ID` is older than the buffer; refetch. */
    detail: z.string().nullish(),
  }),
]);

export const eventsQuerySchema = z.strictObject({
  topics: z.string().min(1),
  partials: z.enum(['0', '1']).optional(),
  /**
   * Client-chosen id for this connection, so `POST /events/subscriptions` can address it. Absent
   * means the server invents one and the connection's topic set is fixed for its lifetime — which
   * is all a plain `EventSource` can do anyway.
   */
  connection_id: nonEmptyStringSchema.optional(),
  /**
   * Resume cursors, `<topic>:<seq>` comma-separated — the query-string form of `Last-Event-ID`.
   * The header is the SSE standard and carries the id of the **last frame received**, which on a
   * multiplexed stream is one topic's cursor; a client that tracks all of them sends the full set
   * here, because the browser's `EventSource` cannot set a request header.
   */
  last_event_id: nonEmptyStringSchema.optional(),
});

export const updateSubscriptionsRequestSchema = z.strictObject({
  connection_id: nonEmptyStringSchema,
  add: z.array(sseTopicSchema).optional(),
  remove: z.array(sseTopicSchema).optional(),
});

// ── Webhooks ─────────────────────────────────────────────────────────────────

/** `POST /webhooks/:provider/:integrationId` — the row written to `inbox` (technical/03). */
export const webhookDeliverySchema = z.strictObject({
  provider: nonEmptyStringSchema,
  delivery_id: nonEmptyStringSchema,
  integration_id: idSchema,
  received_at: isoDateTimeSchema,
  headers: z.record(z.string(), z.string()),
  /** Untrusted, unparsed provider payload (BD-022). */
  payload: jsonObjectSchema,
});

/**
 * The answer to a delivery. `accepted: false` is still a 2xx (WP-15c).
 *
 * `delivery_id` is **nullable** because a delivery can be authentic and still have none: both
 * shipped providers refuse to key a hook kind they do not handle (a wiki hook, a release hook), and
 * answering a vendor with an error there would eventually have it disable the whole webhook —
 * standing rule 20, fail open on an inbound notification. So the platform says "received, and I
 * performed nothing", which needs a shape in which the identity may be absent.
 */
export const webhookAcceptedResponseSchema = z.strictObject({
  accepted: z.boolean(),
  delivery_id: nonEmptyStringSchema.nullable(),
});

/**
 * `POST /webhooks/:provider/:integrationId` path parameters.
 *
 * camelCase where every payload in the platform is snake_case, and deliberately: these are **URL
 * path segments**, named by technical/08's endpoint table, not keys on a wire document. Renaming
 * them would change the URL an operator has already pasted into GitLab.
 */
export const webhookParamsSchema = z.strictObject({
  /**
   * A **registered provider id**, and bounded here rather than only compared later.
   *
   * `nonEmptyStringSchema` accepted any length, and the segment reaches
   * `integration_actions.payload.error` on a `provider_mismatch` refusal — an unauthenticated
   * caller's own string, bounded only by whatever request line the server accepts. The shape is the
   * registry's own (`packages/integrations/src/registry.ts`'s `PROVIDER_ID`), written out because
   * `contracts` may not import an adapter; every shipped id matches it (`jira-cloud`, `gitlab`,
   * `slack`, `sentry`, `loki`, and the two fakes). A segment that cannot name any provider is a
   * wrong URL, so refusing it costs no delivery — a *slug-shaped* mismatch still reaches the
   * handler and is audited, which is the case worth telling an operator about.
   */
  provider: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z][a-z0-9-]*$/, 'expected a registered provider id such as "jira-cloud"'),
  integrationId: idSchema,
});

export const setupGuideResponseSchema = z.strictObject({
  provider: nonEmptyStringSchema,
  title: nonEmptyStringSchema,
  markdown: nonEmptyStringSchema,
  webhook_url: urlSchema.nullable(),
});

export type ApiError = z.infer<typeof apiErrorSchema>;
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;
export type VersionResponse = z.infer<typeof versionResponseSchema>;
export type SetupStateResponse = z.infer<typeof setupStateResponseSchema>;
export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type UserSummary = z.infer<typeof userSummarySchema>;
export type OrgUsersResponse = z.infer<typeof orgUsersResponseSchema>;
export type InviteState = z.infer<typeof inviteStateSchema>;
export type InviteSummary = z.infer<typeof inviteSummarySchema>;
export type InviteCreated = z.infer<typeof inviteCreatedSchema>;
export type InviteInspectResponse = z.infer<typeof inviteInspectResponseSchema>;
export type InviteAccepted = z.infer<typeof inviteAcceptedSchema>;
export type AuditEntry = z.infer<typeof auditEntrySchema>;
export type OrgAuditQuery = z.infer<typeof orgAuditQuerySchema>;
export type OrgAuditResponse = z.infer<typeof orgAuditResponseSchema>;
export type EventsQuery = z.infer<typeof eventsQuerySchema>;
export type IntegrationSummary = z.infer<typeof integrationSummarySchema>;
export type IntegrationCurrentHealth = z.infer<typeof integrationCurrentHealthSchema>;
export type IntegrationUser = z.infer<typeof integrationUserSchema>;
export type IntegrationsResponse = z.infer<typeof integrationsResponseSchema>;
export type CreateIntegrationRequest = z.infer<typeof createIntegrationRequestSchema>;
export type NotificationChannel = z.infer<typeof notificationChannelSchema>;
export type NotificationChannelProvider = z.infer<typeof notificationChannelProviderSchema>;
export type NotificationChannelsResponse = z.infer<typeof notificationChannelsResponseSchema>;
export type CreateNotificationChannelRequest = z.infer<
  typeof createNotificationChannelRequestSchema
>;
export type PatchNotificationChannelRequest = z.infer<typeof patchNotificationChannelRequestSchema>;
export type NotificationChannelWriteResponse = z.infer<
  typeof notificationChannelWriteResponseSchema
>;
export type RetireNotificationChannelResponse = z.infer<
  typeof retireNotificationChannelResponseSchema
>;
export type TestNotificationChannelResponse = z.infer<typeof testNotificationChannelResponseSchema>;
export type EmailVerificationRequested = z.infer<typeof emailVerificationRequestedSchema>;
export type PersonalChannelState = z.infer<typeof personalChannelStateSchema>;
export type PersonalNotificationChannel = z.infer<typeof personalNotificationChannelSchema>;
export type NotificationPreference = z.infer<typeof notificationPreferenceSchema>;
export type NotificationPreferencesResponse = z.infer<typeof notificationPreferencesResponseSchema>;
export type PutNotificationPreferencesRequest = z.infer<
  typeof putNotificationPreferencesRequestSchema
>;
export type PersonalNotificationTestResponse = z.infer<
  typeof personalNotificationTestResponseSchema
>;
export type MyNotificationAddress = z.infer<typeof myNotificationAddressSchema>;
export type MyNotificationAddressesResponse = z.infer<typeof myNotificationAddressesResponseSchema>;
export type TelegramLinkIssued = z.infer<typeof telegramLinkIssuedSchema>;
export type QuietHoursWindow = z.infer<typeof quietHoursWindowSchema>;
export type PutNotificationQuietHoursRequest = z.infer<
  typeof putNotificationQuietHoursRequestSchema
>;
export type HeldPersonalNotification = z.infer<typeof heldPersonalNotificationSchema>;
export type NotificationQuietHoursResponse = z.infer<typeof notificationQuietHoursResponseSchema>;
export type TestIntegrationResponse = z.infer<typeof testIntegrationResponseSchema>;
export type IntegrationProviderConfigField = z.infer<typeof integrationProviderConfigFieldSchema>;
export type IntegrationProvider = z.infer<typeof integrationProviderSchema>;
export type IntegrationProvidersResponse = z.infer<typeof integrationProvidersResponseSchema>;
export type PatchIntegrationRequest = z.infer<typeof patchIntegrationRequestSchema>;
export type IntegrationConfigFieldKind = z.infer<typeof integrationConfigFieldKindSchema>;
export type ResealIntegrationSecretsRequest = z.infer<typeof resealIntegrationSecretsRequestSchema>;
export type ResealIntegrationSecretsResponse = z.infer<
  typeof resealIntegrationSecretsResponseSchema
>;
export type RetireIntegrationResponse = z.infer<typeof retireIntegrationResponseSchema>;
export type EffectiveConfigResponse = z.infer<typeof effectiveConfigResponseSchema>;
export type UpdateProjectConfigRequest = z.infer<typeof updateProjectConfigRequestSchema>;
export type RepositoryConfigReading = z.infer<typeof repositoryConfigReadingSchema>;
export type PromptsWithheldRecord = z.infer<typeof promptsWithheldSchema>;
export type StagePromptResolutionDto = z.infer<typeof stagePromptResolutionSchema>;
export type ExportProjectConfigRequest = z.infer<typeof exportProjectConfigRequestSchema>;
export type ExportProjectConfigResponse = z.infer<typeof exportProjectConfigResponseSchema>;
export type UpdateProjectConfigResponse = z.infer<typeof updateProjectConfigResponseSchema>;
export type LastConfigExport = z.infer<typeof lastConfigExportSchema>;
export type ConfigNotApplied = z.infer<typeof configNotAppliedSchema>;
export type RefreshProjectConfigResponse = z.infer<typeof refreshProjectConfigResponseSchema>;
export type ProjectSummary = z.infer<typeof projectSummarySchema>;
export type ProjectsResponse = z.infer<typeof projectsResponseSchema>;
export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;
export type CreateProjectRequest = z.infer<typeof createProjectRequestSchema>;
export type ProjectBindingSummary = z.infer<typeof projectBindingSummarySchema>;
export type ProjectBindingInbound = z.infer<typeof projectBindingInboundSchema>;
export type ProjectBindingsResponse = z.infer<typeof projectBindingsResponseSchema>;
export type SetDefaultBranchRequest = z.infer<typeof setDefaultBranchRequestSchema>;
export type ProjectRepositoryResponse = z.infer<typeof projectRepositoryResponseSchema>;
export type PutProjectExecutionRequest = z.infer<typeof putProjectExecutionRequestSchema>;
export type ProjectExecutionResponse = z.infer<typeof projectExecutionResponseSchema>;
export type CiConfigLocationDto = z.infer<typeof ciConfigLocationSchema>;
export type PutProjectBindingsRequest = z.infer<typeof putProjectBindingsRequestSchema>;
export type TicketStatusesResponse = z.infer<typeof ticketStatusesResponseSchema>;
export type TicketSearchItem = z.infer<typeof ticketSearchItemSchema>;
export type TicketSearchResponse = z.infer<typeof ticketSearchResponseSchema>;
export type LifecycleErrorCode = z.infer<typeof lifecycleErrorCodeSchema>;
export type StartDiscoveryResponse = z.infer<typeof startDiscoveryResponseSchema>;
export type RediscoveryGateResponse = z.infer<typeof rediscoveryGateResponseSchema>;
export type BusinessInterviewRequest = z.infer<typeof businessInterviewRequestSchema>;
export type BusinessInterviewResponse = z.infer<typeof businessInterviewResponseSchema>;
export type ListTasksQuery = z.infer<typeof listTasksQuerySchema>;
export type TasksResponse = z.infer<typeof tasksResponseSchema>;
export type CreateTaskRequest = z.infer<typeof createTaskRequestSchema>;
export type StartTaskResponse = z.infer<typeof startTaskResponseSchema>;
export type TaskDetailResponse = z.infer<typeof taskDetailResponseSchema>;
export type GateWait = z.infer<typeof gateWaitSchema>;
/** The task read before the route adds what it says about the caller. */
export type TaskDetailRecord = Omit<
  TaskDetailResponse,
  TaskCallerFactKey | (typeof TASK_OWNER_CALLER_FACT_KEYS)[number]
>;
export type TakenOver = z.infer<typeof takenOverSchema>;
export type IdentityCandidate = z.infer<typeof identityCandidateSchema>;
export type IdentityLinkCodeIssued = z.infer<typeof identityLinkCodeIssuedSchema>;
export type IdentityLinkMatch = z.infer<typeof identityLinkMatchSchema>;
export type IdentityLinkState = z.infer<typeof identityLinkStateSchema>;
export type IdentityLinkThreadRequest = z.infer<typeof identityLinkThreadRequestSchema>;
export type IdentityLinkThreadResponse = z.infer<typeof identityLinkThreadResponseSchema>;
export type IdentityLinkConfirmed = z.infer<typeof identityLinkConfirmedSchema>;
export type MyIdentity = z.infer<typeof myIdentitySchema>;
export type RefusedDelivery = z.infer<typeof refusedDeliverySchema>;
export type HumanTimeSummary = z.infer<typeof humanTimeSummarySchema>;
export type HumanTimeByUser = z.infer<typeof humanTimeByUserSchema>;
export type AnswerQuestionRequest = z.infer<typeof answerQuestionRequestSchema>;
export type DecideApprovalRequest = z.infer<typeof decideApprovalRequestSchema>;
export type SubmitFeedbackRequest = z.infer<typeof submitFeedbackRequestSchema>;
export type TaskCommandResponse = z.infer<typeof taskCommandResponseSchema>;
export type RetryStageResponse = z.infer<typeof retryStageResponseSchema>;
export type TakeOverRequest = z.infer<typeof takeOverRequestSchema>;
export type TakeOverResponse = z.infer<typeof takeOverResponseSchema>;
export type AskTaskRequest = z.infer<typeof askTaskRequestSchema>;
export type AskTaskResponse = z.infer<typeof askTaskResponseSchema>;
export type TaskAsk = z.infer<typeof taskAskSchema>;
export type TaskAskList = z.infer<typeof taskAskListSchema>;
export type TicketBreakdownItem = z.infer<typeof ticketBreakdownItemSchema>;
export type TaskBreakdown = z.infer<typeof taskBreakdownSchema>;
export type DecideBreakdownRequest = z.infer<typeof decideBreakdownRequestSchema>;
export type DecideBreakdownResponse = z.infer<typeof decideBreakdownResponseSchema>;
export type TaskAuditEntry = z.infer<typeof taskAuditEntrySchema>;
export type TaskAuditPage = z.infer<typeof taskAuditPageSchema>;
export type CreateIdentityMappingRequest = z.infer<typeof createIdentityMappingRequestSchema>;
export type IdentityMapping = z.infer<typeof identityMappingSchema>;
export type HandBackRequest = z.infer<typeof handBackRequestSchema>;
export type RunCommandResponse = z.infer<typeof runCommandResponseSchema>;
export type CancelRunResponse = z.infer<typeof cancelRunResponseSchema>;
export type SteerRunResponse = z.infer<typeof steerRunResponseSchema>;
export type RunCommandKind = z.infer<typeof runCommandKindSchema>;
export type RunCommandRefusal = z.infer<typeof runCommandRefusalSchema>;
export type RunCommandRecord = z.infer<typeof runCommandRecordSchema>;
export type RunCommandsResponse = z.infer<typeof runCommandsResponseSchema>;
export type SubmitFeedbackResponse = z.infer<typeof submitFeedbackResponseSchema>;
export type TaskExportResponse = z.infer<typeof taskExportResponseSchema>;
export type TaskExportEvent = z.infer<typeof taskExportEventSchema>;
export type RunSettingsResponse = z.infer<typeof runSettingsResponseSchema>;
export type RetryDefaults = z.infer<typeof retryDefaultsSchema>;
export type RunReadResponse = z.infer<typeof runReadResponseSchema>;
export type ArtifactBodyResponse = z.infer<typeof artifactBodyResponseSchema>;
export type RunMessagesQuery = z.infer<typeof runMessagesQuerySchema>;
export type RunMessagesResponse = z.infer<typeof runMessagesResponseSchema>;
export type SteerRunRequest = z.infer<typeof steerRunRequestSchema>;
export type RetryRunRequest = z.infer<typeof retryRunRequestSchema>;
export type InboxResponse = z.infer<typeof inboxResponseSchema>;
export type OrgFeedbackItem = z.infer<typeof orgFeedbackItemSchema>;
export type OrgFeedbackResponse = z.infer<typeof orgFeedbackResponseSchema>;
export type MarkFeedbackHandledResponse = z.infer<typeof markFeedbackHandledResponseSchema>;
export type KbTreeResponse = z.infer<typeof kbTreeResponseSchema>;
export type KbDocResponse = z.infer<typeof kbDocResponseSchema>;
export type KbProposalsResponse = z.infer<typeof kbProposalsResponseSchema>;
export type KbHealthResponse = z.infer<typeof kbHealthResponseSchema>;
export type AgentsResponse = z.infer<typeof agentsResponseSchema>;
export type OrgModelsResponse = z.infer<typeof orgModelsResponseSchema>;
export type KbSearchResponse = z.infer<typeof kbSearchResponseSchema>;
export type DecideKbProposalRequest = z.infer<typeof decideKbProposalRequestSchema>;
export type SseTopic = z.infer<typeof sseTopicSchema>;
export type SseFrame = z.infer<typeof sseFrameSchema>;
export type SseControlEvent = z.infer<typeof sseControlEventSchema>;
export type UpdateSubscriptionsRequest = z.infer<typeof updateSubscriptionsRequestSchema>;
export type WebhookDelivery = z.infer<typeof webhookDeliverySchema>;
export type WebhookParams = z.infer<typeof webhookParamsSchema>;
export type WebhookAcceptedResponse = z.infer<typeof webhookAcceptedResponseSchema>;
export type SetupGuideResponse = z.infer<typeof setupGuideResponseSchema>;
export type DeadLetter = z.infer<typeof deadLetterSchema>;
export type DeadLettersResponse = z.infer<typeof deadLettersResponseSchema>;
export type FailedJob = z.infer<typeof failedJobSchema>;
export type FailedJobsResponse = z.infer<typeof failedJobsResponseSchema>;
export type RequeueDeadLetterResponse = z.infer<typeof requeueDeadLetterResponseSchema>;
export type BudgetsResponse = z.infer<typeof budgetsResponseSchema>;
export type ProjectSpendQuery = z.infer<typeof projectSpendQuerySchema>;
export type ProjectSpendResponse = z.infer<typeof projectSpendResponseSchema>;
export type SetAutonomyRequest = z.infer<typeof setAutonomyRequestSchema>;
export type AutonomyResponse = z.infer<typeof autonomyResponseSchema>;
export type AutonomyOverride = z.infer<typeof autonomyOverrideSchema>;
export type HistoryBootstrapEstimate = z.infer<typeof historyBootstrapEstimateSchema>;
export type HistoryBootstrapBlocker = z.infer<typeof historyBootstrapBlockerSchema>;
export type HistoryBootstrapStatus = z.infer<typeof historyBootstrapStatusSchema>;
export type HistoryBootstrapBatch = z.infer<typeof historyBootstrapBatchSchema>;
export type HistoryBootstrapsResponse = z.infer<typeof historyBootstrapsResponseSchema>;
export type StartHistoryBootstrapRequest = z.infer<typeof startHistoryBootstrapRequestSchema>;
export type StartHistoryBootstrapResponse = z.infer<typeof startHistoryBootstrapResponseSchema>;
export type PutBudgetsRequest = z.infer<typeof putBudgetsRequestSchema>;
export type OrgSettingsResponse = z.infer<typeof orgSettingsResponseSchema>;
export type PatchOrgSettingsRequest = z.infer<typeof patchOrgSettingsRequestSchema>;
export type PatchOrgSettingsResponse = z.infer<typeof patchOrgSettingsResponseSchema>;
export type CappedProject = z.infer<typeof cappedProjectSchema>;
export type ProjectAuditEntry = z.infer<typeof projectAuditEntrySchema>;
export type ProjectAuditResponse = z.infer<typeof projectAuditResponseSchema>;
export type StartShadowBatchRequest = z.infer<typeof startShadowBatchRequestSchema>;
export type StartShadowBatchResponse = z.infer<typeof startShadowBatchResponseSchema>;
export type ShadowHumanMrSource = z.infer<typeof shadowHumanMrSourceSchema>;
export type ShadowBatchTicket = z.infer<typeof shadowBatchTicketSchema>;
export type ShadowBatchAggregate = z.infer<typeof shadowBatchAggregateSchema>;
export type ShadowBatchSummary = z.infer<typeof shadowBatchSummarySchema>;
export type ShadowBatchesResponse = z.infer<typeof shadowBatchesResponseSchema>;
export type ShadowBatchResponse = z.infer<typeof shadowBatchResponseSchema>;

// ── Statistics (WP-41, product/16, product/19 §10, technical/08 `GET /api/org/stats?range=…`) ──

/**
 * **Q45's statistics half, answered here.**
 *
 * The question was *"no rollup DTO, no CSV shape … decide whether the statistics DTO belongs in
 * WP-19 (which computes the rollups) or WP-41 (which defines the deep-dive metrics)"*. It belongs
 * here, in `packages/contracts`, and the work package that publishes it is the one that defines
 * what each number **means**: a rollup is a table, and a statistic is a table plus a definition,
 * and the definition is the half a screen has to render (product/10:63 — *"every number shown has
 * a tooltip with its definition"*).
 *
 * So the shape is **a list of metrics rather than an object of numbers**, and every metric carries
 * its own definition, its unit, its samples and — this is the part a record of numbers cannot
 * express — its **absence**. A metric this build cannot compute publishes `value: null` with an
 * {@link statAbsenceSchema} saying why and who owns it; it is structurally impossible to publish
 * *"nobody counted"* as a zero, which is standing rule 16 moved from a convention into a type.
 *
 * **The unit says what the number is, not how big it tends to be** (S-23.19): `count` is a whole
 * number of things; `decimal` is an average count — *returns per delivered task*, *lines per merged
 * merge request* — printed as a plain number with one decimal (`8.0`), never as a percentage;
 * `ratio` is a share of one whole, printed as a percentage. Before `decimal` existed an average of
 * eight returns was published as `ratio` and read *800.0 %*.
 */
export const statUnitSchema = z.enum(['count', 'decimal', 'ratio', 'usd', 'minutes', 'hours']);

/** The metric vocabulary. Platform-chosen, so it is an enum rather than a record's free key. */
export const statMetricIdSchema = z.enum([
  // ── delivery (product/19 §10) ──
  'tasks_started',
  'tasks_delivered',
  'merge_rate',
  'first_pass_acceptance',
  'clean_first_mr_rate',
  'human_intervention_rate',
  'returns_per_delivered_task',
  'cycle_time_hours',
  'agent_time_hours',
  // ── cost (product/16 § "Operational metrics", BD-011) ──
  'cost_total',
  'cost_per_delivered_task',
  'estimated_spend_share',
  'estimate_accuracy',
  'cache_hit_ratio',
  // ── people (product/19 §16, product/18:32) ──
  'question_response_minutes',
  'reviewer_minutes_per_delivered_task',
  'human_minutes',
  // ── knowledge (product/05) ──
  'kb_proposal_acceptance',
  'kb_usage',
  // ── the adoption features' own metrics (product/18:59-63) ──
  'rebase_conflicts_resolved',
  'rebase_conflicts_escalated',
  'concurrent_task_overlaps',
  'review_findings_accepted',
  'review_findings_dismissed',
  'ticket_lint_comments',
  'tickets_edited_after_lint',
  'shadow_similarity',
  // ── named absent, and named because a screen that omits them silently reads as complete ──
  'clean_first_mr_rate_by_author',
  'readiness_attributed_returns',
  'loc_changed',
  'defect_escape',
  'queue_wait_minutes',
  'total_cost_of_delivery',
]);

/**
 * Why a metric has no value, and who would give it one.
 *
 * `owner` says, in words a reader of the screen understands, what would give the metric a value
 * (or where it is already served) — never empty, because *"not measured"* with no address is what
 * turns into a zero on the next screen somebody builds (standing rule 18). Both strings are UI text:
 * the work package, backlog entry or open question behind them is cited in a comment beside the
 * string in `apps/server/src/queries/stats-metrics.ts`, never in the string (TD-033 decision 6,
 * S-23.19 — `stats-user-text.test.ts` refuses one).
 */
export const statAbsenceSchema = z.strictObject({
  reason: nonEmptyStringSchema,
  owner: nonEmptyStringSchema,
});

/**
 * One bucket of a metric's series.
 *
 * `start` is a **civil date** in the organisation's timezone, not an instant: the buckets are the
 * calendar the cost rollup and the budget windows already use (`rollupDay`, Q12), and rendering
 * them as instants would invite a client to re-bucket them in the reader's zone and disagree with
 * the totals underneath.
 */
export const statBucketSchema = z.strictObject({
  start: isoDateSchema,
  /** Exclusive, so `[start, end)` tiles the range with no overlapping day. */
  end: isoDateSchema,
  value: z.number().nonnegative().finite().nullable(),
  samples: z.int().nonnegative(),
});

export const statMetricSchema = z.strictObject({
  id: statMetricIdSchema,
  label: nonEmptyStringSchema,
  /** product/10:63's tooltip, published **with** the number so the two cannot drift apart. */
  definition: nonEmptyStringSchema,
  unit: statUnitSchema,
  /**
   * The metric over the whole range, or `null` when it is absent or has no samples.
   *
   * `null` with `absent: null` is *"nothing happened in this range"*; `null` with an absence is
   * *"this build cannot measure it"*. A reader that prints `0` for either is wrong in two
   * different ways, which is why they are two fields.
   */
  value: z.number().nonnegative().finite().nullable(),
  samples: z.int().nonnegative(),
  buckets: z.array(statBucketSchema),
  absent: statAbsenceSchema.nullable(),
  /**
   * What is known to be wrong with this number, in its own words.
   *
   * Plain UI text, with no internal reference in it (S-23.19). Reviewer minutes carry three
   * (PROGRESS backlog **88**, **188**, **89**) and they do not cancel:
   * a bot nobody declared a machine inflates a review window, every window an approval touched is
   * withheld until the real-GitLab check of the approver is taken (an approval without a comment
   * has been visible since WP-60, `mr.approved`), and the eight-hour day cap is applied per review
   * window by the projector. A figure that published none of them would read as measured rather
   * than as approximate. Since WP-61 some caveats also carry counts from the rows (the withheld
   * windows, the defect rate's coverage).
   */
  caveats: z.array(nonEmptyStringSchema),
});

/** A stage's share of the returns — product/19 §10's *"returns into stage / stage entries"*. */
export const statStageReturnSchema = z.strictObject({
  stage: stageIdSchema,
  entries: z.int().nonnegative(),
  returns: z.int().nonnegative(),
  rate: z.number().nonnegative().finite().nullable(),
});

export const statRangeSchema = z.enum(['7d', '30d', '90d', '365d']);
export const statBucketSizeSchema = z.enum(['day', 'week', 'month']);

export const orgStatsQuerySchema = z.strictObject({
  range: statRangeSchema.optional(),
  bucket: statBucketSizeSchema.optional(),
  /** Narrows every metric to one project; omitted, the answer is the whole organisation. */
  project_id: idSchema.optional(),
  /** `csv` answers `text/csv` with the same numbers (product/10:24's *"CSV export"*). */
  format: z.enum(['json', 'csv']).optional(),
});

export const orgStatsResponseSchema = z.strictObject({
  range: z.strictObject({
    range: statRangeSchema,
    bucket: statBucketSizeSchema,
    /** Inclusive first civil day of the range. */
    from: isoDateSchema,
    /** Inclusive last civil day — *today* in the organisation's timezone. */
    to: isoDateSchema,
    /**
     * The zone the days were cut in (Q12, BD-010). `substituted` is true when the organisation's
     * setting is not a zone this runtime can do calendar arithmetic in and UTC was used instead —
     * the same fail-open the cost ledger makes, said out loud rather than inferred from a total.
     */
    timezone: nonEmptyStringSchema,
    timezone_substituted: z.boolean(),
  }),
  project_id: idSchema.nullable(),
  metrics: z.array(statMetricSchema),
  returns_by_stage: z.array(statStageReturnSchema),
  generated_at: isoDateTimeSchema,
});

export type StatUnit = z.infer<typeof statUnitSchema>;
export type StatMetricId = z.infer<typeof statMetricIdSchema>;
export type StatAbsence = z.infer<typeof statAbsenceSchema>;
export type StatBucket = z.infer<typeof statBucketSchema>;
export type StatMetric = z.infer<typeof statMetricSchema>;
export type StatStageReturn = z.infer<typeof statStageReturnSchema>;
export type StatRange = z.infer<typeof statRangeSchema>;
export type StatBucketSize = z.infer<typeof statBucketSizeSchema>;
export type OrgStatsQuery = z.infer<typeof orgStatsQuerySchema>;
export type OrgStatsResponse = z.infer<typeof orgStatsResponseSchema>;
