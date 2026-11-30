/**
 * The `slack-dm` notification provider's registration (S-31.4, TD-039 decisions 1, 3, 4 and 7).
 *
 * A personal notification channel: an organisation's `integrations` row of type `notification`,
 * configured once under *Settings → Notification channels* with a pasted bot token, served by
 * `/api/org/notification-channels` alone and never bound to a project.
 *
 * The factory takes the two things a test needs and a request never can: the transport and the API
 * root. Production uses `slackDmProviderRegistration` — Node's `fetch` and `https://slack.com/api`,
 * fixed (decision 3), which `derivedEgressUrls` puts in front of the save's host check so an
 * instance that has not declared `slack.com` on `APP_INTEGRATION_HOSTS` is refused at the write
 * (`403 integration_host_not_permitted`) as well as at the call.
 */
import type { AgentTooling } from '@platform/application';
import type { ProviderCreateInput, ProviderRegistration } from '../../registry.js';
import type { SlackFetch } from '../slack/http.js';
import {
  SLACK_DM_API_BASE_URL,
  slackDmConfigSchema,
  slackDmSecretFields,
  slackDmServerOwnedFields,
} from './config.js';
import { createSlackDmProvider, SLACK_DM_PROVIDER_ID, type SlackDmChannel } from './provider.js';
import type { SlackAccountWorkspaces } from './workspace.js';

/**
 * Nothing for an agent: a personal notification is the platform's text to a person, decided by the
 * platform (TD-039 decision 5), and a run never receives a channel's credential (decision 2).
 */
export const slackDmAgentTooling: AgentTooling | null = null;

export interface SlackDmRegistrationDeps {
  /** Defaults to `globalThis.fetch`; a test passes a replay transport. */
  readonly fetch?: SlackFetch;
  /** Defaults to `https://slack.com/api`. Never read from a request (TD-039 decision 3). */
  readonly baseUrl?: string;
  readonly now?: () => string;
  /**
   * The organisation's Slack chat accounts' workspaces, asked at every send (S-31.5's
   * `recipientScopeRefusal`). Composed by the server; absent, the channel refuses every recipient.
   */
  readonly accountWorkspaces?: SlackAccountWorkspaces;
}

/** The registration, narrowed to the adapter's own port (it adds `workspace()`). */
export interface SlackDmProviderRegistration extends ProviderRegistration<'notification'> {
  create(input: ProviderCreateInput): SlackDmChannel;
}

export const createSlackDmRegistration = (
  deps: SlackDmRegistrationDeps = {},
): SlackDmProviderRegistration => {
  const baseUrl = deps.baseUrl ?? SLACK_DM_API_BASE_URL;
  return {
    id: SLACK_DM_PROVIDER_ID,
    type: 'notification',
    displayName: 'Slack direct messages',
    configSchema: slackDmConfigSchema,
    secretFields: [...slackDmSecretFields],
    serverOwnedConfigFields: [...slackDmServerOwnedFields],
    setupGuidePath: 'packages/integrations/src/providers/slack-dm/setup-guide.md',
    agentTooling: slackDmAgentTooling,
    // Every call goes to the fixed root; the save's host sweep judges it like a typed URL.
    derivedEgressUrls: () => [baseUrl],
    create: (input) =>
      createSlackDmProvider({
        integrationId: input.integrationId,
        config: slackDmConfigSchema.parse({ ...(input.config as object) }),
        secrets: input.secrets,
        redactor: input.redactor,
        baseUrl,
        ...(deps.fetch === undefined ? {} : { fetchImpl: deps.fetch }),
        ...(deps.now === undefined ? {} : { now: deps.now }),
        ...(deps.accountWorkspaces === undefined
          ? {}
          : { accountWorkspaces: deps.accountWorkspaces }),
      }),
  };
};

/** The production registration: Node's `fetch`, `https://slack.com/api`. */
export const slackDmProviderRegistration: SlackDmProviderRegistration = createSlackDmRegistration();

export {
  SLACK_DM_API_BASE_URL,
  type SlackDmConfig,
  slackDmConfigSchema,
  slackDmSecretFields,
  slackDmServerOwnedFields,
  slackTeamIdSchema,
} from './config.js';
export {
  createSlackDmProvider,
  SLACK_DM_CUT_MARK,
  SLACK_DM_MAX_BODY_CHARS,
  SLACK_DM_MAX_CHARS,
  SLACK_DM_PROVIDER_ID,
  type SlackDmChannel,
  slackDmText,
} from './provider.js';
export {
  readAccountWorkspaces,
  type SlackAccountWorkspace,
  type SlackAccountWorkspaceAnswer,
  type SlackAccountWorkspaces,
  SlackWorkspaceMismatchError,
  slackAccountWorkspace,
  verifySlackDmWorkspace,
} from './workspace.js';
