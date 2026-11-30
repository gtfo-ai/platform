/**
 * The **Notification channel** type port — a personal notification to one person (BD-036,
 * TD-039 decisions 1 and 6, M31).
 *
 * A channel is an organisation's `integrations` row of type `notification` (`smtp`, `telegram`,
 * `slack-dm`), configured once by an administrator who pastes its credential, and never bound to a
 * project. Its port does two things: `send` one plain-text message to one recipient, and the shared
 * read-only `testConnection` — TD-039's `probe`, spelled with the name every type port already
 * carries so the prober and the executor treat it like any other probe.
 *
 * Both calls go through `IntegrationActionExecutor` at the caller (TD-039: the executor's audit,
 * rate limit, egress check and shadow guard apply unchanged): `send` as a **mutating** action
 * (`send_notification`), so a shadow task's message is `would_have`; `testConnection` as a read.
 *
 * **Everything here is plain text** (decision 6): no HTML part, no `parse_mode`, no `mrkdwn`. A
 * message is the platform's text with the untrusted parts already redacted and bounded by its
 * renderer (S-31.5); the port bounds what it accepts again, so an adapter is never handed a subject
 * that could carry a header.
 */
import { nonEmptyStringSchema } from '@platform/contracts';
import * as z from 'zod';
import type { IntegrationPort } from './common.js';

/** A subject line: one line, bounded — every header value is (decision 6). */
export const NOTIFICATION_SUBJECT_MAX_CHARS = 160;

/** The longest body any channel accepts: Slack's 4000 (Telegram's is 4096, email's larger). */
export const NOTIFICATION_TEXT_MAX_CHARS = 4000;

/** C0 and C1 controls and DEL, which no header value and no subject may carry. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the controls are what the check refuses.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

export const notificationMessageSchema = z.strictObject({
  /**
   * Where the channel delivers it: an email address, a Telegram chat id, a Slack user id. The
   * platform resolves it (TD-039 decision 4); the adapter never looks one up.
   */
  recipient: nonEmptyStringSchema.max(320),
  subject: z
    .string()
    .min(1)
    .max(NOTIFICATION_SUBJECT_MAX_CHARS)
    .refine((value) => !CONTROL_CHARACTERS.test(value), {
      message: 'a subject carries no line break and no control character',
    }),
  /** Plain text. Never rendered as markup by the adapter (BD-022). */
  text: z.string().min(1).max(NOTIFICATION_TEXT_MAX_CHARS),
});

export type NotificationMessage = z.infer<typeof notificationMessageSchema>;

/** What a delivered message left behind at the provider, if it says. */
export const notificationReceiptSchema = z.strictObject({
  /** The provider's id for the message, or `null` when it gives none. Never shown as markup. */
  message_id: z.string().max(255).nullable(),
});

export type NotificationReceipt = z.infer<typeof notificationReceiptSchema>;

export interface NotificationCapabilities {
  /** What a recipient is on this channel. */
  readonly recipientKind: 'email' | 'chat_id' | 'user_id';
  /** The provider's own body bound, at most {@link NOTIFICATION_TEXT_MAX_CHARS}. */
  readonly maxTextChars: number;
  /**
   * What the administrator's *Send test* does (TD-039 decision 8): `send_to_self` delivers a real
   * message to the administrator's own address (email, a Slack DM), `probe` asks the provider's
   * read-only `testConnection` (Telegram's `getMe`, where the administrator may have no linked
   * chat). Absent is `probe`.
   */
  readonly adminTest?: 'probe' | 'send_to_self';
}

export interface NotificationChannelPort extends IntegrationPort<NotificationCapabilities> {
  /**
   * Delivers one message to one recipient.
   *
   * @throws {IntegrationError} `forbidden` when the provider refuses the recipient (a Telegram user
   * who blocked the bot, a Slack member the app cannot reach), `unauthorised` when it refuses the
   * channel's own credential or the app's permissions (a Slack app's missing scope, S-31.4) — an
   * administrator's fix, never the recipient's — `unavailable` for an outage, `invalid_request` for
   * a message this port's schema or the provider's own bound refuses (a body over
   * `capabilities().maxTextChars`, which a renderer reads rather than assuming the port's bound). The error's text must carry no credential: the caller's executor redacts it
   * with the channel's secrets, and an adapter that puts a token in a URL (Telegram) never puts
   * that URL in an error.
   */
  readonly send: (message: NotificationMessage) => Promise<NotificationReceipt>;
  /**
   * **Is this channel still allowed to address the people the platform knows?** (S-31.5, from the
   * S-31.4 review) — asked by the `notify_personal` duty before a send, outside any transaction.
   * `null` is yes; `'workspace_mismatch'` is the Slack DM channel's answer when the workspace its
   * stored `team_id` names is no longer the organisation's Slack chat account's — a member id linked
   * in one workspace must never be messaged in another (TD-039 decision 4). **Required** — it fails
   * closed: a channel whose recipients carry no such scope (email, Telegram, the fake) answers
   * `null` by declaring so, rather than by forgetting to.
   */
  readonly recipientScopeRefusal: () => Promise<'workspace_mismatch' | null>;
}
