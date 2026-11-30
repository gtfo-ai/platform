/**
 * The catalogue against the tree, and its one declaration against the adapters it describes.
 *
 * Three questions, and each one is a way this file can go stale silently:
 *
 *  1. **Is a provider missing?** The set of shipped providers is read off disk — the directories
 *     under `src/providers/` — rather than restated here (standing rule 7). A sixth provider fails
 *     this file on the commit that adds it.
 *  2. **Does every guide exist?** `setupGuidePath` is a string; a rename would leave it pointing at
 *     nothing and `GET /api/integrations/:id/setup-guide` would be the first thing to notice.
 *  3. **Is `inboundWebhook` true?** It is the one field the catalogue *declares* rather than
 *     derives, so it is checked against the object the provider's own `create` returns — the same
 *     `'inbound' in port` question `bindings/inbound-loader.ts` asks in production — in **both**
 *     directions, over every entry (standing rule 68).
 *
 * The adapters below are built with the smallest configuration each schema accepts and a redactor
 * that removes nothing: nothing is called on them, so the construction is the whole test. Slack is
 * built with `socket_mode: false` so no code path here could reach a socket at all.
 */
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { noSecretsRedactor } from '@platform/application';
import type { Id } from '@platform/contracts';
import { describe, expect, it } from 'vitest';
import * as z from 'zod';
import {
  configIssuesOf,
  fieldKindOf,
  findShippedProvider,
  type ProviderCatalogueEntry,
  readSetupGuide,
  SHIPPED_PROVIDERS,
  shippedIntegrationProviders,
  shippedNotificationProviders,
  toIntegrationProvider,
  usesOf,
} from './catalogue.js';
import { gitlabProviderRegistration } from './providers/gitlab/index.js';
import { createJiraCloudRegistration } from './providers/jira-cloud/registration.js';
import { lokiProviderRegistration } from './providers/loki/index.js';
import { sentryProviderRegistration } from './providers/sentry/index.js';
import { slackProviderRegistration } from './providers/slack/index.js';
import { slackDmProviderRegistration } from './providers/slack-dm/index.js';
import { smtpProviderRegistration } from './providers/smtp/index.js';
import { telegramProviderRegistration } from './providers/telegram/index.js';
import type { AnyProviderRegistration } from './registry.js';

const INTEGRATION_ID = '0199aa11-2b3c-7d4e-8f90-000000000001' as Id;

const clock = { now: () => '2026-09-13T00:00:00.000Z' as `${string}T${string}` };

/**
 * One registration per shipped provider, with the smallest configuration each schema accepts.
 *
 * Every credential below is obviously fake (BD-002). They are here because several adapters refuse
 * to be constructed without one — GitLab answers *"the binding has no API token; set GITLAB_TOKEN
 * (TD-020)"* — which is standing rule 18 working, and is why this file cannot be written with empty
 * secrets.
 */
const BUILDABLE: readonly {
  readonly registration: AnyProviderRegistration;
  readonly config: Record<string, unknown>;
  readonly secrets: Record<string, string>;
}[] = [
  {
    registration: gitlabProviderRegistration,
    config: { base_url: 'https://gitlab.example.test' },
    secrets: { token: 'FAKE-gitlab-token-DO-NOT-USE' },
  },
  {
    registration: createJiraCloudRegistration({
      clock,
    }),
    config: { site_url: 'https://acme.atlassian.test', user_email: 'ops@example.test' },
    secrets: { api_token: 'FAKE-jira-api-token-DO-NOT-USE' },
  },
  {
    registration: lokiProviderRegistration,
    config: { base_url: 'https://loki.example.test:3100', auth_mode: 'none' },
    secrets: {},
  },
  {
    registration: sentryProviderRegistration,
    config: { organization: 'acme' },
    secrets: { auth_token: 'FAKE-sentry-auth-token-DO-NOT-USE' },
  },
  {
    registration: slackProviderRegistration,
    config: { channel: '#agentic', socket_mode: false },
    secrets: {
      bot_token: 'xoxb-FAKE-slack-bot-token',
      signing_secret: 'FAKE-slack-signing-secret',
    },
  },
  {
    registration: smtpProviderRegistration,
    config: {
      host: 'smtp.example.test',
      port: 587,
      tls: 'starttls',
      username: 'agentic@example.test',
      from_address: 'agentic@example.test',
    },
    secrets: { password: 'FAKE-smtp-password-DO-NOT-USE' },
  },
  {
    // S-31.3: a notification channel; nothing here calls it, so no request is ever made.
    registration: telegramProviderRegistration,
    config: { bot_username: 'acme_example_bot' },
    secrets: { bot_token: '123456:FAKE-telegram-bot-token-DO-NOT-USE' },
  },
  {
    // S-31.4: no field a person must fill in; `team_id` is the server's answer at save.
    registration: slackDmProviderRegistration,
    config: {},
    secrets: { bot_token: 'xoxb-FAKE-slack-dm-bot-token' },
  },
];

const providerDirectories = (): string[] =>
  readdirSync(fileURLToPath(new URL('./providers/', import.meta.url)), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

describe('the shipped provider catalogue', () => {
  it('names every provider directory on disk, and no others', () => {
    // The instrument first (standing rule 4): a sweep that found nothing would agree with an
    // empty catalogue.
    const directories = providerDirectories();
    expect(directories.length).toBeGreaterThan(4);
    expect(directories).toContain('gitlab');

    // Provider ids are the directory names — `jira-cloud`, `gitlab`, `slack`, `sentry`, `loki`.
    expect(SHIPPED_PROVIDERS.map((entry) => entry.id)).toEqual(directories);
  });

  it('splits the shipped providers into integrations and notification channels, nothing lost', () => {
    expect(shippedNotificationProviders().map((entry) => entry.id)).toContain('smtp');
    expect(shippedIntegrationProviders().some((entry) => entry.type === 'notification')).toBe(
      false,
    );
    expect(
      [...shippedIntegrationProviders(), ...shippedNotificationProviders()]
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(SHIPPED_PROVIDERS.map((entry) => entry.id));
  });

  it('finds a provider by id and refuses one it does not ship', () => {
    expect(findShippedProvider('gitlab')?.displayName).toContain('GitLab');
    expect(findShippedProvider('fake-git')).toBeUndefined();
    expect(findShippedProvider('')).toBeUndefined();
  });

  it('declares at least one credential field for every provider that has one', () => {
    // Not "every provider has secrets" — a provider could legitimately have none — but the four
    // that do must not silently lose the declaration, because the read API removes exactly these
    // keys from `integrations.config`.
    for (const entry of SHIPPED_PROVIDERS) {
      expect(
        entry.secretFields.every((field) => field.length > 0),
        entry.id,
      ).toBe(true);
      expect(new Set(entry.secretFields).size, entry.id).toBe(entry.secretFields.length);
    }
    expect(findShippedProvider('gitlab')?.secretFields).toContain('token');
    expect(findShippedProvider('jira-cloud')?.secretFields).toContain('api_token');
    expect(findShippedProvider('slack')?.secretFields).toContain('signing_secret');
  });

  it('ships the setup guide every entry points at', async () => {
    for (const entry of SHIPPED_PROVIDERS) {
      const guide = await readSetupGuide(entry);
      expect(guide.markdown.length, entry.id).toBeGreaterThan(200);
      expect(guide.title.length, entry.id).toBeGreaterThan(0);
      // The title comes from the file's own heading, not from the display name, whenever it has
      // one — every shipped guide does, so a fallback that silently took over would be invisible.
      expect(guide.markdown.startsWith(`# ${guide.title}`), entry.id).toBe(true);
    }
  });

  it('refuses a guide path that names no file, rather than answering with an empty one', async () => {
    await expect(
      readSetupGuide({
        ...(findShippedProvider('gitlab') as ProviderCatalogueEntry),
        id: 'nope',
        displayName: 'Nope',
        setupGuidePath: 'packages/integrations/src/providers/nope/setup-guide.md',
      }),
    ).rejects.toThrow();
  });

  it('declares inboundWebhook exactly as the built adapter answers it', () => {
    expect(BUILDABLE.map((candidate) => candidate.registration.id).sort()).toEqual(
      SHIPPED_PROVIDERS.map((entry) => entry.id),
    );

    const both = { declared: [] as string[], built: [] as string[] };
    for (const candidate of BUILDABLE) {
      const entry = findShippedProvider(candidate.registration.id);
      expect(entry, candidate.registration.id).toBeDefined();
      const port = candidate.registration.create({
        integrationId: INTEGRATION_ID,
        config: candidate.registration.configSchema.parse({
          ...candidate.config,
          ...candidate.secrets,
        }),
        secrets: candidate.secrets,
        redactor: noSecretsRedactor(),
      }) as object;
      if (entry?.inboundWebhook === true) {
        both.declared.push(candidate.registration.id);
      }
      if ('inbound' in port && (port as { inbound?: unknown }).inbound != null) {
        both.built.push(candidate.registration.id);
      }
    }

    // Both directions, and as *sets* rather than per-provider assertions, so the failure message
    // names which side is wrong (standing rule 42).
    expect(both.built.sort()).toEqual(both.declared.sort());
    // …and the check is live: a run where nobody has an inbound half would satisfy the equality.
    expect(both.built.length).toBeGreaterThan(0);
    expect(both.built.length).toBeLessThan(SHIPPED_PROVIDERS.length);
  });

  /**
   * BACKLOG 1610: the bindings screen says whether a binding can verify a webhook from these
   * fields, so each must be a credential the provider declares, and only a provider with an inbound
   * half may name any — a field a schema renamed would read every binding as poll-only.
   */
  it('names webhook secret fields only among the provider’s credentials, and only with an inbound half', () => {
    for (const entry of SHIPPED_PROVIDERS) {
      for (const field of entry.webhookSecretFields) {
        expect(entry.secretFields, `${entry.id}.${field}`).toContain(field);
      }
      if (!entry.inboundWebhook) {
        expect(entry.webhookSecretFields, entry.id).toEqual([]);
      }
    }
    expect(findShippedProvider('jira-cloud')?.webhookSecretFields).toEqual(['webhook_secret']);
    expect(findShippedProvider('gitlab')?.webhookSecretFields).toEqual([
      'webhook_secret_token',
      'webhook_signing_token',
    ]);
  });
});

/**
 * WP-73b, PROGRESS backlog 245: the defaults the create's host guard sweeps beside the body, read
 * off each provider's own schema — so Sentry's and Slack's defaulted `base_url` is judged at the
 * write. A required field (a credential, a required URL) has no default and is absent.
 */
describe('a provider’s published config defaults', () => {
  it('names Sentry’s and Slack’s default base_url, and no default for a required field', () => {
    expect(findShippedProvider('sentry')?.configDefaults).toMatchObject({
      base_url: 'https://sentry.io',
    });
    expect(findShippedProvider('slack')?.configDefaults).toMatchObject({
      base_url: 'https://slack.com/api',
    });
    // S-31.3: Telegram's API host is a default, so the save's host sweep judges it too.
    expect(findShippedProvider('telegram')?.configDefaults).toMatchObject({
      base_url: 'https://api.telegram.org',
    });
    expect(findShippedProvider('gitlab')?.configDefaults).not.toHaveProperty('base_url');
    expect(findShippedProvider('sentry')?.configDefaults).not.toHaveProperty('auth_token');
  });
});

/**
 * WP-100, PROGRESS backlog 328: what the create form renders and what the create parses with, both
 * read off the provider's own schema. The required fields are named per provider (standing rule
 * 10) so a sweep that found none would not pass by agreeing with itself.
 */
describe('a provider’s configuration fields and its account-config check', () => {
  const required = (id: string): string[] =>
    (findShippedProvider(id)?.configFields ?? [])
      .filter((field) => field.required)
      .map((field) => field.name);

  it('names each provider’s required non-credential fields', () => {
    expect(required('gitlab')).toEqual(['base_url']);
    expect(required('jira-cloud')).toEqual(['site_url', 'user_email']);
    expect(required('loki')).toEqual(['base_url']);
    expect(required('sentry')).toEqual(['organization']);
    expect(required('slack')).toEqual(['channel']);
    expect(required('smtp')).toEqual(['host', 'port', 'tls', 'username', 'from_address']);
    expect(required('telegram')).toEqual(['bot_username']);
  });

  it('lists the smtp channel’s optional reply_to as a string field, so the channel form shows it', () => {
    const smtp = SHIPPED_PROVIDERS.find((entry) => entry.id === 'smtp');
    expect(smtp?.configFields.find((field) => field.name === 'reply_to')).toEqual({
      name: 'reply_to',
      required: false,
      kind: 'string',
      choices: [],
    });
  });

  it('never lists a credential field as configuration', () => {
    for (const entry of SHIPPED_PROVIDERS) {
      const names = entry.configFields.map((field) => field.name);
      expect(
        names.filter((name) => entry.secretFields.includes(name)),
        entry.id,
      ).toEqual([]);
      // …and the field list is the rest of the schema, not a subset of it.
      expect(names.length, entry.id).toBeGreaterThan(entry.secretFields.length);
    }
  });

  it('refuses {} at every provider’s required path, and accepts the smallest valid document', () => {
    for (const candidate of BUILDABLE) {
      const entry = findShippedProvider(candidate.registration.id) as ProviderCatalogueEntry;
      expect(
        configIssuesOf(entry, {}).map((issue) => issue.path),
        entry.id,
      ).toEqual(required(entry.id));
      expect(configIssuesOf(entry, candidate.config as never), entry.id).toEqual([]);
    }
  });

  /**
   * WP-141 (TD-028 decision 13a): what every write of an integration's configuration reads — an
   * owner of `operator` is a static form, refused beside a minted integration; with `static` it passes.
   */
  it('refuses run_token_owner: operator on a GitLab integration that is not static', () => {
    const gitlab = findShippedProvider('gitlab') as ProviderCatalogueEntry;
    const base = { base_url: 'https://gitlab.example.test', run_token_owner: 'operator' };
    expect(configIssuesOf(gitlab, base).map((issue) => issue.path)).toEqual(['run_token_owner']);
    expect(
      configIssuesOf(gitlab, {
        ...base,
        run_credential: 'static',
        run_token_username: 'acme-owner',
        run_token_expires_at: '2026-12-01',
      }),
    ).toEqual([]);
    expect(
      configIssuesOf(gitlab, { ...base, run_token_owner: 'maintainer' }).map((issue) => issue.path),
      'an owner outside the two is the schema’s refusal',
    ).toEqual(['run_token_owner']);
  });

  it('names an undeclared key by its name and a wrong value by its path, never the value', () => {
    const gitlab = findShippedProvider('gitlab') as ProviderCatalogueEntry;
    // The operator guide's old example (backlog 328): `host` instead of `base_url`.
    const issues = configIssuesOf(gitlab, { host: 'https://gitlab.example.test' });
    expect(issues.map((issue) => issue.path).sort()).toEqual(['base_url', 'host']);
    const sentry = findShippedProvider('sentry') as ProviderCatalogueEntry;
    const slug = configIssuesOf(sentry, { organization: 'FAKE Secret Value 42' });
    expect(slug.map((issue) => issue.path)).toEqual(['organization']);
    expect(JSON.stringify(slug)).not.toContain('FAKE Secret Value 42');
    // The wizard e2e's old spelling (backlog 328): British `organisation` is not Sentry's key.
    expect(
      configIssuesOf(sentry, { organisation: 'acme' })
        .map((issue) => issue.path)
        .sort(),
    ).toEqual(['organisation', 'organization']);
  });

  it('judges a stored credential key as a credential, not as an undeclared key', () => {
    // A row written before the create refused credential keys loads today: the loader merges the
    // secrets over it. Calling it broken would send an operator to repair a working row.
    const sentry = findShippedProvider('sentry') as ProviderCatalogueEntry;
    expect(
      configIssuesOf(sentry, { organization: 'acme', auth_token: 'FAKE-token-DO-NOT-USE' }),
    ).toEqual([]);
  });

  it('publishes slack-dm’s team_id as server-owned, and as no account-only field (S-31.4)', () => {
    const dm = findShippedProvider('slack-dm') as ProviderCatalogueEntry;
    expect(dm.type).toBe('notification');
    expect(dm.serverOwnedFields).toEqual(['team_id']);
    expect(dm.secretFields).toEqual(['bot_token']);
    expect(dm.inboundWebhook).toBe(false);
    // Slack's host is fixed in the provider (TD-039 decision 3) and swept at the write.
    expect(dm.derivedEgressUrlsOf({})).toEqual(['https://slack.com/api']);
    expect(dm.configFields.map((field) => field.name)).not.toContain('base_url');
    // No other shipped provider declares a server-owned key.
    expect(
      SHIPPED_PROVIDERS.filter((entry) => entry.serverOwnedFields.length > 0).map(
        (entry) => entry.id,
      ),
    ).toEqual(['slack-dm']);
  });

  it('publishes the fields with their account-only flag', () => {
    const slack = toIntegrationProvider(findShippedProvider('slack') as ProviderCatalogueEntry);
    expect(slack.secret_fields).toContain('bot_token');
    expect(slack.config_fields.find((field) => field.name === 'socket_mode')).toEqual({
      name: 'socket_mode',
      required: false,
      account_only: true,
      kind: 'boolean',
      choices: [],
    });
    expect(slack.config_fields.find((field) => field.name === 'channel')).toEqual({
      name: 'channel',
      required: true,
      account_only: false,
      kind: 'string',
      choices: [],
    });
  });
});

/**
 * WP-114, PROGRESS backlog 332: the form's typed controls come from each field's declared type, read
 * off the provider's own schema. Named per field (standing rule 10), so a reader that answered
 * `string` for everything would fail here rather than agree with itself.
 */
describe('a configuration field’s declared kind', () => {
  const kindOf = (provider: string, field: string) =>
    findShippedProvider(provider)?.configFields.find((entry) => entry.name === field);

  it('reads the type under the default, optional and nullable wrappers', () => {
    expect(kindOf('jira-cloud', 'poll_enabled')).toMatchObject({ kind: 'boolean', choices: [] });
    expect(kindOf('jira-cloud', 'project_keys')).toMatchObject({ kind: 'string_list' });
    expect(kindOf('jira-cloud', 'pickup_label')).toMatchObject({ kind: 'string' });
    expect(kindOf('jira-cloud', 'site_url')).toMatchObject({ kind: 'string', required: true });
    expect(kindOf('gitlab', 'project')).toMatchObject({ kind: 'string', required: false });
    expect(kindOf('gitlab', 'request_timeout_ms')).toMatchObject({ kind: 'integer' });
    expect(kindOf('slack', 'team_id')).toMatchObject({ kind: 'string', required: false });
  });

  it('lists a choice’s values in the schema’s order, numbers as numbers', () => {
    expect(kindOf('gitlab', 'read_access_level')).toMatchObject({
      kind: 'choice',
      choices: [10, 15, 20, 25, 30, 40, 50],
    });
    expect(kindOf('loki', 'auth_mode')).toMatchObject({
      kind: 'choice',
      choices: ['none', 'bearer', 'basic'],
    });
  });

  it('names every shipped field, so a new shape is noticed here rather than rendered as text', () => {
    /**
     * The fields that are `other` **on purpose**, each with its reason. WP-172: Jira's `lifecycle`
     * is a block (`ticketLifecycleSchema`), written by the lifecycle's own setup surface and
     * validated against the tracker's statuses (TD-029 decision 1); a generic form leaves it to the
     * `PATCH`, which is what `other` means.
     */
    const DELIBERATELY_OTHER: Readonly<Record<string, readonly string[]>> = {
      'jira-cloud': ['lifecycle'],
    };
    for (const entry of SHIPPED_PROVIDERS) {
      expect(
        entry.configFields.filter((field) => field.kind === 'other').map((field) => field.name),
        entry.id,
      ).toEqual(DELIBERATELY_OTHER[entry.id] ?? []);
    }
  });

  it('answers `other` for a shape it does not name, and `number` for a non-integer', () => {
    expect(fieldKindOf(z.record(z.string(), z.string()))).toEqual({ kind: 'other', choices: [] });
    expect(fieldKindOf(z.array(z.int()))).toEqual({ kind: 'other', choices: [] });
    expect(fieldKindOf(z.union([z.literal('a'), z.string()]))).toEqual({
      kind: 'other',
      choices: [],
    });
    expect(fieldKindOf(z.number().optional())).toEqual({ kind: 'number', choices: [] });
  });
});

describe('what a project uses a provider for (S-25.3)', () => {
  const entry = (id: string): ProviderCatalogueEntry =>
    findShippedProvider(id) as ProviderCatalogueEntry;

  it('declares a use for every shipped integration provider, only over its non-credential fields', () => {
    // A notification channel belongs to no project, so it names no use (TD-039 decision 1).
    for (const provider of shippedNotificationProviders()) {
      expect(provider.usageFields, provider.id).toEqual([]);
    }
    for (const provider of shippedIntegrationProviders()) {
      expect(provider.usageFields.length, provider.id).toBeGreaterThan(0);
      const configuration = new Set(provider.configFields.map((field) => field.name));
      for (const usage of provider.usageFields) {
        expect(configuration.has(usage.field), `${provider.id}.${usage.field}`).toBe(true);
        expect(provider.secretFields.includes(usage.field), usage.field).toBe(false);
        if (usage.unless !== undefined) {
          expect(configuration.has(usage.unless), `${provider.id}.${usage.unless}`).toBe(true);
        }
      }
    }
  });

  it('names Jira’s project keys and its default label, the status winning over the label', () => {
    const jira = entry('jira-cloud');
    expect(usesOf(jira, { project_keys: ['AUT', 'OPS'] })).toEqual([
      { label: 'Tickets from', value: 'AUT, OPS' },
      // Nobody wrote it: the schema's default is what the loader would read.
      { label: 'Picked up with label', value: 'agentic' },
    ]);
    expect(usesOf(jira, { project_keys: ['AUT'], pickup_status: 'Ready for agent' })).toEqual([
      { label: 'Tickets from', value: 'AUT' },
      { label: 'Picked up at status', value: 'Ready for agent' },
    ]);
    // An empty list and an empty string are not a use.
    expect(usesOf(jira, { project_keys: [], pickup_label: '' })).toEqual([]);
  });

  it('names GitLab’s repository and Slack’s channels, and nothing for an unknown provider', () => {
    expect(
      usesOf(entry('gitlab'), { base_url: 'https://gitlab.example.test', project: 'acme/api' }),
    ).toEqual([{ label: 'Repository', value: 'acme/api' }]);
    expect(usesOf(entry('slack'), { channel: '#agentic', digest_channel: null })).toEqual([
      { label: 'Channel', value: '#agentic' },
    ]);
    expect(usesOf(undefined, { project: 'acme/api' })).toEqual([]);
  });

  it('never reads a credential field, whatever the declaration says', () => {
    const gitlab = entry('gitlab');
    const planted = 'glpat-FAKE-s253-token-in-a-usage-field';
    const lying: ProviderCatalogueEntry = {
      ...gitlab,
      usageFields: [{ field: 'token', label: 'Token' }, ...gitlab.usageFields],
    };
    const uses = usesOf(lying, { token: planted, project: 'acme/api' });
    expect(JSON.stringify(uses)).not.toContain(planted);
    expect(uses).toEqual([{ label: 'Repository', value: 'acme/api' }]);
  });
});
