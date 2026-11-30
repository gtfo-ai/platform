/**
 * The same-workspace rule (S-31.4, TD-039 decision 4): a `slack-dm` channel's bot token must belong
 * to the workspace of the organisation's Slack chat account.
 *
 * Why it is a rule and not a preference: a person's Slack address is their `user_identities` row
 * with `provider = 'slack'`, and that row records a member id (`U…`) and **no workspace**. The ids
 * were linked against the chat account's workspace — its inbound deliveries are where they came
 * from — so a DM token from another workspace would send person A's notification to whoever holds
 * `U…` *there*, or nowhere.
 *
 * ## What is called, and how
 *
 * Every `auth.test` goes through `IntegrationActionExecutor` (CLAUDE.md: every outbound call on
 * behalf of an integration), as a read:
 *
 *  - the channel's own, keyed by the **channel**'s `integrations.id`, with the channel's adapter;
 *  - each live Slack chat account's, keyed by **that account**'s id with `projectId: null` — the
 *    executor's organisation-scoped shape (WP-65): the account's credential, no project's.
 *
 * A failure of either is **not** a pass: the comparison cannot be made, so the save is refused
 * (fail closed on a write, standing rule 20). Every live Slack chat account must match, not the
 * first — two accounts in two workspaces would make every linked id ambiguous, and refusing is the
 * honest answer to that. An organisation with **no** Slack chat account has nothing to compare
 * with: the channel's own workspace is stored and the save passes, and an administrator links
 * people's Slack ids by hand (*Settings → Linked accounts*).
 */
import {
  type IntegrationActionExecutor,
  type IntegrationRef,
  parseProviderData,
  redactErrorInPlace,
  type SecretRedactor,
} from '@platform/application';
import { createSlackHttp, type SlackFetch } from '../slack/http.js';
import { authTestResponseSchema } from '../slack/schemas.js';
import { SLACK_DM_PROVIDER_ID, type SlackDmChannel } from './provider.js';

/** The audit row's action for the save-time `auth.test` (snake_case, the executor's rule). */
export const SLACK_WORKSPACE_CHECK_ACTION = 'workspace_check';

/**
 * The channel's token and the organisation's chat account are in different Slack workspaces. Its
 * message names both team ids — Slack's workspace identifiers, not credentials.
 */
export class SlackWorkspaceMismatchError extends Error {
  readonly channelTeamId: string;
  readonly accountTeamId: string;
  readonly accountId: string;

  constructor(input: { channelTeamId: string; accountTeamId: string; accountId: string }) {
    super(
      `the pasted bot token belongs to Slack workspace ${input.channelTeamId}, and the organisation's Slack chat account (${input.accountId}) to ${input.accountTeamId}; a linked Slack account names a member of the chat account's workspace, so the direct-message token must come from the same one`,
    );
    this.name = 'SlackWorkspaceMismatchError';
    this.channelTeamId = input.channelTeamId;
    this.accountTeamId = input.accountTeamId;
    this.accountId = input.accountId;
  }
}

/** One live Slack chat account, ready to be asked which workspace its token is in. */
export interface SlackAccountWorkspace {
  readonly ref: IntegrationRef;
  /** The account's own credentials over the platform's patterns (TD-012). */
  readonly redactor: SecretRedactor;
  readonly teamId: () => Promise<string>;
}

/**
 * A Slack chat account's `auth.test`, built from its stored `base_url` and bot token over the same
 * thin client — never through the account's full adapter, which would want a clock, a thread
 * directory and a socket for one read.
 */
export const slackAccountWorkspace = (input: {
  readonly ref: IntegrationRef;
  readonly baseUrl: string;
  readonly botToken: string;
  readonly redactor: SecretRedactor;
  readonly fetchImpl?: SlackFetch;
  readonly timeoutMs?: number;
}): SlackAccountWorkspace => {
  const http = createSlackHttp({
    baseUrl: input.baseUrl,
    token: input.botToken,
    fetchImpl: input.fetchImpl ?? (globalThis.fetch as unknown as SlackFetch),
    timeoutMs: input.timeoutMs ?? 15_000,
    redactor: input.redactor,
  });
  return {
    ref: input.ref,
    redactor: input.redactor,
    teamId: async () =>
      parseProviderData(
        authTestResponseSchema,
        await http.call({
          method: 'auth.test',
          action: SLACK_WORKSPACE_CHECK_ACTION,
          body: {},
          encoding: 'form',
        }),
        { provider: input.ref.provider, action: SLACK_WORKSPACE_CHECK_ACTION },
      ).team_id,
  };
};

/**
 * One live Slack chat account's workspace, as the send-time re-check reads it: its `team_id`, or
 * `null` when it could not be asked (no bot token, Slack refused it, an outage) — which the
 * channel's `recipientScopeRefusal` reads as a refusal (fail closed).
 */
export interface SlackAccountWorkspaceAnswer {
  readonly accountId: string;
  readonly teamId: string | null;
}

/**
 * The organisation's live Slack chat accounts' workspaces, asked now (S-31.5's send-time re-check,
 * TD-039 decision 4). Composed by the server — it reads the accounts' sealed tokens — and handed to
 * the `slack-dm` registration; a registration composed without it refuses every recipient.
 */
export type SlackAccountWorkspaces = () => Promise<readonly SlackAccountWorkspaceAnswer[]>;

/**
 * Each account's `auth.test` through the executor, keyed by that account, each failure an answer
 * of `null` (redacted, never thrown): what {@link SlackAccountWorkspaces} is made of.
 */
export const readAccountWorkspaces = async (input: {
  readonly executor: IntegrationActionExecutor;
  readonly accounts: readonly (
    | SlackAccountWorkspace
    | { readonly accountId: string; readonly unreadable: true }
  )[];
}): Promise<readonly SlackAccountWorkspaceAnswer[]> => {
  const answers: SlackAccountWorkspaceAnswer[] = [];
  for (const account of input.accounts) {
    if ('unreadable' in account) {
      answers.push({ accountId: account.accountId, teamId: null });
      continue;
    }
    try {
      answers.push({
        accountId: account.ref.integrationId,
        teamId: await readThrough({
          executor: input.executor,
          ref: account.ref,
          redactor: account.redactor,
          read: account.teamId,
        }),
      });
    } catch {
      // Fail closed, and say nothing of the error here: the executor's audit row has it, redacted.
      answers.push({ accountId: account.ref.integrationId, teamId: null });
    }
  }
  return answers;
};

const readThrough = async (input: {
  readonly executor: IntegrationActionExecutor;
  readonly ref: IntegrationRef;
  readonly redactor: SecretRedactor;
  readonly read: () => Promise<string>;
}): Promise<string> => {
  try {
    const outcome = await input.executor.execute<string>({
      integration: input.ref,
      action: SLACK_WORKSPACE_CHECK_ACTION,
      payload: { provider: input.ref.provider },
      projectId: null,
      taskId: null,
      mutating: false,
      perform: async () => {
        try {
          return await input.read();
        } catch (error) {
          // Before the executor records it: its redactor does not know this credential.
          redactErrorInPlace(input.redactor, error);
          throw error;
        }
      },
      describeResult: (teamId) => ({ team_id: teamId }),
    });
    return outcome.result;
  } catch (error) {
    redactErrorInPlace(input.redactor, error);
    throw error;
  }
};

/**
 * The channel's workspace, checked against every live Slack chat account: answers the channel's
 * `team_id` for the server to store, or throws {@link SlackWorkspaceMismatchError} — or the
 * `IntegrationError` of a call that could not be made, redacted.
 */
export const verifySlackDmWorkspace = async (input: {
  readonly executor: IntegrationActionExecutor;
  readonly channel: SlackDmChannel;
  /** The channel's own credentials over the platform's patterns. */
  readonly redactor: SecretRedactor;
  readonly accounts: readonly SlackAccountWorkspace[];
}): Promise<string> => {
  if (input.channel.ref.provider !== SLACK_DM_PROVIDER_ID) {
    throw new Error(`verifySlackDmWorkspace was handed a ${input.channel.ref.provider} channel`);
  }
  const channelTeamId = await readThrough({
    executor: input.executor,
    ref: input.channel.ref,
    redactor: input.redactor,
    read: async () => (await input.channel.workspace()).teamId,
  });
  for (const account of input.accounts) {
    const accountTeamId = await readThrough({
      executor: input.executor,
      ref: account.ref,
      redactor: account.redactor,
      read: account.teamId,
    });
    if (accountTeamId !== channelTeamId) {
      throw new SlackWorkspaceMismatchError({
        channelTeamId,
        accountTeamId,
        accountId: account.ref.integrationId,
      });
    }
  }
  return channelTeamId;
};
