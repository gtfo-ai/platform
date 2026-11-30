/**
 * The `slack-dm` personal notification channel's configuration (S-31.4, TD-039 decisions 3–4).
 *
 * One credential and one fact:
 *
 *  - `bot_token` (`xoxb-…`) — **pasted once** by an administrator through the notification-channel
 *    door (BD-036 decision 3) and sealed; never stored here. It is usually the same Slack app's bot
 *    token as the organisation's chat account, after the app is reinstalled with the Messages tab on
 *    (`setup-guide.md`).
 *  - `team_id` — the workspace that token belongs to, **written by the server** at save from
 *    `auth.test` and compared with the organisation's Slack chat account (`409
 *    slack_workspace_mismatch`), because a `user_identities` row names a Slack member id and no
 *    workspace. It is `serverOwnedConfigFields` on the registration: a write that names it is
 *    refused, and the form never offers it.
 *
 * **No `base_url`.** TD-039 decision 3: Slack's host is fixed in the provider and not settable — the
 * operator still declares `slack.com` on `APP_INTEGRATION_HOSTS`, and the registration's
 * `derivedEgressUrls` is what makes the save refuse an undeclared one. The only way to point the
 * client elsewhere is the registration factory's `baseUrl`, which a test and the replay transport
 * use and no request can reach.
 */
import * as z from 'zod';

/** Where every call goes, unless a test builds the registration with another root. */
export const SLACK_DM_API_BASE_URL = 'https://slack.com/api';

/** A Slack workspace id: `T…` (an Enterprise Grid org is `E…`). */
export const slackTeamIdSchema = z
  .string()
  .regex(/^[TE][A-Z0-9]{2,32}$/, 'expected a Slack team id such as T0FAKETEAM1');

export const slackDmConfigSchema = z.strictObject({
  /**
   * The workspace the bot token answered `auth.test` for at save — the server's, never a person's.
   * `null` until the save check has run, and a channel without it refuses to send.
   */
  team_id: slackTeamIdSchema.nullish(),
  /** Per-request timeout in milliseconds; 0 disables it (the replay harness has no network). */
  request_timeout_ms: z.int().nonnegative().max(120_000).default(15_000),
  /** Secret. `xoxb-…`, pasted once; sealed into `secrets`, never stored in `config`. */
  bot_token: z.string().min(1).max(4096).nullish(),
});

export type SlackDmConfig = z.output<typeof slackDmConfigSchema>;

/** Config fields whose values are sealed into `secrets`. */
export const slackDmSecretFields = ['bot_token'] as const;

/** Config fields only the server writes (the save check's answer). */
export const slackDmServerOwnedFields = ['team_id'] as const;
