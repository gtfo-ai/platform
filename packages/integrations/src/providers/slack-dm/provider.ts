/**
 * The `slack-dm` personal notification channel (S-31.4, TD-039 decisions 4, 6 and 7): one plain-text
 * direct message to one person's Slack account.
 *
 * It **reuses** the Slack thin client (`../slack/http.ts`, TD-024) under its own provider id: no
 * retry of its own (the executor owns backoff), `redirect: 'error'`, a byte-bounded body, Slack's
 * `200 {ok: false}` mapped by its error slug, and every document redacted in both directions.
 *
 * ## The message (decision 6)
 *
 * `chat.postMessage` with the person's **user id** as `channel` — Slack opens the app's DM with
 * them "if it isn't open already" (<https://docs.slack.dev/reference/methods/chat.postMessage>,
 * read 2026-11-30) — with:
 *
 *  - `mrkdwn: false` — Slack's markup off, so a ticket title's `*` and `_` are characters;
 *  - `unfurl_links: false` and `unfurl_media: false` — no preview of whatever a title links to;
 *  - no `link_names` — Slack's formatting page: automatic mention parsing of top-level `text` is on
 *    only when `link_names` is `1`;
 *  - `&`, `<` and `>` escaped (`escapeSlackText`). Slack's formatting page calls them control
 *    characters "for special parsing" — `<!channel>`, `<@U…>`, `<url|label>` — and does **not**
 *    say that `mrkdwn: false` turns that parsing off, so the escape is applied rather than assumed
 *    unnecessary. An escaped `&lt;` is what Slack's page prescribes for a literal `<`.
 *  - at most **4000 characters** on the wire ({@link SLACK_DM_MAX_CHARS}, the page's "limit the
 *    `text` field to 4,000 characters"). The port accepts a body of at most
 *    {@link SLACK_DM_MAX_BODY_CHARS} — 4000 less the longest subject and the blank line — and refuses
 *    a longer one, so a renderer that reads `capabilities().maxTextChars` never meets a cut. Only
 *    the escape can lengthen it past 4000 (`&` is five characters on the wire); that case is cut
 *    before the bound, never inside an entity, and ends in a visible `…`.
 *
 * ## Who it may be sent to (decision 4)
 *
 * A Slack **user** id (`U…`/`W…`) and nothing else: a channel id (`C…`) is refused before anything
 * is sent, so a mis-resolved address can never post a person's notification into a channel. The
 * recipient is the person's linked `user_identities` row (`@platform/application`'s
 * `slackDmRecipientOf`), never a lookup by email.
 *
 * A send whose Slack answer means *this person cannot be reached* — `channel_not_found` (Slack: "if
 * your app doesn't have permission to enter into a DM"), `user_not_found`, `messages_tab_disabled`,
 * `not_in_channel` — is `forbidden`, which the caller records as an unreachable address
 * (`NotificationChannelPort.send`'s contract). A refusal about the **app** (`missing_scope` and its
 * kin) is `unauthorised` instead, so no person's address is marked for an administrator's fix.
 *
 * ## Not verified, not sent
 *
 * A channel whose `team_id` the server never wrote (the save check did not run or did not finish)
 * refuses every send: the workspace a person's Slack id belongs to is the only thing that makes the
 * id mean that person (TD-039 decision 4).
 */
import {
  bindingSecretRedactor,
  composeSecretRedactors,
  type HealthProbe,
  IntegrationError,
  type IntegrationRef,
  type NotificationCapabilities,
  type NotificationChannelPort,
  type NotificationMessage,
  type NotificationReceipt,
  notificationMessageSchema,
  parseProviderData,
  type SecretRedactor,
} from '@platform/application';
import type { Id } from '@platform/contracts';
import { createSlackHttp, type SlackFetch } from '../slack/http.js';
import { escapeSlackText } from '../slack/mrkdwn.js';
import {
  type AuthTestResponse,
  authTestResponseSchema,
  chatPostMessageResponseSchema,
} from '../slack/schemas.js';
import type { SlackDmConfig } from './config.js';
import type { SlackAccountWorkspaces } from './workspace.js';

export const SLACK_DM_PROVIDER_ID = 'slack-dm';

/** The longest `text` this channel puts on the wire (chat.postMessage's "limit … to 4,000"). */
export const SLACK_DM_MAX_CHARS = 4000;

/** The subject's own bound, mirrored from the port (`NOTIFICATION_SUBJECT_MAX_CHARS`). */
const SUBJECT_MAX_CHARS = 160;

/** Between the subject and the body. */
const SEPARATOR = '\n\n';

/**
 * The longest body the port accepts: the wire bound less the longest subject and the separator, so
 * an accepted message is never cut by its own length — only by the escape (module note).
 */
export const SLACK_DM_MAX_BODY_CHARS = SLACK_DM_MAX_CHARS - SUBJECT_MAX_CHARS - SEPARATOR.length;

/** The visible mark at the end of a message the escape lengthened past the bound. */
export const SLACK_DM_CUT_MARK = '…';

/** A Slack user id — a person, never a channel (`C…`), a group (`G…`) or a DM id (`D…`). */
const SLACK_USER_ID = /^[UW][A-Z0-9]{2,32}$/;

/**
 * Slack's refusals that are about the **app**, not the person — a scope, a workspace policy. The
 * transport maps them to `forbidden`, which on this port means *the person is unreachable*; they are
 * re-raised as `unauthorised` so the caller never marks a person's address for an administrator's
 * fix.
 */
const APP_REFUSALS: ReadonlySet<string> = new Set([
  'missing_scope',
  'no_permission',
  'access_denied',
  'restricted_action',
  'ekm_access_denied',
  'enterprise_is_restricted',
  'forbidden_team',
  'team_access_not_granted',
]);

/** The error slug the transport quoted into its message (`… answered "channel_not_found"`). */
const slugOf = (error: IntegrationError): string | null =>
  /answered "([a-z_]{1,64})"/.exec(error.message)?.[1] ?? null;

/**
 * A send's failure in this port's terms: Slack's *no such DM* (`channel_not_found`,
 * `user_not_found`) and `messages_tab_disabled` are the person being unreachable — `forbidden`, as
 * the transport's `not_in_channel` already is — and an app-side refusal is `unauthorised`. Everything else as it
 * came.
 */
const sendFailure = (error: unknown): unknown => {
  if (!(error instanceof IntegrationError)) {
    return error;
  }
  const slug = slugOf(error);
  const said = error.message.replace(/^slack-dm: /, '');
  // `messages_tab_disabled` is mapped here, not in the shared Slack map: it is only ever an answer
  // to a DM, and the chat provider's mapping stays as it was (unknown slug → `invalid_request`).
  if (error.code === 'not_found' || slug === 'messages_tab_disabled') {
    return new IntegrationError(
      'forbidden',
      SLACK_DM_PROVIDER_ID,
      `${said} — the Slack app cannot reach this person; check that its Messages tab is on and that they are in the workspace`,
      { action: 'send_notification', cause: error },
    );
  }
  if (error.code === 'forbidden' && slug !== null && APP_REFUSALS.has(slug)) {
    return new IntegrationError(
      'unauthorised',
      SLACK_DM_PROVIDER_ID,
      `${said} — the Slack app is not allowed to send this; an administrator checks its scopes and reinstalls it`,
      { action: 'send_notification', cause: error },
    );
  }
  return error;
};

export interface SlackDmChannel extends NotificationChannelPort {
  /**
   * `auth.test` for this channel's bot token: the workspace it belongs to. What the save check
   * compares with the organisation's Slack chat account (TD-039 decision 4).
   */
  readonly workspace: () => Promise<{ readonly teamId: string; readonly team: string | null }>;
}

export interface SlackDmProviderOptions {
  readonly integrationId: Id;
  readonly config: SlackDmConfig;
  readonly secrets: Readonly<Record<string, string>>;
  readonly redactor: SecretRedactor;
  readonly baseUrl: string;
  readonly fetchImpl?: SlackFetch;
  readonly now?: () => string;
  /**
   * The organisation's Slack chat accounts' workspaces, asked at send (S-31.5's re-check). Absent:
   * every recipient is refused — a channel composed without the reader cannot know its scope.
   */
  readonly accountWorkspaces?: SlackAccountWorkspaces;
}

/**
 * The message as it goes on the wire: redacted, escaped, at most {@link SLACK_DM_MAX_CHARS}.
 * Exported for its unit test, which drives both sides of the bound.
 */
export const slackDmText = (message: NotificationMessage, redactor: SecretRedactor): string => {
  // Redacted **before** it is escaped and bounded, so a cut can never leave a secret's fragment.
  const redacted = redactor.redactText(`${message.subject}${SEPARATOR}${message.text}`).value;
  const escaped = escapeSlackText(redacted);
  if (escaped.length <= SLACK_DM_MAX_CHARS) {
    return escaped;
  }
  let cut = escaped.slice(0, SLACK_DM_MAX_CHARS - SLACK_DM_CUT_MARK.length);
  // Never inside an entity: an `&` with no `;` after it is a cut `&amp;`/`&lt;`/`&gt;`.
  const ampersand = cut.lastIndexOf('&');
  if (ampersand !== -1 && !cut.slice(ampersand).includes(';')) {
    cut = cut.slice(0, ampersand);
  }
  // Never between the halves of a surrogate pair.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return `${cut}${SLACK_DM_CUT_MARK}`;
};

export const createSlackDmProvider = (options: SlackDmProviderOptions): SlackDmChannel => {
  const token = options.secrets.bot_token ?? '';
  if (token.length === 0) {
    // Standing rule 14: an empty credential is a refusal, never an anonymous call.
    throw new IntegrationError(
      'invalid_request',
      SLACK_DM_PROVIDER_ID,
      'a Slack direct-message channel needs its bot token; paste it under Settings → Notification channels',
    );
  }
  const redactor = composeSecretRedactors(
    bindingSecretRedactor([{ name: `${SLACK_DM_PROVIDER_ID}:bot_token`, value: token }]),
    options.redactor,
  );
  const http = createSlackHttp({
    baseUrl: options.baseUrl,
    token,
    fetchImpl: options.fetchImpl ?? (globalThis.fetch as unknown as SlackFetch),
    timeoutMs: options.config.request_timeout_ms,
    redactor,
    providerId: SLACK_DM_PROVIDER_ID,
  });
  const ref: IntegrationRef = {
    integrationId: options.integrationId,
    provider: SLACK_DM_PROVIDER_ID,
    type: 'notification',
    host: new URL(options.baseUrl).hostname,
  };
  const now = options.now ?? (() => new Date().toISOString());
  const capabilities: NotificationCapabilities = {
    recipientKind: 'user_id',
    maxTextChars: SLACK_DM_MAX_BODY_CHARS,
    // TD-039 decision 8: the administrator's *Send test* is a DM to their linked Slack account.
    adminTest: 'send_to_self',
  };

  const authTest = async (action: string): Promise<AuthTestResponse> =>
    parseProviderData(
      authTestResponseSchema,
      await http.call({ method: 'auth.test', action, body: {}, encoding: 'form' }),
      { provider: SLACK_DM_PROVIDER_ID, action },
    );

  const refuse = (detail: string): never => {
    throw new IntegrationError('invalid_request', SLACK_DM_PROVIDER_ID, detail, {
      action: 'send_notification',
    });
  };

  return {
    ref,
    capabilities: () => ({ ...capabilities }),

    /**
     * **Still the organisation's workspace?** (S-31.5's required re-check, TD-039 decision 4). The
     * stored `team_id` — the save check's answer — against every live Slack chat account's
     * workspace, asked **now**: a mismatch, an account that cannot be asked, a channel never
     * verified, or no reader composed is `workspace_mismatch` (fail closed). An organisation with
     * no Slack chat account is no refusal: the save stored the token's own workspace, and the
     * people's ids were linked by hand against it.
     */
    recipientScopeRefusal: async () => {
      const saved = options.config.team_id ?? null;
      if (saved === null || options.accountWorkspaces === undefined) {
        return 'workspace_mismatch';
      }
      let answers: readonly { readonly teamId: string | null }[];
      try {
        answers = await options.accountWorkspaces();
      } catch {
        return 'workspace_mismatch';
      }
      return answers.every((answer) => answer.teamId === saved) ? null : 'workspace_mismatch';
    },

    workspace: async () => {
      const identity = await authTest('workspace_check');
      return { teamId: identity.team_id, team: identity.team ?? null };
    },

    testConnection: async (): Promise<HealthProbe> => {
      let identity: AuthTestResponse;
      try {
        identity = await authTest('test_connection');
      } catch (error) {
        // A refused token is the channel's answer, not a failure of the probe (the port's contract).
        if (
          error instanceof IntegrationError &&
          (error.code === 'unauthorised' || error.code === 'forbidden')
        ) {
          return {
            ok: false,
            checked_at: now(),
            detail: redactor.redactText(`${error.code}: ${error.message}`).value,
            token_expires_at: null,
          };
        }
        throw error;
      }
      const saved = options.config.team_id ?? null;
      if (saved !== null && saved !== identity.team_id) {
        return {
          ok: false,
          checked_at: now(),
          detail: `the bot token now belongs to Slack workspace ${identity.team_id}, not ${saved} — the one this channel was saved for; paste the token again so the workspace is checked`,
          token_expires_at: null,
        };
      }
      return {
        ok: true,
        checked_at: now(),
        detail: redactor.redactText(
          `Slack workspace ${identity.team ?? identity.team_id} as ${identity.bot_id == null ? 'a user token' : `bot ${identity.bot_id}`}`,
        ).value,
        token_expires_at: null,
      };
    },

    send: async (message: NotificationMessage): Promise<NotificationReceipt> => {
      const parsed = notificationMessageSchema.safeParse(message);
      if (!parsed.success) {
        // Paths only: the message is platform text, but a refusal never echoes a body.
        return refuse(
          `the message is refused at ${parsed.error.issues.map((issue) => issue.path.join('.') || '(root)').join(', ')}`,
        );
      }
      if (parsed.data.text.length > SLACK_DM_MAX_BODY_CHARS) {
        return refuse(
          `the body is ${parsed.data.text.length} characters; a Slack direct message takes at most ${SLACK_DM_MAX_BODY_CHARS} beside its subject`,
        );
      }
      if (!SLACK_USER_ID.test(parsed.data.recipient)) {
        return refuse(
          'the recipient is not a Slack user id (U… or W…); a personal message is never posted to a channel',
        );
      }
      if ((options.config.team_id ?? null) === null) {
        return refuse(
          'this channel’s Slack workspace was never verified, so a Slack id cannot be trusted to name the person; save the channel again',
        );
      }
      let answer: unknown;
      try {
        answer = await http.call({
          method: 'chat.postMessage',
          action: 'send_notification',
          encoding: 'json',
          body: {
            channel: parsed.data.recipient,
            text: slackDmText(parsed.data, redactor),
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
          },
        });
      } catch (error) {
        throw sendFailure(error);
      }
      const posted = parseProviderData(chatPostMessageResponseSchema, answer, {
        provider: SLACK_DM_PROVIDER_ID,
        action: 'send_notification',
      });
      return { message_id: posted.ts };
    },
  };
};
