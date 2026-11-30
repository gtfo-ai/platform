/**
 * The `slack-dm` save check and the chat accounts' workspaces asked at send (S-31.4, acceptance 2;
 * S-31.5's `recipientScopeRefusal`) — over memory readers and a Slack that names the workspace of each bearer token, through a
 * real executor. The database half is `test/integration/server/notification-slack-dm.integration.test.ts`.
 *
 * Every refusing branch is driven: a mismatch (`409 slack_workspace_mismatch`), a chat account with
 * no bot token and one whose token Slack refuses (`409 slack_workspace_unverified`, fail closed), an
 * undeclared host (`403 integration_host_not_permitted`), and an account that cannot be asked at send.
 */
import {
  createIntegrationActionExecutor,
  createIntegrationEgressPolicy,
  createMemoryAuditLog,
  createVirtualTimer,
  noSecretsRedactor,
} from '@platform/application';
import { fixedClock } from '@platform/domain';
import { createSlackDmRegistration, type SlackFetch } from '@platform/integrations';
import { describe, expect, it } from 'vitest';
import { HttpError } from './errors.js';
import {
  createNotificationChannelChecks,
  createSlackAccountWorkspaces,
  type SlackChatAccount,
} from './notification-channel-checks.js';

const CHANNEL = '00000000-0000-4000-8000-0000003142c1';
const ACCOUNT = '00000000-0000-4000-8000-0000003142a1';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000003142a2';
/** Obviously fake (BD-002), shaped past Slack's token pattern (standing rule 93). */
const DM_TOKEN = 'xoxb-FAKE-s314-check-dm-token-000000000';
const ACCOUNT_TOKEN = 'xoxb-FAKE-s314-check-account-token-0000';

const slack =
  (teams: Readonly<Record<string, string>>): SlackFetch =>
  async (_url, init) => {
    const token = (init.headers.authorization ?? '').replace(/^Bearer /, '');
    const team = teams[token];
    return new Response(
      JSON.stringify(
        team === undefined
          ? { ok: false, error: 'invalid_auth' }
          : { ok: true, url: 'https://x.slack.com/', team_id: team, user_id: 'U0FAKEBOT01' },
      ),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

const compose = (input: {
  readonly teams: Readonly<Record<string, string>>;
  readonly accounts?: readonly SlackChatAccount[];
  readonly hosts?: readonly string[];
}) => {
  const audit = createMemoryAuditLog();
  const fetch = slack(input.teams);
  const executor = createIntegrationActionExecutor({
    egress: createIntegrationEgressPolicy(input.hosts ?? ['slack.com']),
    auditLog: audit,
    redactor: noSecretsRedactor(),
    timer: createVirtualTimer({ autoAdvance: true }),
    clock: fixedClock('2026-11-30T10:00:00.000Z', 0),
  });
  const checks = createNotificationChannelChecks({
    readers: {
      slackChatAccounts: async () =>
        input.accounts ?? [
          {
            id: ACCOUNT,
            baseUrl: 'https://slack.com/api',
            secrets: { bot_token: ACCOUNT_TOKEN, signing_secret: 'FAKE-s314-signing-secret-000' },
          },
        ],
    },
    executor,
    platformRedactor: noSecretsRedactor(),
    slackDm: createSlackDmRegistration({ fetch }),
    slackFetch: fetch,
  });
  const check = checks.saveChecks['slack-dm'];
  if (check === undefined) {
    throw new Error('slack-dm has no save check');
  }
  const workspaces = createSlackAccountWorkspaces({
    readers: {
      slackChatAccounts: async () =>
        input.accounts ?? [
          { id: ACCOUNT, baseUrl: 'https://slack.com/api', secrets: { bot_token: ACCOUNT_TOKEN } },
        ],
    },
    executor,
    platformRedactor: noSecretsRedactor(),
    slackFetch: fetch,
  });
  const run = () =>
    check.check({ channelId: CHANNEL, config: {}, secrets: { bot_token: DM_TOKEN } }).then(
      (answer) => ({ answer, error: null }),
      (error: unknown) => ({ answer: null, error }),
    );
  return { audit, check, run, workspaces };
};

const refusal = (error: unknown): string => {
  expect(error).toBeInstanceOf(HttpError);
  return `${(error as HttpError).statusCode} ${(error as HttpError).code}`;
};

describe('the slack-dm save check', () => {
  it('re-runs on the bot token only', () => {
    expect(compose({ teams: {} }).check.triggers).toEqual(['bot_token']);
  });

  it('answers the channel’s team_id when the chat account is in the same workspace', async () => {
    const { audit, run } = compose({
      teams: { [DM_TOKEN]: 'T0FAKETEAMA', [ACCOUNT_TOKEN]: 'T0FAKETEAMA' },
    });
    expect(await run()).toEqual({ answer: { team_id: 'T0FAKETEAMA' }, error: null });
    expect(audit.entries.map((entry) => entry.integrationId)).toEqual([CHANNEL, ACCOUNT]);
  });

  it('is 409 slack_workspace_mismatch naming both workspaces, never a token', async () => {
    const { run } = compose({
      teams: { [DM_TOKEN]: 'T0FAKETEAMB', [ACCOUNT_TOKEN]: 'T0FAKETEAMA' },
    });
    const { error } = await run();
    expect(refusal(error)).toBe('409 slack_workspace_mismatch');
    expect((error as HttpError).details?.map((detail) => detail.message)).toEqual([
      'T0FAKETEAMB',
      'T0FAKETEAMA',
    ]);
    expect((error as Error).message).not.toContain(DM_TOKEN);
  });

  it('fails closed on a chat account with no bot token, before calling Slack', async () => {
    const { audit, run } = compose({
      teams: { [DM_TOKEN]: 'T0FAKETEAMA' },
      accounts: [{ id: ACCOUNT, baseUrl: 'https://slack.com/api', secrets: {} }],
    });
    expect(refusal((await run()).error)).toBe('409 slack_workspace_unverified');
    expect(audit.entries).toEqual([]);
  });

  it('fails closed when Slack refuses the chat account’s token, redacted', async () => {
    const { run } = compose({ teams: { [DM_TOKEN]: 'T0FAKETEAMA' } });
    const { error } = await run();
    expect(refusal(error)).toBe('409 slack_workspace_unverified');
    expect((error as Error).message).not.toContain(ACCOUNT_TOKEN);
  });

  it('is 409 slack_workspace_unverified when Slack refuses the pasted token', async () => {
    const { run } = compose({ teams: { [ACCOUNT_TOKEN]: 'T0FAKETEAMA' } });
    const { error } = await run();
    expect(refusal(error)).toBe('409 slack_workspace_unverified');
    expect((error as Error).message).not.toContain(DM_TOKEN);
  });

  it('is 403 integration_host_not_permitted when slack.com is not declared', async () => {
    const { audit, run } = compose({
      teams: { [DM_TOKEN]: 'T0FAKETEAMA', [ACCOUNT_TOKEN]: 'T0FAKETEAMA' },
      hosts: ['mail.example.test'],
    });
    expect(refusal((await run()).error)).toBe('403 integration_host_not_permitted');
    expect(audit.entries).toEqual([]);
  });

  it('stores the channel’s own workspace when the organisation has no Slack chat account', async () => {
    const { run } = compose({ teams: { [DM_TOKEN]: 'T0FAKETEAMC' }, accounts: [] });
    expect(await run()).toEqual({ answer: { team_id: 'T0FAKETEAMC' }, error: null });
  });
});

describe('the Slack chat accounts’ workspaces, asked at send (recipientScopeRefusal’s input)', () => {
  it('answers each live account’s team_id, through the executor keyed by the account', async () => {
    const { audit, workspaces } = compose({ teams: { [ACCOUNT_TOKEN]: 'T0FAKETEAMA' } });
    expect(await workspaces()).toEqual([{ accountId: ACCOUNT, teamId: 'T0FAKETEAMA' }]);
    expect(audit.entries.map((entry) => `${entry.integrationId}:${entry.action}`)).toEqual([
      `${ACCOUNT}:workspace_check`,
    ]);
  });

  it('answers null — a refusal downstream — for an account with no token or one Slack refuses', async () => {
    const { workspaces } = compose({
      teams: {},
      accounts: [
        { id: ACCOUNT, baseUrl: 'https://slack.com/api', secrets: {} },
        {
          id: OTHER_ACCOUNT,
          baseUrl: 'https://slack.com/api',
          secrets: { bot_token: ACCOUNT_TOKEN },
        },
      ],
    });
    expect(await workspaces()).toEqual([
      { accountId: ACCOUNT, teamId: null },
      { accountId: OTHER_ACCOUNT, teamId: null },
    ]);
  });
});
