/**
 * Every shipped provider's config URL, held to the scheme obligation (WP-51, backlog 48).
 *
 * The scope is **the provider directories on disk**, not a list maintained here (standing rule 7):
 * a sixth provider fails this file the moment its directory exists, and cannot be excused by
 * nobody remembering to add it. That is the same derivation `delivery-key-redaction.test.ts` and
 * `fixture-provenance.contract.test.ts` use, and it is the reason those two caught defects a
 * hand-written list had walked past.
 *
 * `config-url.ts` carries the obligation itself and what it can and cannot prove.
 */
import { readdirSync } from 'node:fs';
import {
  gitlabConfigSchema,
  jiraCloudConfigSchema,
  lokiConfigSchema,
  NOT_HTTP_PROVIDERS,
  sentryConfigSchema,
  slackConfigSchema,
  slackDmConfigSchema,
  smtpConfigSchema,
  telegramConfigSchema,
} from '@platform/integrations';
import { describe, expect, it } from 'vitest';
import {
  type ConfigUrlCase,
  describeConfigUrlContract,
} from '../support/integrations/config-url.js';

const PROVIDER_ROOT = new URL('../../../packages/integrations/src/providers/', import.meta.url);

const PROVIDER_DIRECTORIES: readonly string[] = readdirSync(PROVIDER_ROOT, {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

/**
 * One case per provider directory, keyed by the directory name.
 *
 * The keys are compared with the disk in both directions below, so this is a list of *recipes* and
 * not a list of providers: a missing recipe is a failure rather than a silent exclusion.
 */
/**
 * Providers whose configuration holds **no** URL, each with the reason — so there is no URL field to
 * hold to the scheme obligation, and the case below asserts the schema refuses one rather than
 * skipping the provider silently.
 */
const NO_CONFIG_URL: Readonly<
  Record<
    string,
    {
      readonly schema: { safeParse(value: unknown): { success: boolean } };
      readonly valid: Record<string, unknown>;
      readonly reason: string;
    }
  >
> = {
  'slack-dm': {
    schema: slackDmConfigSchema,
    valid: { team_id: 'T0FAKETEAM1' },
    reason:
      'Slack’s API root is fixed in the provider and not settable (TD-039 decision 3); only the registration factory takes another, which no request reaches',
  },
};

const CASES: Readonly<Record<string, ConfigUrlCase>> = {
  gitlab: {
    provider: 'gitlab',
    schema: gitlabConfigSchema,
    urlField: 'base_url',
    valid: { base_url: 'https://gitlab.example.test', project: 'acme/api' },
  },
  'jira-cloud': {
    provider: 'jira-cloud',
    schema: jiraCloudConfigSchema,
    urlField: 'site_url',
    valid: {
      site_url: 'https://acme-example.atlassian.net',
      user_email: 'bot@example.test',
      api_token: 'FAKE-jira-api-token-0123456789',
    },
  },
  loki: {
    provider: 'loki',
    schema: lokiConfigSchema,
    urlField: 'base_url',
    valid: { base_url: 'https://loki.example.test:3100', auth_mode: 'none' },
  },
  sentry: {
    provider: 'sentry',
    schema: sentryConfigSchema,
    urlField: 'base_url',
    valid: { base_url: 'https://sentry.io', organization: 'acme-example' },
  },
  slack: {
    provider: 'slack',
    schema: slackConfigSchema,
    urlField: 'base_url',
    valid: { base_url: 'https://slack.com/api', channel: '#agentic' },
  },
  telegram: {
    provider: 'telegram',
    schema: telegramConfigSchema,
    urlField: 'base_url',
    valid: {
      base_url: 'https://api.telegram.org',
      bot_username: 'acme_example_bot',
      bot_token: '123456:FAKE-telegram-bot-token-DO-NOT-USE',
    },
  },
};

describe('provider config URLs', () => {
  it('has a case for every provider directory on disk, and no case for a directory that is gone', () => {
    // TD-039 decision 7: a provider that makes no HTTP request has no config URL — `smtp` names a
    // bare host (`not-http.ts`, closed to `smtp` alone).
    // S-31.4: a provider whose URL is fixed in its registration names none (`NO_CONFIG_URL`).
    expect([...Object.keys(CASES), ...Object.keys(NO_CONFIG_URL)].sort()).toEqual(
      PROVIDER_DIRECTORIES.filter((provider) => !NOT_HTTP_PROVIDERS.has(provider)),
    );
  });

  it('holds smtp to a bare host instead: no scheme, no URL, no port is accepted', () => {
    expect([...NOT_HTTP_PROVIDERS.keys()]).toEqual(['smtp']);
    const valid = {
      host: 'smtp.example.test',
      port: 587,
      tls: 'starttls',
      username: 'agentic@example.test',
      from_address: 'agentic@example.test',
      password: 'FAKE-smtp-password-0123456789',
    };
    expect(smtpConfigSchema.safeParse(valid).success).toBe(true);
    for (const host of [
      'https://smtp.example.test',
      'javascript:alert(1)',
      'smtp.example.test:25',
      'user@smtp.example.test',
    ]) {
      expect(smtpConfigSchema.safeParse({ ...valid, host }).success, host).toBe(false);
    }
  });

  it('finds provider directories at all, so an empty scope cannot pass', () => {
    // Standing rule 4: a suite that discovered nothing would report every rule satisfied.
    expect(PROVIDER_DIRECTORIES.length).toBeGreaterThanOrEqual(5);
  });

  for (const provider of PROVIDER_DIRECTORIES.filter((p) => !NOT_HTTP_PROVIDERS.has(p))) {
    describe(provider, () => {
      const testCase = CASES[provider];
      const noUrl = NO_CONFIG_URL[provider];
      if (testCase === undefined && noUrl !== undefined) {
        it('holds no URL in its configuration, and refuses one', () => {
          expect(noUrl.schema.safeParse(noUrl.valid).success, 'the control document parses').toBe(
            true,
          );
          for (const field of ['base_url', 'site_url', 'url']) {
            expect(
              noUrl.schema.safeParse({ ...noUrl.valid, [field]: 'https://elsewhere.example.test' })
                .success,
              `${field} is not a key of this strict schema`,
            ).toBe(false);
          }
        });
        return;
      }
      if (testCase === undefined) {
        it('has a config-URL case', () => {
          expect.unreachable(`no ConfigUrlCase for provider directory "${provider}"`);
        });
        return;
      }
      describeConfigUrlContract(testCase);
    });
  }
});
