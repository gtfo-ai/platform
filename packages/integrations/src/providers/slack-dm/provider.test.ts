/**
 * The `slack-dm` channel's own rules at the unit tier (S-31.4, TD-039 decisions 4 and 6):
 *
 * - the wire text is redacted, escaped and at most 4000 characters — both sides of the bound, and a
 *   cut that the escape forces never splits an entity and is marked;
 * - the same-workspace check answers the channel's `team_id` when every Slack chat account agrees,
 *   refuses a mismatch, and fails closed when an account cannot be asked — each `auth.test` one
 *   executor call keyed by its own integration.
 */
import {
  allowAnyIntegrationHost,
  bindingSecretRedactor,
  createIntegrationActionExecutor,
  createMemoryAuditLog,
  createVirtualTimer,
  IntegrationError,
  noSecretsRedactor,
} from '@platform/application';
import { fixedClock } from '@platform/domain';
import { describe, expect, it } from 'vitest';
import type { SlackFetch } from '../slack/http.js';
import { createSlackDmRegistration } from './index.js';
import {
  SLACK_DM_CUT_MARK,
  SLACK_DM_MAX_BODY_CHARS,
  SLACK_DM_MAX_CHARS,
  slackDmText,
} from './provider.js';
import {
  SlackWorkspaceMismatchError,
  slackAccountWorkspace,
  verifySlackDmWorkspace,
} from './workspace.js';

const CHANNEL = '00000000-0000-4000-8000-0000003141c1';
const ACCOUNT = '00000000-0000-4000-8000-0000003141a1';
/** Obviously fake (BD-002), shaped past Slack's token pattern (standing rule 93). */
const TOKEN = 'xoxb-FAKE-s314-unit-bot-token-0000000000';
const ACCOUNT_TOKEN = 'xoxb-FAKE-s314-unit-account-token-000000';

describe('slackDmText', () => {
  const subject = 'Your task needs you';

  it('puts the subject, a blank line and the body on the wire, escaped', () => {
    expect(
      slackDmText(
        { recipient: 'U0FAKE1', subject, text: '<!channel> & <@U0OTHER1> *x*' },
        noSecretsRedactor(),
      ),
    ).toBe('Your task needs you\n\n&lt;!channel&gt; &amp; &lt;@U0OTHER1&gt; *x*');
  });

  it('sends the longest accepted body whole, at the bound and never past it', () => {
    const longest = 'x'.repeat(SLACK_DM_MAX_BODY_CHARS);
    const text = slackDmText(
      { recipient: 'U0FAKE1', subject: 's'.repeat(160), text: longest },
      noSecretsRedactor(),
    );
    expect(text.length).toBe(SLACK_DM_MAX_CHARS);
    expect(text.endsWith(SLACK_DM_CUT_MARK)).toBe(false);
  });

  it('cuts a body the escape lengthened past 4000, marked, never inside an entity', () => {
    // 3838 `&` become 19190 characters on the wire.
    const text = slackDmText(
      { recipient: 'U0FAKE1', subject, text: '&'.repeat(SLACK_DM_MAX_BODY_CHARS) },
      noSecretsRedactor(),
    );
    expect(text.length).toBeLessThanOrEqual(SLACK_DM_MAX_CHARS);
    expect(text.endsWith(SLACK_DM_CUT_MARK)).toBe(true);
    const body = text.slice(0, -SLACK_DM_CUT_MARK.length);
    // Every `&` that is left opens a whole `&amp;`.
    expect(body.replaceAll('&amp;', '').includes('&')).toBe(false);
  });

  it('redacts a planted credential before it escapes or cuts', () => {
    const text = slackDmText(
      { recipient: 'U0FAKE1', subject, text: `token ${TOKEN} & more` },
      bindingSecretRedactor([{ name: 'slack-dm:bot_token', value: TOKEN }]),
    );
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(TOKEN.slice(0, 20));
    expect(text).toContain('[REDACTED:integration:');
  });
});

/** `auth.test` answered by token: each token names its workspace, an unknown one is refused. */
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

const compose = (teams: Readonly<Record<string, string>>) => {
  const audit = createMemoryAuditLog();
  const executor = createIntegrationActionExecutor({
    egress: allowAnyIntegrationHost(),
    auditLog: audit,
    redactor: noSecretsRedactor(),
    timer: createVirtualTimer({ autoAdvance: true }),
    clock: fixedClock('2026-11-30T10:00:00.000Z', 0),
  });
  const fetch = slack(teams);
  const channel = createSlackDmRegistration({ fetch }).create({
    integrationId: CHANNEL as never,
    config: { request_timeout_ms: 0 },
    secrets: { bot_token: TOKEN },
    redactor: noSecretsRedactor(),
  });
  const account = slackAccountWorkspace({
    ref: {
      integrationId: ACCOUNT as never,
      provider: 'slack',
      type: 'communication',
      host: 'slack.com',
    },
    baseUrl: 'https://slack.com/api',
    botToken: ACCOUNT_TOKEN,
    redactor: bindingSecretRedactor([{ name: 'slack:bot_token', value: ACCOUNT_TOKEN }]),
    fetchImpl: fetch,
    timeoutMs: 0,
  });
  const verify = (accounts = [account]) =>
    verifySlackDmWorkspace({
      executor,
      channel,
      redactor: bindingSecretRedactor([{ name: 'slack-dm:bot_token', value: TOKEN }]),
      accounts,
    });
  return { audit, verify };
};

describe('verifySlackDmWorkspace', () => {
  it('answers the channel’s team_id when the chat account is in the same workspace', async () => {
    const { audit, verify } = compose({ [TOKEN]: 'T0FAKETEAMA', [ACCOUNT_TOKEN]: 'T0FAKETEAMA' });
    expect(await verify()).toBe('T0FAKETEAMA');
    // One read each, keyed by its own integration — never the account's call on the channel's row.
    expect(
      audit.entries.map((entry) => `${entry.integrationId}:${entry.action}:${entry.status}`),
    ).toEqual([`${CHANNEL}:workspace_check:ok`, `${ACCOUNT}:workspace_check:ok`]);
  });

  it('refuses a channel in another workspace, naming both', async () => {
    const { verify } = compose({ [TOKEN]: 'T0FAKETEAMB', [ACCOUNT_TOKEN]: 'T0FAKETEAMA' });
    const error = await verify().then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(SlackWorkspaceMismatchError);
    expect((error as SlackWorkspaceMismatchError).channelTeamId).toBe('T0FAKETEAMB');
    expect((error as SlackWorkspaceMismatchError).accountTeamId).toBe('T0FAKETEAMA');
  });

  it('fails closed when the chat account cannot be asked', async () => {
    const { verify } = compose({ [TOKEN]: 'T0FAKETEAMA' });
    const error = await verify().then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(IntegrationError);
    expect((error as IntegrationError).code).toBe('unauthorised');
    expect((error as Error).message).not.toContain(ACCOUNT_TOKEN);
  });

  it('stores the channel’s own workspace when the organisation has no Slack chat account', async () => {
    const { audit, verify } = compose({ [TOKEN]: 'T0FAKETEAMA' });
    expect(await verify([])).toBe('T0FAKETEAMA');
    expect(audit.entries).toHaveLength(1);
  });
});

describe('recipientScopeRefusal — the send-time workspace re-check (S-31.5, required)', () => {
  const channel = (
    teamId: string | null,
    accountWorkspaces?: () => Promise<readonly { accountId: string; teamId: string | null }[]>,
  ) =>
    createSlackDmRegistration(accountWorkspaces === undefined ? {} : { accountWorkspaces }).create({
      integrationId: CHANNEL as never,
      config: { team_id: teamId, request_timeout_ms: 0 },
      secrets: { bot_token: TOKEN },
      redactor: noSecretsRedactor(),
    });

  it('answers null while every Slack chat account is in the saved workspace', async () => {
    expect(
      await channel('T0FAKETEAMA', async () => [
        { accountId: ACCOUNT, teamId: 'T0FAKETEAMA' },
      ]).recipientScopeRefusal(),
    ).toBeNull();
  });

  it('answers null with no Slack chat account: the save stored the token’s own workspace', async () => {
    expect(await channel('T0FAKETEAMA', async () => []).recipientScopeRefusal()).toBeNull();
  });

  it('refuses when a chat account is now in another workspace', async () => {
    expect(
      await channel('T0FAKETEAMA', async () => [
        { accountId: ACCOUNT, teamId: 'T0FAKETEAMB' },
      ]).recipientScopeRefusal(),
    ).toBe('workspace_mismatch');
  });

  it('fails closed: an unreadable account, a throwing reader, no saved workspace, no reader', async () => {
    expect(
      await channel('T0FAKETEAMA', async () => [
        { accountId: ACCOUNT, teamId: null },
      ]).recipientScopeRefusal(),
    ).toBe('workspace_mismatch');
    expect(
      await channel('T0FAKETEAMA', async () => {
        throw new Error('the database is down');
      }).recipientScopeRefusal(),
    ).toBe('workspace_mismatch');
    expect(
      await channel(null, async () => [
        { accountId: ACCOUNT, teamId: 'T0FAKETEAMA' },
      ]).recipientScopeRefusal(),
    ).toBe('workspace_mismatch');
    expect(await channel('T0FAKETEAMA').recipientScopeRefusal()).toBe('workspace_mismatch');
  });

  it('declares the administrator’s Send test a DM to themselves', () => {
    expect(channel('T0FAKETEAMA').capabilities().adminTest).toBe('send_to_self');
  });
});
