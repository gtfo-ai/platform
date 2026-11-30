/**
 * The `slack-dm` notification channel against its documented fixtures (S-31.4, technical/10
 * contract tier): the shared `NotificationChannelPort` contract, and what this channel adds — the
 * request it puts on the wire, the workspace it answers, and what an unreachable person or an app's
 * missing scope becomes.
 *
 * The replay answers from `test/fixtures/http/slack-dm/*.json` only, by path and by the request's
 * `channel` (or, for `auth.test`, by which bearer token it carried), so an unmatched request is a
 * loud failure and every fixture must be served at least once (`afterAll`).
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { noSecretsRedactor } from '@platform/application';
import {
  createSlackDmRegistration,
  SLACK_DM_MAX_BODY_CHARS,
  type SlackDmChannel,
} from '@platform/integrations';
import { describe, expect, it } from 'vitest';
import { runNotificationChannelContract } from '../support/integrations/notification-channel-contract-suite.js';
import { expectIntegrationError } from '../support/integrations/shared.js';

const FIXTURES = new URL('../../fixtures/http/slack-dm/', import.meta.url);
const BASE_URL = 'https://slack.example.test/api';
/** Obviously fake (BD-002), shaped past Slack's token pattern (standing rule 93). */
const ACCEPTED_TOKEN = 'xoxb-FAKE-s314-accepted-bot-token-000000';
const REFUSED_TOKEN = 'xoxb-FAKE-s314-refused-bot-token-0000000';
const INTEGRATION_ID = '00000000-0000-4000-8000-0000003140c1';

interface Interaction {
  readonly path: string;
  readonly match?: Readonly<Record<string, string>>;
  readonly status: number;
  readonly body: unknown;
}

const interactions: readonly (Interaction & { readonly label: string })[] = readdirSync(
  fileURLToPath(FIXTURES),
)
  .filter((name) => name.endsWith('.json'))
  .sort()
  .flatMap((name) =>
    (
      JSON.parse(readFileSync(fileURLToPath(new URL(name, FIXTURES)), 'utf8')) as {
        interactions: Interaction[];
      }
    ).interactions.map((interaction, index) => ({ ...interaction, label: `${name}#${index}` })),
  );

const served = new Set<string>();
const sent: { readonly path: string; readonly body: Record<string, unknown> }[] = [];

const tokenWord = (authorization: string | undefined): string =>
  authorization === `Bearer ${ACCEPTED_TOKEN}`
    ? 'accepted'
    : authorization === `Bearer ${REFUSED_TOKEN}`
      ? 'refused'
      : 'unknown';

const replay = async (
  url: string,
  init: { headers: Record<string, string>; body?: string },
): Promise<Response> => {
  const path = url.slice(BASE_URL.length);
  const body: Record<string, unknown> =
    init.headers['content-type']?.startsWith('application/json') === true
      ? (JSON.parse(init.body ?? '{}') as Record<string, unknown>)
      : Object.fromEntries(new URLSearchParams(init.body ?? ''));
  sent.push({ path, body });
  const keyed: Record<string, unknown> = { ...body, token: tokenWord(init.headers.authorization) };
  const found = interactions.find(
    (interaction) =>
      interaction.path === path &&
      Object.entries(interaction.match ?? {}).every(([key, value]) => String(keyed[key]) === value),
  );
  if (found === undefined) {
    throw new Error(`slack-dm replay: no fixture answers ${path} ${JSON.stringify(keyed)}`);
  }
  served.add(found.label);
  return new Response(JSON.stringify(found.body), {
    status: found.status,
    headers: { 'content-type': 'application/json' },
  });
};

const build = (token: string, teamId: string | null = 'T0FAKETEAM1'): SlackDmChannel =>
  createSlackDmRegistration({ baseUrl: BASE_URL, fetch: replay }).create({
    integrationId: INTEGRATION_ID as never,
    config: { team_id: teamId, request_timeout_ms: 0 },
    secrets: { bot_token: token },
    redactor: noSecretsRedactor(),
  });

runNotificationChannelContract({
  name: 'slack-dm (documented fixtures)',
  create: async () => ({
    port: build(ACCEPTED_TOKEN),
    recipient: 'U0FAKEPERSON1',
    unreachableRecipient: 'U0FAKEGONE01',
    refusedPort: build(REFUSED_TOKEN),
    credential: REFUSED_TOKEN,
  }),
});

describe('slack-dm on the wire', () => {
  const lastPost = () => {
    const posts = sent.filter((request) => request.path === '/chat.postMessage');
    return posts[posts.length - 1]?.body ?? {};
  };

  it('posts plain text to the user id, with Slack markup and unfurling off', async () => {
    const receipt = await build(ACCEPTED_TOKEN).send({
      recipient: 'U0FAKEPERSON1',
      subject: 'Your task needs you',
      text: 'PROJ-1 *bold* <!channel> & more\nhttps://agentic.example.test/tasks/1',
    });
    expect(receipt).toEqual({ message_id: '1790000000.000100' });
    const body = lastPost();
    expect(body.channel).toBe('U0FAKEPERSON1');
    expect(body.mrkdwn).toBe(false);
    expect(body.unfurl_links).toBe(false);
    expect(body.unfurl_media).toBe(false);
    // No mention parsing asked for, and no markup that could fire one.
    expect(body).not.toHaveProperty('link_names');
    expect(body).not.toHaveProperty('blocks');
    expect(body.text).toBe(
      'Your task needs you\n\nPROJ-1 *bold* &lt;!channel&gt; &amp; more\nhttps://agentic.example.test/tasks/1',
    );
  });

  it('answers the workspace its token is in', async () => {
    expect(await build(ACCEPTED_TOKEN).workspace()).toEqual({
      teamId: 'T0FAKETEAM1',
      team: 'Agentic Fake Workspace',
    });
  });

  it('reports a probe against the stored workspace when the token moved elsewhere', async () => {
    const probe = await build(ACCEPTED_TOKEN, 'T0OTHERTEAM').testConnection();
    expect(probe.ok).toBe(false);
    expect(probe.detail).toContain('T0FAKETEAM1');
    expect(probe.detail).toContain('T0OTHERTEAM');
  });

  it('is forbidden for a person the app cannot reach — channel_not_found and messages_tab_disabled', async () => {
    const port = build(ACCEPTED_TOKEN);
    await expectIntegrationError(
      () => port.send({ recipient: 'U0FAKEGONE01', subject: 'x', text: 'x' }),
      'forbidden',
    );
    await expectIntegrationError(
      () => port.send({ recipient: 'U0FAKENOTAB1', subject: 'x', text: 'x' }),
      'forbidden',
    );
  });

  it('is unauthorised, never forbidden, for the app’s own missing scope', async () => {
    await expectIntegrationError(
      () => build(ACCEPTED_TOKEN).send({ recipient: 'U0FAKESCOPE1', subject: 'x', text: 'x' }),
      'unauthorised',
    );
  });

  it('refuses a channel id, an unverified channel and a body past its bound before sending', async () => {
    const before = sent.length;
    await expectIntegrationError(
      () => build(ACCEPTED_TOKEN).send({ recipient: 'C0FAKECHAN1', subject: 'x', text: 'x' }),
      'invalid_request',
    );
    await expectIntegrationError(
      () =>
        build(ACCEPTED_TOKEN, null).send({ recipient: 'U0FAKEPERSON1', subject: 'x', text: 'x' }),
      'invalid_request',
    );
    await expectIntegrationError(
      () =>
        build(ACCEPTED_TOKEN).send({
          recipient: 'U0FAKEPERSON1',
          subject: 'x',
          text: 'x'.repeat(SLACK_DM_MAX_BODY_CHARS + 1),
        }),
      'invalid_request',
    );
    expect(sent.length, 'nothing reached Slack').toBe(before);
    // The boundary's other side: the longest body is sent.
    await build(ACCEPTED_TOKEN).send({
      recipient: 'U0FAKEPERSON1',
      subject: 'x',
      text: 'x'.repeat(SLACK_DM_MAX_BODY_CHARS),
    });
    expect(String(lastPost().text).length).toBeLessThanOrEqual(4000);
  });
});

// Last in the file, so every case above has run: an unexercised fixture is a claim nobody tested.
describe('the slack-dm fixtures', () => {
  it('were each served at least once', () => {
    expect(interactions.length).toBeGreaterThan(0);
    expect(
      interactions.map((interaction) => interaction.label).filter((label) => !served.has(label)),
    ).toEqual([]);
  });
});
