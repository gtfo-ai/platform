/**
 * What the notification-channel door asks of a provider beyond storing it (S-31.4, TD-039
 * decisions 4 and 8), composed once per process from its integration stack:
 *
 *  - **a save check** — `slack-dm`'s same-workspace rule. The pasted bot token's `auth.test` and
 *    every live Slack chat account's are compared, each through the executor, and the channel's
 *    `team_id` is the server's answer (`409 slack_workspace_mismatch` when they differ);
 *  - **the send-time re-check** (`createSlackAccountWorkspaces`): every live Slack chat account's
 *    workspace, asked now through the executor, which the `slack-dm` channel's
 *    `recipientScopeRefusal` compares with its stored `team_id` before any send (S-31.5) — an
 *    account that cannot be asked answers `null`, a refusal.
 *
 * The save check is keyed by provider id, so the route names no provider (BD-017).
 */
import {
  bindingSecretRedactor,
  composeSecretRedactors,
  type IntegrationActionExecutor,
  IntegrationEgressRefusedError,
  IntegrationError,
  type SecretRedactor,
} from '@platform/application';
import type { JsonObject } from '@platform/contracts';
import { secrets as secretAdapters } from '@platform/infrastructure';
import {
  readAccountWorkspaces,
  type SlackAccountWorkspace,
  type SlackAccountWorkspaces,
  type SlackDmProviderRegistration,
  type SlackFetch,
  SlackWorkspaceMismatchError,
  slackAccountWorkspace,
  slackDmProviderRegistration,
  verifySlackDmWorkspace,
} from '@platform/integrations';
import { HttpError } from './errors.js';
import type { Database } from './queries/identity-queries.js';
import {
  listLiveSlackChatAccounts,
  openChannelSecrets,
} from './queries/notification-channel-queries.js';
import type { NotificationChannelSaveCheck } from './routes/notification-channels.js';

/** The Slack chat account's API root when its configuration says nothing (`slackConfigSchema`). */
const SLACK_DEFAULT_BASE_URL = 'https://slack.com/api';

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
};

/** An `IntegrationError` from the check, as the save's answer — the detail already redacted. */
const unverified = (error: IntegrationError): HttpError =>
  error instanceof IntegrationEgressRefusedError
    ? new HttpError(403, 'integration_host_not_permitted', error.message)
    : new HttpError(
        409,
        'slack_workspace_unverified',
        `the Slack workspace could not be checked, so the channel was not kept: ${error.message}`,
      );

/** One live Slack chat account, its credentials opened — what the workspace is compared with. */
export interface SlackChatAccount {
  readonly id: string;
  /** The account's API root (`slackConfigSchema.base_url`'s default when it names none). */
  readonly baseUrl: string;
  /** Every credential field the account's sealed rows hold, by field. */
  readonly secrets: Readonly<Record<string, string>>;
}

/** What the checks read — production's over the database, a test's over memory. */
export interface NotificationChannelReaders {
  /** Every live Slack chat account of the organisation. */
  readonly slackChatAccounts: () => Promise<readonly SlackChatAccount[]>;
}

/** The production reader: the `integrations` and `secrets` rows. */
export const databaseNotificationChannelReaders = (
  database: Database,
  secretKey: string,
): NotificationChannelReaders => {
  const key = secretAdapters.deriveSecretKey(secretKey);
  return {
    slackChatAccounts: async () => {
      const accounts: SlackChatAccount[] = [];
      for (const account of await listLiveSlackChatAccounts(database)) {
        accounts.push({
          id: account.id,
          baseUrl:
            typeof account.config.base_url === 'string'
              ? account.config.base_url
              : SLACK_DEFAULT_BASE_URL,
          secrets: await openChannelSecrets(database, key, account),
        });
      }
      return accounts;
    },
  };
};

export interface NotificationChannelChecksOptions {
  readonly readers: NotificationChannelReaders;
  readonly executor: IntegrationActionExecutor;
  /** TD-012 step 2, composed under each account's own exact redactor. */
  readonly platformRedactor: SecretRedactor;
  /** The `slack-dm` registration — the production one unless a test hands a replay. */
  readonly slackDm?: SlackDmProviderRegistration;
  /** The chat accounts' transport — `fetch` unless a test hands a replay. */
  readonly slackFetch?: SlackFetch;
}

/** A chat account's `auth.test`, ready to be asked through the executor — `null` with no bot token. */
const accountWorkspaceOf = (
  account: SlackChatAccount,
  platformRedactor: SecretRedactor,
  slackFetch: SlackFetch | undefined,
): SlackAccountWorkspace | null => {
  const botToken = account.secrets.bot_token ?? '';
  if (botToken.length === 0) {
    return null;
  }
  return slackAccountWorkspace({
    ref: {
      integrationId: account.id as never,
      provider: 'slack',
      type: 'communication',
      host: hostOf(account.baseUrl),
    },
    baseUrl: account.baseUrl,
    botToken,
    redactor: composeSecretRedactors(
      bindingSecretRedactor(
        Object.entries(account.secrets).map(([field, value]) => ({
          name: `slack:${account.id}:${field}`,
          value,
        })),
      ),
      platformRedactor,
    ),
    ...(slackFetch === undefined ? {} : { fetchImpl: slackFetch }),
  });
};

/**
 * The organisation's live Slack chat accounts' workspaces, asked **now** (S-31.4 for S-31.5's
 * required `recipientScopeRefusal`): each account's `auth.test` through the executor, keyed by that
 * account; an account with no openable bot token, or one Slack refuses, answers `null`.
 */
export const createSlackAccountWorkspaces =
  (options: {
    readonly readers: Pick<NotificationChannelReaders, 'slackChatAccounts'>;
    readonly executor: IntegrationActionExecutor;
    readonly platformRedactor: SecretRedactor;
    readonly slackFetch?: SlackFetch;
  }): SlackAccountWorkspaces =>
  async () =>
    readAccountWorkspaces({
      executor: options.executor,
      accounts: (await options.readers.slackChatAccounts()).map(
        (account) =>
          accountWorkspaceOf(account, options.platformRedactor, options.slackFetch) ?? {
            accountId: account.id,
            unreadable: true as const,
          },
      ),
    });

export const createNotificationChannelChecks = (
  options: NotificationChannelChecksOptions,
): {
  readonly saveChecks: Readonly<Record<string, NotificationChannelSaveCheck>>;
} => {
  const registration = options.slackDm ?? slackDmProviderRegistration;

  const slackDmCheck: NotificationChannelSaveCheck = {
    triggers: ['bot_token'],
    check: async ({ channelId, config, secrets }) => {
      const channelRedactor = composeSecretRedactors(
        bindingSecretRedactor(
          Object.entries(secrets).map(([field, value]) => ({
            name: `${registration.id}:${channelId}:${field}`,
            value,
          })),
        ),
        options.platformRedactor,
      );
      const channel = registration.create({
        integrationId: channelId as never,
        // The workspace is the question, so the stored answer is not part of the input.
        config: { ...config, team_id: null },
        secrets,
        redactor: channelRedactor,
      });
      const accounts: SlackAccountWorkspace[] = [];
      for (const account of await options.readers.slackChatAccounts()) {
        const asked = accountWorkspaceOf(account, options.platformRedactor, options.slackFetch);
        if (asked === null) {
          // Fail closed (rule 20): an account whose workspace cannot be asked is not a match.
          throw new HttpError(
            409,
            'slack_workspace_unverified',
            `the organisation's Slack chat account ${account.id} has no bot token the server can open, so the workspace cannot be compared; re-seal its credentials under Settings → Integrations, then save this channel again`,
          );
        }
        accounts.push(asked);
      }
      try {
        const teamId = await verifySlackDmWorkspace({
          executor: options.executor,
          channel,
          redactor: channelRedactor,
          accounts,
        });
        return { team_id: teamId } satisfies JsonObject;
      } catch (error) {
        if (error instanceof SlackWorkspaceMismatchError) {
          throw new HttpError(409, 'slack_workspace_mismatch', error.message, [
            { path: 'channel_team_id', message: error.channelTeamId },
            { path: 'account_team_id', message: error.accountTeamId },
          ]);
        }
        if (error instanceof IntegrationError) {
          throw unverified(error);
        }
        throw error;
      }
    },
  };

  return {
    saveChecks: { [registration.id]: slackDmCheck },
  };
};
