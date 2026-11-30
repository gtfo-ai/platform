/**
 * What this build knows about a provider **before** anybody constructs one (WP-15h part 2).
 *
 * `GET /api/integrations` and `GET /api/integrations/:id/setup-guide` need a provider's display
 * name, its setup guide and — the load-bearing one — **which of its configuration fields are
 * credentials**. None of that needs an adapter, and building one to find out would need the
 * binding's decrypted secrets, an executor and a clock on a read path that has no business holding
 * any of them. So the metadata is separated from {@link ProviderRegistration}, which exists to
 * *create* adapters and is composed per deployment.
 *
 * ## Why it is not the pipeline's registry
 *
 * `createPipelineProviderRegistry` registers a provider when something in the pipeline constructs
 * it — its docblock's rule, *entries nothing constructs are a set the code is parameterised over and
 * the tests are not*. It held two providers when this was written (git and task management), three
 * from WP-32 (Slack), all five since WP-89 (Sentry and Loki, for the bug pre-fetch) and the `smtp`
 * `telegram` and `slack-dm` notification channels since S-31.2–S-31.4, so today the two lists name
 * the same providers — and they stay two lists, because the question differs. The registry's is
 * about `create`, which needs a binding's decrypted secrets, an executor and a clock.
 * A read surface calls `create` never and must still be able to name every provider an operator can
 * configure, whether or not a deployment composes it. Two questions, two lists.
 *
 * ## Nothing here is hand-copied
 *
 * Every entry but Jira's is derived from the provider's own exported registration object. Jira's
 * registration is a factory (it captures an executor), so its metadata half is exported separately
 * and the factory spreads it — one definition either way (standing rule 7), and
 * `catalogue.test.ts` reads the provider directories off disk so a sixth provider is missing from
 * this list loudly rather than quietly.
 *
 * ## `inboundWebhook` is a declaration, and it is checked
 *
 * Whether a provider has an inbound half is a property of the object its `create` returns
 * (`'inbound' in port` — the same question `bindings/inbound-loader.ts` asks), which is exactly
 * what this module refuses to build. So it is declared here and `catalogue.test.ts` constructs
 * every provider through its own registration and fails on a disagreement, in both directions.
 * It matters because the answer is rendered: Sentry's own setup guide says *"Do not point a Sentry
 * webhook at the platform; nothing would consume it"*, so publishing a webhook URL beside it would
 * contradict the page on the same screen.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { AgentTooling } from '@platform/application';
import type {
  IntegrationConfigFieldKind,
  IntegrationProvider,
  IntegrationType,
  JsonObject,
  JsonValue,
} from '@platform/contracts';
import * as z from 'zod';
import { gitlabProviderRegistration } from './providers/gitlab/index.js';
import {
  JIRA_CLOUD_AGENT_TOOLING,
  JIRA_CLOUD_PROVIDER_METADATA,
} from './providers/jira-cloud/registration.js';
import { lokiProviderRegistration } from './providers/loki/index.js';
import { sentryProviderRegistration } from './providers/sentry/index.js';
import { slackProviderRegistration } from './providers/slack/index.js';
import { slackDmProviderRegistration } from './providers/slack-dm/index.js';
import { smtpProviderRegistration } from './providers/smtp/index.js';
import { telegramProviderRegistration } from './providers/telegram/index.js';
import {
  type StaticRunCredentialSupport,
  staticRunCredentialConfigIssues,
} from './static-run-credential.js';

/**
 * One non-credential configuration field: its name, whether the schema requires it, and what its
 * value is (WP-114, PROGRESS backlog 332) — `kind` and `choices` are read off the field's own zod
 * schema by {@link fieldKindOf}, so a form renders a typed control without a copy of the schema.
 */
export interface ConfigFieldEntry {
  readonly name: string;
  readonly required: boolean;
  readonly kind: IntegrationConfigFieldKind;
  /** The accepted values of a `choice` field, in the schema's order; `[]` otherwise. */
  readonly choices: readonly (string | number)[];
}

/** The half of a {@link ProviderRegistration} that is true without an adapter. */
export interface ProviderCatalogueEntry {
  readonly id: string;
  readonly type: IntegrationType;
  readonly displayName: string;
  /**
   * Config fields whose values are credentials (TD-020).
   *
   * The read API removes exactly these keys from `integrations.config` before publishing it. The
   * column is meant to hold non-secret configuration — a credential belongs in `secrets` and is
   * merged in at load — but `bindings/loader.ts` merges `{...config, ...secrets}` and every
   * provider's schema accepts its credential field either way, so an operator who pasted a token
   * into `config` would otherwise have it served over HTTP to anyone with the `maintainer` role.
   */
  readonly secretFields: readonly string[];
  /** Repository-relative path of the Markdown guide; see {@link readSetupGuide}. */
  readonly setupGuidePath: string;
  /** Whether the adapter this provider builds carries an `inbound` normaliser. */
  readonly inboundWebhook: boolean;
  /**
   * What an agent may be handed inside a run — the registration's own value, which is metadata and
   * true without an adapter (WP-54). Its `skill` is what provisions a provider skill for a project
   * that binds this provider (`createBoundSkillsReader`), and it is read **here** rather than off the
   * pipeline's registry. When WP-54 wrote that reader the registry built only the three types the
   * pipeline then called, so a Loki or Sentry binding's skill would never have been provisioned;
   * since WP-89 the registry holds both, and the catalogue stays the source because provisioning a
   * skill is a metadata question that must not construct an adapter.
   */
  readonly agentTooling: AgentTooling | null;
  /**
   * Config keys a **binding** may not set, because only the account's value is read (WP-73b,
   * PROGRESS backlog 201) — the registration's `accountOnlyFields`, `[]` when it declares none.
   */
  readonly accountOnlyFields: readonly string[];
  /**
   * The value each config field **defaults** to when a body leaves it out — read off the
   * provider's own schema, field by field, so nothing is hand-copied (WP-73b, PROGRESS backlog
   * 245). Sentry's `base_url` is `https://sentry.io` and Slack's `https://slack.com/api`; a field
   * with no default is absent. The create's host guard sweeps these beside the body, so a default
   * is judged like a typed value.
   */
  readonly configDefaults: JsonObject;
  /**
   * Every **non-credential** field the provider's schema declares, in declaration order, and
   * whether the schema requires it — read off the schema field by field like
   * {@link configDefaults}, so the create form renders what the provider asks for without a copy of
   * the schema in the SPA (WP-100, PROGRESS backlog 328). A field is required when its own schema
   * refuses `undefined`: Sentry's `organization`, GitLab's `base_url`.
   */
  readonly configFields: readonly ConfigFieldEntry[];
  /**
   * The provider's schema **without its credential fields** — what `integrations.config` must
   * parse as (WP-100). Credentials are sealed into `secrets` and merged in at load, so the account's
   * own document is judged without them; {@link configIssuesOf} is the one reader.
   */
  readonly accountConfigSchema: z.ZodObject;
  /**
   * Which config keys declare a static run credential (TD-028 decision 13, WP-137) — the
   * registration's own declaration, `null` for a provider that offers none. The write paths and
   * {@link configIssuesOf} read it, so no consumer names a provider's keys.
   */
  readonly staticRunCredential: StaticRunCredentialSupport | null;
  /**
   * The settings that say **what a project uses this provider for** (S-25.3, product/08's
   * 2026-11-06 amendment): Jira's project keys and pick-up rule, GitLab's repository, Slack's
   * channel. The integrations screen names each project's use from these — {@link usesOf} is the
   * one reader — instead of the raw configuration keys. Never a credential field (`catalogue.test.ts`
   * holds every entry to the provider's declared non-credential fields).
   */
  readonly usageFields: readonly UsageField[];
  /**
   * The credential fields that let a webhook delivery be **verified** (BACKLOG 1610): with none of
   * them set, every delivery fails its signature check and the binding hears the provider only
   * through its poll. Jira's `webhook_secret`, GitLab's two schemes. `[]` is "not reported" — a
   * provider with no webhook door (Loki, Sentry), or one whose inbound half is not a signed webhook
   * this screen describes (Slack's held connection). `catalogue.test.ts` holds each to
   * {@link secretFields} and to {@link inboundWebhook}.
   */
  readonly webhookSecretFields: readonly string[];
  /**
   * The URLs a configuration document makes this provider call that are not written in it as a URL
   * — the registration's `derivedEgressUrls`, `[]` for one that declares none. The create, the
   * configuration `PATCH` and a binding's overlay sweep these beside the document's own URL strings
   * (`assertHostIsDeclared` in `apps/server`), so Jira's `cloud_id` is refused at the write on a
   * deployment that has not declared `api.atlassian.com`.
   */
  readonly derivedEgressUrlsOf: (config: JsonObject) => readonly string[];
  /**
   * Config keys only the server writes (the registration's `serverOwnedConfigFields`, `[]` when it
   * declares none): refused in a write's body, left out of a form, and written by the provider's
   * save check (S-31.4: `slack-dm`'s `team_id`).
   */
  readonly serverOwnedFields: readonly string[];
}

/**
 * One setting that names a project's use of a provider: the config key, its label in platform words
 * and, when the key is overridden by another, the key that wins (Jira's `pickup_status` wins over
 * `pickup_label`, as its schema's docblock says).
 */
export interface UsageField {
  readonly field: string;
  readonly label: string;
  readonly unless?: string;
}

/**
 * Each field's default, asked of the field's own schema with `undefined` — the one input a
 * `.default()` answers and a required field refuses — so a credential, which is required, is never
 * here, and neither is a field whose absence is allowed without a value.
 */
const configDefaultsOf = (schema: z.ZodObject): JsonObject => {
  const defaults: Record<string, JsonValue> = {};
  for (const [field, fieldSchema] of Object.entries(schema.shape)) {
    const parsed = (fieldSchema as z.ZodType).safeParse(undefined);
    if (parsed.success && parsed.data !== undefined) {
      defaults[field] = parsed.data as JsonValue;
    }
  }
  return defaults;
};

/**
 * The part of a zod v4 schema definition {@link fieldKindOf} reads. `_zod.def` is zod's public
 * introspection surface (the same object `z.toJSONSchema` walks); only the members named here are
 * read, and anything else answers `other`.
 */
interface SchemaDefinition {
  readonly type: string;
  readonly innerType?: { readonly _zod: { readonly def: SchemaDefinition } };
  readonly element?: { readonly _zod: { readonly def: SchemaDefinition } };
  readonly options?: readonly { readonly _zod: { readonly def: SchemaDefinition } }[];
  readonly values?: readonly unknown[];
  readonly entries?: Readonly<Record<string, string | number>>;
  readonly format?: string;
  readonly checks?: readonly { readonly _zod: { readonly def: { readonly format?: string } } }[];
}

const definitionOf = (schema: unknown): SchemaDefinition =>
  (schema as { readonly _zod: { readonly def: SchemaDefinition } })._zod.def;

/** The wrappers that say *whether* a value must be present, never *what* it is. */
const PRESENCE_WRAPPERS = new Set(['default', 'optional', 'nullable', 'prefault', 'readonly']);

const isIntegerFormat = (definition: SchemaDefinition): boolean =>
  /int/.test(definition.format ?? '') ||
  (definition.checks ?? []).some((check) => /int/.test(check._zod.def.format ?? ''));

/**
 * What a field's value is: the type under its `.default()`/`.optional()`/`.nullable()` wrappers
 * (WP-114, PROGRESS backlog 332). A union of literals and an `enum` are a `choice` with their
 * values (GitLab's access levels, Loki's `auth_mode`); a refined string — a URL, an email, a slug
 * — is still a `string`, because the refinement is the server's to judge. A shape this does not
 * name is `other`, which a form leaves to the `PATCH` rather than guessing a control for.
 */
export const fieldKindOf = (
  schema: unknown,
): {
  readonly kind: IntegrationConfigFieldKind;
  readonly choices: readonly (string | number)[];
} => {
  let definition = definitionOf(schema);
  while (PRESENCE_WRAPPERS.has(definition.type) && definition.innerType !== undefined) {
    definition = definition.innerType._zod.def;
  }
  const none = { choices: [] as const };
  switch (definition.type) {
    case 'string':
      return { kind: 'string', ...none };
    case 'boolean':
      return { kind: 'boolean', ...none };
    case 'number':
      return { kind: isIntegerFormat(definition) ? 'integer' : 'number', ...none };
    case 'array':
      return definition.element !== undefined &&
        fieldKindOf(definition.element as unknown).kind === 'string'
        ? { kind: 'string_list', ...none }
        : { kind: 'other', ...none };
    case 'enum':
      return { kind: 'choice', choices: Object.values(definition.entries ?? {}) };
    case 'union': {
      const literals = (definition.options ?? []).map((option) => option._zod.def);
      const values = literals.flatMap((literal) =>
        literal.type === 'literal' ? [...(literal.values ?? [])] : [Symbol.for('not a literal')],
      );
      return values.every((value) => typeof value === 'string' || typeof value === 'number')
        ? { kind: 'choice', choices: values as (string | number)[] }
        : { kind: 'other', ...none };
    }
    default:
      return { kind: 'other', ...none };
  }
};

/** Each non-credential field of the schema, whether it is required (no default, not optional), and its kind. */
const configFieldsOf = (schema: z.ZodObject, secretFields: readonly string[]): ConfigFieldEntry[] =>
  Object.entries(schema.shape)
    .filter(([field]) => !secretFields.includes(field))
    .map(([field, fieldSchema]) => ({
      name: field,
      required: !(fieldSchema as z.ZodType).safeParse(undefined).success,
      ...fieldKindOf(fieldSchema),
    }));

/**
 * The schema with its credential fields omitted — rebuilt with the original's own unknown-key rule
 * (every shipped schema is strict, so an undeclared key is still refused) and its refinements.
 *
 * Rebuilt rather than `omit`ted since WP-172: zod 4's `omit` throws on an object schema that
 * carries a refinement (*".omit() cannot be used on object schemas containing refinements"*,
 * measured against zod 4.5.4), and Jira's schema now carries one — a `lifecycle` slot may not name
 * `pickup_status`. The refinements are carried over so this schema refuses what the provider's
 * refuses. **Precondition, stated:** a provider's object-level refinement never reads a credential
 * field, because here that field is absent; Jira's reads `pickup_status` and `lifecycle` only.
 */
const withoutCredentials = (schema: z.ZodObject, secretFields: readonly string[]): z.ZodObject => {
  const shape = Object.fromEntries(
    Object.entries(schema.shape).filter(([field]) => !secretFields.includes(field)),
  );
  const catchall = schema.def.catchall;
  const rebuilt = catchall === undefined ? z.object(shape) : z.object(shape).catchall(catchall);
  // The checks were written against the whole object's output; the rebuilt one's output is that
  // object less the credential keys, which the precondition above says no check reads.
  const checks = (schema.def.checks ?? []) as unknown as z.core.$ZodCheck<
    Record<string, unknown>
  >[];
  return checks.length === 0 ? rebuilt : rebuilt.check(...checks);
};

/** The metadata half of a registration, plus the one fact a registration does not carry. */
const entryOf = (
  registration: {
    readonly id: string;
    readonly type: IntegrationType;
    readonly displayName: string;
    readonly secretFields: readonly string[];
    readonly setupGuidePath: string;
    readonly agentTooling: AgentTooling | null;
    readonly accountOnlyFields?: readonly string[];
    readonly configSchema: z.ZodObject;
    readonly staticRunCredential?: StaticRunCredentialSupport;
    readonly derivedEgressUrls?: (config: Readonly<Record<string, unknown>>) => readonly string[];
    readonly serverOwnedConfigFields?: readonly string[];
  },
  inboundWebhook: boolean,
  usageFields: readonly UsageField[],
  webhookSecretFields: readonly string[] = [],
): ProviderCatalogueEntry => ({
  id: registration.id,
  type: registration.type,
  displayName: registration.displayName,
  secretFields: [...registration.secretFields],
  setupGuidePath: registration.setupGuidePath,
  inboundWebhook,
  agentTooling: registration.agentTooling,
  accountOnlyFields: [...(registration.accountOnlyFields ?? [])],
  configDefaults: configDefaultsOf(registration.configSchema),
  configFields: configFieldsOf(registration.configSchema, registration.secretFields),
  accountConfigSchema: withoutCredentials(registration.configSchema, registration.secretFields),
  staticRunCredential: registration.staticRunCredential ?? null,
  usageFields,
  webhookSecretFields: [...webhookSecretFields],
  derivedEgressUrlsOf: (config) => [...(registration.derivedEgressUrls?.(config) ?? [])],
  serverOwnedFields: [...(registration.serverOwnedConfigFields ?? [])],
});

/**
 * Every provider this repository ships, whatever a given deployment composes.
 *
 * Ordered by id so the integrations screen is stable between reads.
 */
export const SHIPPED_PROVIDERS: readonly ProviderCatalogueEntry[] = [
  entryOf(
    gitlabProviderRegistration,
    true,
    [{ field: 'project', label: 'Repository' }],
    ['webhook_secret_token', 'webhook_signing_token'],
  ),
  entryOf(
    { ...JIRA_CLOUD_PROVIDER_METADATA, agentTooling: JIRA_CLOUD_AGENT_TOOLING },
    true,
    [
      { field: 'project_keys', label: 'Tickets from' },
      { field: 'pickup_status', label: 'Picked up at status' },
      { field: 'pickup_label', label: 'Picked up with label', unless: 'pickup_status' },
    ],
    ['webhook_secret'],
  ),
  entryOf(lokiProviderRegistration, false, [
    { field: 'tenant_id', label: 'Tenant' },
    { field: 'excerpt_selector', label: 'Log selector' },
  ]),
  entryOf(sentryProviderRegistration, false, [{ field: 'organization', label: 'Organization' }]),
  entryOf(slackProviderRegistration, true, [
    { field: 'channel', label: 'Channel' },
    { field: 'digest_channel', label: 'Digest channel' },
  ]),
  // S-31.2: a personal notification channel — no project uses it, so it names no use.
  entryOf(smtpProviderRegistration, false, []),
  // S-31.3: a notification channel — no project uses it, so it names no use (as `smtp`).
  entryOf(telegramProviderRegistration, false, []),
  // S-31.4: a personal notification channel (TD-039) — no project uses it, so it names no use. Its
  // `team_id` is the server's (`serverOwnedFields`).
  entryOf(slackDmProviderRegistration, false, []),
].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));

/**
 * A registration's catalogue entry, for a provider the shipped list does not hold — the fake
 * notification channel a test composes the notification door with (S-31.1). A shipped provider
 * goes in {@link SHIPPED_PROVIDERS}, never through here.
 */
export const catalogueEntryOf = (
  registration: Parameters<typeof entryOf>[0],
): ProviderCatalogueEntry => entryOf(registration, false, []);

/**
 * The shipped **notification** providers (TD-039 decision 1): served by
 * `/api/org/notification-channels` alone, never by `GET /api/integrations/providers` or the
 * integration create. `smtp` since S-31.2, `telegram` since S-31.3, `slack-dm` since S-31.4.
 */
export const shippedNotificationProviders = (): readonly ProviderCatalogueEntry[] =>
  SHIPPED_PROVIDERS.filter((entry) => entry.type === 'notification');

/**
 * The shipped providers an **integration** can be made of — every entry but the notification
 * channels, which no integration screen, binding or project ever names (TD-039 decision 1). What
 * `GET /api/integrations/providers` publishes, and what a test of the integration screens or the
 * integration create iterates.
 */
export const shippedIntegrationProviders = (): readonly ProviderCatalogueEntry[] =>
  SHIPPED_PROVIDERS.filter((entry) => entry.type !== 'notification');

/** The shipped provider with this id, or `undefined` for one this build does not ship. */
export const findShippedProvider = (id: string): ProviderCatalogueEntry | undefined =>
  SHIPPED_PROVIDERS.find((entry) => entry.id === id);

/**
 * The config keys a **binding** may not set for this provider — its registration's
 * `accountOnlyFields`, `[]` for one that declares none or that this build does not ship. The
 * lookup the binding repository drops a stored binding's copy by on read (WP-79, PROGRESS backlog
 * 268), beside the write refusal (`assertNoAccountOnlyFields`) that reads the same list.
 */
export const accountOnlyFieldsOf = (provider: string): readonly string[] =>
  findShippedProvider(provider)?.accountOnlyFields ?? [];

/**
 * The provider's declared credential fields — its registration's `secretFields`, `[]` for a
 * provider this build does not ship. What the repository reading's exact-value set reads out of a
 * binding's configuration (WP-121, PROGRESS backlog 362), beside the sealed `secret_ids`.
 */
export const secretFieldsOf = (provider: string): readonly string[] =>
  findShippedProvider(provider)?.secretFields ?? [];

/** One key path an account's configuration is refused at, and the schema's reason. */
export interface ConfigIssue {
  /** Dotted key path; for an undeclared key, the key itself. Never a value. */
  readonly path: string;
  readonly message: string;
}

/**
 * Why this configuration document would be refused by the provider's own schema — `[]` when it
 * parses (WP-100, PROGRESS backlog 328).
 *
 * It is the question the binding loader and the prober ask at use (`bindings/loader.ts`,
 * `bindings/prober.ts`: `configSchema.safeParse({ ...config, ...secrets })`), asked **without an
 * adapter** and without the credentials: the document is parsed against
 * {@link ProviderCatalogueEntry.accountConfigSchema} with the provider's credential keys taken out
 * first. Taken out rather than refused, because the write already refuses a credential key
 * (`assertNoCredentialInConfig` in `apps/server`) and a row written before that check, whose token
 * sits in the column, loads today — reporting it here would call a working row broken.
 *
 * Paths and the schema's messages only, never a value: the messages the five shipped schemas
 * produce are about shape (*"expected a Sentry slug"*, *"Invalid input: expected string"*), and an
 * undeclared key is reported by its **name** (zod reports it at the root with the key in `keys`),
 * which is what an operator removes.
 */
export const configIssuesOf = (
  entry: ProviderCatalogueEntry,
  config: JsonObject,
): readonly ConfigIssue[] => {
  const secret = new Set(entry.secretFields);
  const document = Object.fromEntries(Object.entries(config).filter(([key]) => !secret.has(key)));
  const parsed = entry.accountConfigSchema.safeParse(document);
  if (parsed.success) {
    // WP-137: the cross-field rules of a static run credential (decision 13 item 1), kept out of
    // the zod schema because `omit` refused an object schema that had a refinement. Since WP-172
    // `withoutCredentials` rebuilds instead and carries refinements over (Jira's lifecycle rule);
    // these rules stay where they were, a decision WP-172 did not revisit.
    return staticRunCredentialConfigIssues(entry.staticRunCredential ?? undefined, parsed.data);
  }
  return parsed.error.issues.flatMap((issue): ConfigIssue[] => {
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => ({
        path: key,
        message: `not a configuration field of provider "${entry.id}"`,
      }));
    }
    return [
      {
        path: issue.path.length === 0 ? '(root)' : issue.path.map(String).join('.'),
        message: issue.message,
      },
    ];
  });
};

/** One named use: a {@link UsageField}'s label and the value configured for it. */
export interface IntegrationUse {
  readonly label: string;
  readonly value: string;
}

/** A configured value as text: a string as itself, a list of strings joined; anything else none. */
const useValueOf = (value: JsonValue | undefined): string | null => {
  if (typeof value === 'string') {
    return value.trim() === '' ? null : value;
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
    const joined = value.filter((entry) => entry.trim() !== '').join(', ');
    return joined === '' ? null : joined;
  }
  return null;
};

/**
 * What a project uses this provider for (S-25.3): each {@link ProviderCatalogueEntry.usageFields}
 * entry with a value in `config` — the binding's **effective** configuration, the account's
 * document with the binding's overlay on top — over the provider's own defaults, so Jira's
 * `pickup_label` reads `agentic` where nobody wrote it, as the loader would. A field whose
 * `unless` key has a value is skipped; a field in the provider's `secretFields` is never read,
 * whatever a declaration says. `[]` for a provider this build does not ship.
 */
export const usesOf = (
  entry: ProviderCatalogueEntry | undefined,
  config: JsonObject,
): readonly IntegrationUse[] => {
  if (entry === undefined) {
    return [];
  }
  const effective: JsonObject = { ...entry.configDefaults, ...config };
  return entry.usageFields.flatMap((usage): IntegrationUse[] => {
    if (entry.secretFields.includes(usage.field)) {
      return [];
    }
    if (usage.unless !== undefined && useValueOf(effective[usage.unless]) !== null) {
      return [];
    }
    const value = useValueOf(effective[usage.field]);
    return value === null ? [] : [{ label: usage.label, value }];
  });
};

/**
 * The provider as `GET /api/integrations/providers` publishes it (WP-100) — one projection, so the
 * route and the SPA's own tests read the same shape off the same catalogue.
 */
export const toIntegrationProvider = (entry: ProviderCatalogueEntry): IntegrationProvider => ({
  id: entry.id,
  type: entry.type,
  display_name: entry.displayName,
  secret_fields: [...entry.secretFields],
  config_fields: entry.configFields.map((field) => ({
    name: field.name,
    required: field.required,
    account_only: entry.accountOnlyFields.includes(field.name),
    kind: field.kind,
    choices: [...field.choices],
  })),
});

/**
 * The repository root, derived from this module rather than from `process.cwd()`.
 *
 * `setupGuidePath` is repository-relative because that is how a registration reads (the string is
 * the path a developer would open), so something has to supply the root. Resolving against *this
 * file* holds wherever the package sits on disk; `cwd` holds only when the process was started from
 * the repository root.
 *
 * **Read off the build rather than measured in a container** (standing rule 86): `docker/app.Dockerfile`
 * sets `WORKDIR /app` and copies `packages` to `/app/packages`, and `.dockerignore` excludes no
 * Markdown — so the guides are in the image and the layout below the root is the same one. Nobody
 * has started the product image and called this function; `catalogue.test.ts` proves the guides
 * resolve from a checkout, which is the weaker of the two claims.
 */
const repositoryRoot = new URL('../../../', import.meta.url);

export interface SetupGuide {
  /** The guide's own `#` heading, or the provider's display name when it has none. */
  readonly title: string;
  /** The Markdown, byte-for-byte as it is committed. Rendered as text, never as HTML (BD-022). */
  readonly markdown: string;
}

/**
 * Reads a provider's setup guide off disk.
 *
 * The file is part of the repository, not user input, and it is still served through the untrusted
 * path in the SPA: a guide is prose with code fences in it, and the app has no markdown-to-HTML step
 * for anything (CLAUDE.md). Nothing here parses it beyond finding the first heading.
 *
 * @throws {Error} when the declared path does not exist — a registration naming a file that is not
 * shipped is a packaging bug, and answering with an empty guide would hide it.
 */
export const readSetupGuide = async (entry: ProviderCatalogueEntry): Promise<SetupGuide> => {
  const path = fileURLToPath(new URL(entry.setupGuidePath, repositoryRoot));
  const markdown = await readFile(path, 'utf8');
  const heading = /^#\s+(.+?)\s*$/m.exec(markdown);
  return { title: heading?.[1] ?? entry.displayName, markdown };
};
