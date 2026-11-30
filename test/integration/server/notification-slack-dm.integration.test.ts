/**
 * The `slack-dm` channel through the notification door, against a real PostgreSQL 18 (S-31.4,
 * acceptance 2, 3 and 5): the routes in a bare Fastify over the production queries, the production
 * save check and *Send test* recipient (`notification-channel-checks.ts`), a real
 * `IntegrationActionExecutor` writing `integration_actions`, and Slack answered by a transport that
 * names the workspace each bearer token belongs to.
 *
 * - **Same workspace**: with the organisation's Slack chat account in workspace A, a token of
 *   workspace B is `409 slack_workspace_mismatch` and keeps no live channel and no credential; a
 *   token of A is `201` with `config.team_id` = A, written by the server. Both `auth.test` calls went
 *   through the executor, keyed by the channel and by the chat account.
 * - **Server-owned**: a body that names `team_id` is `400 notification_config_server_owned`, on POST
 *   and on PATCH; a PATCH that replaces the token re-runs the check first and a refusal changes
 *   nothing.
 * - ***Send test*** for an administrator with no linked Slack account sends nothing and says how to
 *   link; with one linked, it is one `chat.postMessage` to that user id (`mrkdwn: false`,
 *   `unfurl_links: false`) through the executor, and no token is in the audit row or the answer.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  createIntegrationActionExecutor,
  createIntegrationEgressPolicy,
  createVirtualTimer,
  noSecretsRedactor,
} from '@platform/application';
import type { Id, JsonObject } from '@platform/contracts';
import {
  db,
  eventing as eventingAdapters,
  integrations as integrationAdapters,
  secrets as secretAdapters,
} from '@platform/infrastructure';
import {
  createSlackDmRegistration,
  findShippedProvider,
  type ProviderCatalogueEntry,
  type SlackFetch,
} from '@platform/integrations';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiErrorHandler } from '../../../apps/server/src/app.js';
import { everyProjectVisible } from '../../../apps/server/src/auth/visibility.test-fixture.js';
import {
  createNotificationChannelChecks,
  createSlackAccountWorkspaces,
  databaseNotificationChannelReaders,
} from '../../../apps/server/src/notification-channel-checks.js';
import { requestSecretSource } from '../../../apps/server/src/queries/notification-channel-queries.js';
import {
  createIntegration,
  ensureOrganisation,
} from '../../../apps/server/src/queries/onboarding-queries.js';
import { registerNotificationChannelRoutes } from '../../../apps/server/src/routes/notification-channels.js';
import { createMigratedDatabase, type MigratedDatabase } from '../support/migrated.js';
import { createTestPool } from '../support/postgres.js';

const SECRET_KEY = 'not-a-real-app-secret-key-s314-slack-dm-000';
/** Obviously fake (BD-002), shaped past Slack's token pattern (standing rule 93). */
const ACCOUNT_TOKEN = 'xoxb-FAKE-s314-chat-account-token-00000';
const SAME_WORKSPACE_TOKEN = 'xoxb-FAKE-s314-dm-token-workspace-a-000';
const OTHER_WORKSPACE_TOKEN = 'xoxb-FAKE-s314-dm-token-workspace-b-000';
const ACCOUNT_SIGNING = 'FAKE-s314-chat-account-signing-secret-0';
const WORKSPACE_A = 'T0FAKETEAMA';
const WORKSPACE_B = 'T0FAKETEAMB';
const ADMIN_SLACK_ID = 'U0FAKEADMIN1';

const fromServer = createRequire(new URL('../../../apps/server/package.json', import.meta.url));
type FastifyInstance = Parameters<typeof registerNotificationChannelRoutes>[0];
const fastify = fromServer('fastify') as () => FastifyInstance;
const { serializerCompiler, validatorCompiler } = fromServer('fastify-type-provider-zod') as {
  // biome-ignore lint/suspicious/noExplicitAny: the compilers' own types live in apps/server's graph.
  readonly serializerCompiler: any;
  // biome-ignore lint/suspicious/noExplicitAny: as above.
  readonly validatorCompiler: any;
};

let database: MigratedDatabase;
let pool: pg.Pool;
let eventing: ReturnType<typeof eventingAdapters.createEventing>;
let app: FastifyInstance;
let admin: string;
let accountId: string;

/** The workspace the chat account's token answers — moved by the send-time re-check's test. */
let teamOfAccount = WORKSPACE_A;

/** Every request Slack was sent: the method, its bearer token and its body. */
const slackRequests: { method: string; token: string; body: Record<string, unknown> }[] = [];

/** Slack, as far as this test needs it: `auth.test` by token, `chat.postMessage` to anyone. */
const slack: SlackFetch = async (url, init) => {
  const method = url.slice(url.lastIndexOf('/') + 1);
  const token = (init.headers.authorization ?? '').replace(/^Bearer /, '');
  const body =
    init.headers['content-type']?.startsWith('application/json') === true
      ? (JSON.parse(init.body ?? '{}') as Record<string, unknown>)
      : Object.fromEntries(new URLSearchParams(init.body ?? ''));
  slackRequests.push({ method, token, body });
  const answer = (document: object): Response =>
    new Response(JSON.stringify(document), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  if (method === 'auth.test') {
    const team =
      token === ACCOUNT_TOKEN
        ? teamOfAccount
        : token === SAME_WORKSPACE_TOKEN
          ? WORKSPACE_A
          : token === OTHER_WORKSPACE_TOKEN
            ? WORKSPACE_B
            : null;
    return team === null
      ? answer({ ok: false, error: 'invalid_auth' })
      : answer({
          ok: true,
          url: 'https://agentic-fake.slack.com/',
          team: 'Fake',
          user: 'agentic',
          team_id: team,
          user_id: 'U0FAKEBOT01',
          bot_id: 'B0FAKEBOT01',
        });
  }
  if (method === 'chat.postMessage') {
    return answer({ ok: true, channel: 'D0FAKEDMCHN1', ts: '1790000000.000200' });
  }
  return answer({ ok: false, error: 'unknown_method' });
};

const codeOf = (response: { json: () => unknown }): string =>
  (response.json() as { error: { code: string } }).error.code;

interface ChannelAnswer {
  readonly channel: {
    readonly id: string;
    readonly config: Record<string, unknown>;
    readonly retired_at: string | null;
  };
}

const create = (key: string, token: string, config: JsonObject = {}) =>
  app.inject({
    method: 'POST',
    url: '/api/org/notification-channels',
    headers: { 'idempotency-key': key },
    payload: { provider: 'slack-dm', config, secrets: { bot_token: token } },
  });

const liveChannels = async (): Promise<{ id: string; config: Record<string, unknown> }[]> =>
  (
    await pool.query<{ id: string; config: Record<string, unknown> }>(
      "select id, config from integrations where type = 'notification' and retired_at is null",
    )
  ).rows;

const auditRows = async (): Promise<
  { integration_id: string; action: string; status: string; text: string }[]
> =>
  (
    await pool.query<{ integration_id: string; action: string; status: string; text: string }>(
      'select integration_id, action, status, row_to_json(a)::text as text from integration_actions a order by id',
    )
  ).rows;

beforeAll(async () => {
  database = await createMigratedDatabase('notification-slack-dm');
  pool = createTestPool(database.connectionString, { max: 6 });
  eventing = eventingAdapters.createEventing({
    pool,
    connectionString: database.connectionString,
    config: { maxConcurrency: 1 },
  });
  const drizzled = drizzle(pool, { schema: db.schema });
  admin =
    (
      await pool.query<{ id: string }>(
        "insert into users (email, name, role) values ('admin@example.test', 'Admin', 'admin') returning id",
      )
    ).rows[0]?.id ?? '';

  // The organisation's Slack chat account, in workspace A, created through the production create.
  const slackEntry = findShippedProvider('slack') as ProviderCatalogueEntry;
  const made = await createIntegration(drizzled as never, {
    orgId: await ensureOrganisation(drizzled as never),
    integration: {
      type: 'communication',
      provider: 'slack',
      name: 'slack-chat',
      config: { channel: 'C0FAKECHAN1' },
      secretRefs: { bot_token: 'bot_token', signing_secret: 'signing_secret' },
    },
    provider: slackEntry,
    egress: createIntegrationEgressPolicy(['slack.com']),
    secretSource: requestSecretSource({
      bot_token: ACCOUNT_TOKEN,
      signing_secret: ACCOUNT_SIGNING,
    }),
    secretKey: secretAdapters.deriveSecretKey(SECRET_KEY),
    newId: () => randomUUID(),
  });
  accountId = made.integration.id;

  const executor = createIntegrationActionExecutor({
    auditLog: integrationAdapters.createPostgresIntegrationAuditLog({
      unitOfWork: eventing.unitOfWork,
      ids: { next: () => randomUUID() as Id },
    }),
    egress: createIntegrationEgressPolicy(['slack.com']),
    redactor: noSecretsRedactor(),
    timer: createVirtualTimer({ autoAdvance: true }),
    clock: { now: () => new Date().toISOString() as never },
    rateLimits: { capacity: 20, refillPerSecond: 20, maxConcurrent: 2 },
  });
  // As production composes it: the chat accounts' workspaces asked at every send (S-31.5).
  const registration = createSlackDmRegistration({
    fetch: slack,
    accountWorkspaces: createSlackAccountWorkspaces({
      readers: databaseNotificationChannelReaders(drizzled as never, SECRET_KEY),
      executor,
      platformRedactor: noSecretsRedactor(),
      slackFetch: slack,
    }),
  });
  const checks = createNotificationChannelChecks({
    readers: databaseNotificationChannelReaders(drizzled as never, SECRET_KEY),
    executor,
    platformRedactor: noSecretsRedactor(),
    slackDm: registration,
    slackFetch: slack,
  });

  app = fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(apiErrorHandler);
  app.addHook('onRequest', async (request) => {
    request.actor = {
      userId: admin,
      email: 'admin@example.test',
      name: 'Admin',
      role: 'admin',
      sessionId: 'session-1',
    };
  });
  await registerNotificationChannelRoutes(app, {
    database: drizzled as never,
    visibleProjects: everyProjectVisible,
    secretKey: SECRET_KEY,
    integrationHosts: ['slack.com'],
    testing: {
      registrations: [registration],
      executor,
      platformRedactor: noSecretsRedactor(),
    },
    saveChecks: checks.saveChecks,
  });
  await app.ready();
}, 180_000);

afterAll(async () => {
  await app?.close();
  await eventing?.stop();
  await pool?.end();
  await database?.drop();
});

describe('a slack-dm channel’s workspace (S-31.4)', () => {
  let channelId = '';

  it('lists slack-dm without its server-owned team_id among the fields a person fills in', async () => {
    const listed = await app.inject({ method: 'GET', url: '/api/org/notification-channels' });
    expect(listed.statusCode, listed.body).toBe(200);
    const items = (
      listed.json() as {
        items: { id: string; secret_fields: string[]; config_fields: { name: string }[] }[];
      }
    ).items;
    const dm = items.find((item) => item.id === 'slack-dm');
    expect(dm?.secret_fields).toEqual(['bot_token']);
    expect(dm?.config_fields.map((field) => field.name)).not.toContain('team_id');
  });

  it('refuses a body that names team_id, before anything is created or called', async () => {
    const before = slackRequests.length;
    const refused = await create('s314-owned', SAME_WORKSPACE_TOKEN, { team_id: WORKSPACE_A });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(codeOf(refused)).toBe('notification_config_server_owned');
    expect(slackRequests.length).toBe(before);
    expect(await liveChannels()).toEqual([]);
  });

  it('refuses a token of another workspace with 409 slack_workspace_mismatch, keeping nothing', async () => {
    const refused = await create('s314-other', OTHER_WORKSPACE_TOKEN);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(codeOf(refused)).toBe('slack_workspace_mismatch');
    expect(refused.body).toContain(WORKSPACE_A);
    expect(refused.body).toContain(WORKSPACE_B);
    expect(refused.body).not.toContain(OTHER_WORKSPACE_TOKEN);
    // No live channel, and the refused channel's credential is destroyed.
    expect(await liveChannels()).toEqual([]);
    const retired = await pool.query<{ id: string; secret_ids: string[] }>(
      "select id, secret_ids from integrations where type = 'notification' and retired_at is not null",
    );
    expect(retired.rows).toHaveLength(1);
    const refusedId = retired.rows[0]?.id ?? '';
    // Both auth.test calls went through the executor: the channel's and the chat account's.
    const audit = await auditRows();
    const who = (id: string): string =>
      id === refusedId ? 'channel' : id === accountId ? 'account' : 'other';
    expect(
      audit.map((row) => `${who(row.integration_id)}:${row.action}:${row.status}`).sort(),
    ).toEqual(['account:workspace_check:ok', 'channel:workspace_check:ok']);
    for (const row of audit) {
      expect(row.text).not.toContain(OTHER_WORKSPACE_TOKEN);
      expect(row.text).not.toContain(ACCOUNT_TOKEN);
    }
  });

  it('answers a replay of the refused create with the retired channel, never a live one (stated residual)', async () => {
    // The create's idempotency record names the channel it made, which the refused check retired:
    // a replay under the same key answers that row, `retired_at` set, and calls Slack no more.
    const before = slackRequests.length;
    const replay = await create('s314-other', OTHER_WORKSPACE_TOKEN);
    expect(replay.statusCode, replay.body).toBe(200);
    const answer = replay.json() as ChannelAnswer & { performed: boolean };
    expect(answer.performed).toBe(false);
    expect(answer.channel.retired_at).not.toBeNull();
    expect(slackRequests.length).toBe(before);
    expect(await liveChannels()).toEqual([]);
  });

  it('keeps a token of the chat account’s workspace, with the server’s team_id', async () => {
    const created = await create('s314-same', SAME_WORKSPACE_TOKEN);
    expect(created.statusCode, created.body).toBe(201);
    const answer = created.json() as ChannelAnswer;
    channelId = answer.channel.id;
    expect(answer.channel.config.team_id).toBe(WORKSPACE_A);
    expect(answer.channel.retired_at).toBeNull();
    expect(created.body).not.toContain(SAME_WORKSPACE_TOKEN);
    expect(await liveChannels()).toEqual([{ id: channelId, config: { team_id: WORKSPACE_A } }]);
  });

  it('refuses team_id in a PATCH, and a PATCH to another workspace’s token changes nothing', async () => {
    const owned = await app.inject({
      method: 'PATCH',
      url: `/api/org/notification-channels/${channelId}`,
      payload: { config: { team_id: WORKSPACE_B } },
    });
    expect(owned.statusCode, owned.body).toBe(400);
    expect(codeOf(owned)).toBe('notification_config_server_owned');
    const removed = await app.inject({
      method: 'PATCH',
      url: `/api/org/notification-channels/${channelId}`,
      payload: { remove: ['team_id'] },
    });
    expect(removed.statusCode, removed.body).toBe(400);

    const sealedBefore = (
      await pool.query<{ secret_ids: string[] }>(
        'select secret_ids from integrations where id = $1',
        [channelId],
      )
    ).rows[0]?.secret_ids;
    const moved = await app.inject({
      method: 'PATCH',
      url: `/api/org/notification-channels/${channelId}`,
      payload: { secrets: { bot_token: OTHER_WORKSPACE_TOKEN } },
    });
    expect(moved.statusCode, moved.body).toBe(409);
    expect(codeOf(moved)).toBe('slack_workspace_mismatch');
    const after = await pool.query<{ secret_ids: string[]; config: Record<string, unknown> }>(
      'select secret_ids, config from integrations where id = $1',
      [channelId],
    );
    expect(after.rows[0]?.secret_ids).toEqual(sealedBefore);
    expect(after.rows[0]?.config).toEqual({ team_id: WORKSPACE_A });
  });
});

describe('the administrator’s Send test on slack-dm (S-31.4)', () => {
  const channelId = async (): Promise<string> => (await liveChannels())[0]?.id ?? '';
  const test = async () =>
    app.inject({
      method: 'POST',
      url: `/api/org/notification-channels/${await channelId()}/test`,
    });

  it('sends nothing and says how to link, for an administrator with no linked Slack account', async () => {
    const before = slackRequests.length;
    const answered = await test();
    expect(answered.statusCode, answered.body).toBe(409);
    const body = answered.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe('notification_test_address_not_linked');
    expect(body.error.message).toContain('Linked accounts');
    // The scope re-check asked the chat account (auth.test); nothing was posted.
    expect(slackRequests.slice(before).map((request) => request.method)).not.toContain(
      'chat.postMessage',
    );
  });

  it('DMs the administrator’s linked Slack account through the executor, redacted', async () => {
    await pool.query(
      "insert into user_identities (provider, external_id, user_id, kind) values ('slack', $1, $2, 'person')",
      [ADMIN_SLACK_ID, admin],
    );
    const before = slackRequests.length;
    const answered = await test();
    expect(answered.statusCode, answered.body).toBe(200);
    expect((answered.json() as { ok: boolean }).ok).toBe(true);
    expect(answered.body).not.toContain(SAME_WORKSPACE_TOKEN);

    const sent = slackRequests.slice(before);
    // The send-time re-check first (the chat account's workspace), then the one DM.
    expect(sent.map((request) => request.method)).toEqual(['auth.test', 'chat.postMessage']);
    const post = sent[1];
    expect(post?.token).toBe(SAME_WORKSPACE_TOKEN);
    expect(post?.body.channel).toBe(ADMIN_SLACK_ID);
    expect(post?.body.mrkdwn).toBe(false);
    expect(post?.body.unfurl_links).toBe(false);

    const id = await channelId();
    const rows = (await auditRows()).filter(
      (row) => row.integration_id === id && row.action === 'send_notification',
    );
    expect(rows.map((row) => row.status)).toEqual(['ok']);
    expect(rows[0]?.text).not.toContain(SAME_WORKSPACE_TOKEN);
    // The audit names the provider and the message, never the address.
    expect(rows[0]?.text).not.toContain(ADMIN_SLACK_ID);
  });
});

describe('the send-time workspace re-check on slack-dm (S-31.5’s recipientScopeRefusal)', () => {
  it('sends nothing once the chat account is in another workspace than the channel was saved for', async () => {
    const id = (await liveChannels())[0]?.id ?? '';
    // The chat account's token now answers another workspace (moved, or re-sealed elsewhere).
    teamOfAccount = WORKSPACE_B;
    try {
      const before = slackRequests.length;
      const answered = await app.inject({
        method: 'POST',
        url: `/api/org/notification-channels/${id}/test`,
      });
      expect(answered.statusCode, answered.body).toBe(200);
      const body = answered.json() as { ok: boolean; detail: string };
      expect(body.ok).toBe(false);
      expect(body.detail).toContain('workspace');
      expect(slackRequests.slice(before).map((request) => request.method)).toEqual(['auth.test']);
    } finally {
      teamOfAccount = WORKSPACE_A;
    }
  });
});
