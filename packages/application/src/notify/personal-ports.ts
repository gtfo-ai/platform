/**
 * The ports of **personal notifications** — who is told about their own work, on which channel,
 * and what happened to each message (BD-036 and its 2026-11-30 amendment, TD-039 decisions 5–6 and
 * amendment A, S-31.5).
 *
 * A personal notification is one `personal_notifications` row (migration 0125): one person, one
 * channel, one cause, one class. The row is written by the **decision**
 * (`personal-decide.ts`) in the transaction of its cause — `held_until` set when the person's quiet
 * window holds it (S-31.6) — and ended by the **send** (`personal-duty.ts`) — `delivered`,
 * `skipped` with a reason, `failed`, or `would_have` for a shadow task; the send may re-hold it once
 * (`holdUntil`). Nothing else writes it, except the recovery pass's mark and its `failed: stranded`
 * ending (`recovery/personal-notification.ts`).
 */
import type { DomainEvent, Id, IsoDateTime, PersonalNotificationClass } from '@platform/contracts';
import type { IntegrationActionExecutor } from '../integrations/action-executor.js';
import type { SecretRedactor } from '../ports/integrations/audit.js';
import type { NotificationChannelPort } from '../ports/integrations/notification.js';
import type { Transaction } from '../ports/transaction.js';

/** `personal_notifications.status` — the check constraint's five values. */
export type PersonalNotificationStatus =
  | 'pending'
  | 'delivered'
  | 'skipped'
  | 'failed'
  | 'would_have';

/**
 * Why a row was skipped or failed — `personal_notifications.reason`, held to `^[a-z_]{1,64}$` by
 * the table. A closed list so a typo is a compile error rather than a check violation at send.
 */
export type PersonalNotificationReason =
  /** The task has another owner now, or none. */
  | 'owner_changed'
  /** The owner's account is disabled or gone. */
  | 'account_inactive'
  /** The question was answered, the approval decided, the task left the stage or the escalation. */
  | 'no_longer_waiting'
  /** The channel was retired, or this build cannot build its provider. */
  | 'channel_unavailable'
  /** Email: the person's address is not verified (TD-039 decision 4). */
  | 'email_unverified'
  /** Telegram or Slack: the person linked no address on this channel. */
  | 'no_address'
  /** The provider refused the recipient before (a Telegram user who blocked the bot). */
  | 'unreachable'
  /** Slack DM: the channel's workspace is no longer the organisation's Slack account's. */
  | 'workspace_mismatch'
  /** The person turned this class off on this channel after the row was decided. */
  | 'disabled'
  /** The recovery pass re-enqueued it once and it still has no outcome. */
  | 'stranded'
  /** The provider refused the message on each of its tries. */
  | 'provider_refused'
  /** The job spent every try. */
  | 'retries_exhausted';

/** One live notification channel of the organisation — an `integrations` row of type `notification`. */
export interface PersonalChannelRow {
  readonly id: Id;
  /** The provider id (`smtp`, `telegram`, `slack-dm`); the preference is keyed by it. */
  readonly provider: string;
}

/** One stored preference: a class on one provider, on or off. A missing row is the default, on. */
export interface PersonalPreferenceRow {
  readonly notificationClass: PersonalNotificationClass;
  readonly provider: string;
  readonly enabled: boolean;
}

export interface NewPersonalNotification {
  readonly id: Id;
  readonly userId: Id;
  readonly channelId: Id;
  readonly taskId: Id;
  readonly notificationClass: PersonalNotificationClass;
  readonly causeKey: string;
  readonly createdAt: IsoDateTime;
  /** Quiet hours (S-31.6): the window's end when the decision fell inside it, else `null`. */
  readonly heldUntil: IsoDateTime | null;
}

export interface StoredPersonalNotification extends NewPersonalNotification {
  readonly status: PersonalNotificationStatus;
  readonly reason: string | null;
  readonly recoveryAttemptedAt: IsoDateTime | null;
}

/**
 * A person's quiet window (TD-039 amendment B, S-31.6) — `notification_quiet_hours`, times as
 * `HH:MM` (the store normalises PostgreSQL's `HH:MM:SS`), `timeZone` `null` for the organisation's.
 */
export interface StoredQuietHours {
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timeZone: string | null;
}

/** Where a person is reached on a channel, or why they cannot be (TD-039 decision 4). */
export type PersonalRecipient =
  | { readonly kind: 'address'; readonly address: string }
  | {
      readonly kind: 'skip';
      readonly reason: Extract<
        PersonalNotificationReason,
        'email_unverified' | 'no_address' | 'unreachable'
      >;
    };

/**
 * Where a person is reached on an opened channel: an address, or why not — the store's answer, or
 * the channel's own scope refusal (`workspace_mismatch`), asked first.
 */
export type PersonalReach =
  | PersonalRecipient
  | { readonly kind: 'skip'; readonly reason: 'workspace_mismatch' };

/** What a channel addresses a person by — `NotificationCapabilities.recipientKind`. */
export type PersonalRecipientKind = 'email' | 'chat_id' | 'user_id';

/** A row the recovery pass found with no outcome (TD-039 decision 5). */
export interface StrandedPersonalNotification {
  readonly id: Id;
  readonly taskId: Id;
  readonly heldUntil: IsoDateTime | null;
  readonly recoveryAttemptedAt: IsoDateTime | null;
}

export interface PersonalNotificationStore {
  /** The organisation's live notification channels (retired ones excluded), by provider id. */
  liveChannels(tx: Transaction): Promise<readonly PersonalChannelRow[]>;
  /** Whether a channel is still live (not retired, still of type `notification`). */
  channelProvider(tx: Transaction, channelId: Id): Promise<string | null>;
  /** The person's stored preferences; a class × provider with no row is on. */
  preferences(tx: Transaction, userId: Id): Promise<readonly PersonalPreferenceRow[]>;
  /**
   * Inserts the rows, `on conflict (user_id, channel_id, cause_key, class) do nothing`, and answers
   * the ids **this call** inserted — a redelivered cause inserts nothing and is told so.
   */
  record(tx: Transaction, rows: readonly NewPersonalNotification[]): Promise<readonly Id[]>;
  load(tx: Transaction, id: Id): Promise<StoredPersonalNotification | null>;
  /** The person's quiet window, or `null` when they set none (S-31.6). */
  quietHours(tx: Transaction, userId: Id): Promise<StoredQuietHours | null>;
  /**
   * Re-holds a row (S-31.6: the window moved under it) — sets `held_until`, **only while the row is
   * `pending`**, and answers whether this call did.
   */
  holdUntil(
    tx: Transaction,
    input: { readonly id: Id; readonly heldUntil: IsoDateTime },
  ): Promise<boolean>;
  /** `users.status = 'active'`. */
  userActive(tx: Transaction, userId: Id): Promise<boolean>;
  /** The person's address on a channel of this kind, or why there is none. */
  recipient(
    tx: Transaction,
    input: { readonly userId: Id; readonly channelId: Id; readonly kind: PersonalRecipientKind },
  ): Promise<PersonalRecipient>;
  /** Marks a Telegram-style address `unreachable` after the provider refused the recipient. */
  markUnreachable(
    tx: Transaction,
    input: { readonly userId: Id; readonly channelId: Id; readonly at: IsoDateTime },
  ): Promise<void>;
  /**
   * Ends a row **only while it is `pending`** and answers whether this call ended it, so two
   * deliveries of one row (a retry beside the recovery's re-enqueue) record one outcome. One
   * exception keeps the record truthful: a `delivered` or `would_have` outcome replaces a
   * `failed: stranded` ending — the recovery gave up on a job that then did send.
   */
  finish(
    tx: Transaction,
    input: {
      readonly id: Id;
      readonly status: Exclude<PersonalNotificationStatus, 'pending'>;
      readonly reason: PersonalNotificationReason | null;
      readonly at: IsoDateTime;
    },
  ): Promise<boolean>;
  /**
   * Rows still `pending` whose moment — `held_until` when held, else `created_at` — is before
   * `dueBefore`, oldest first (TD-039 decision 5's recovery row).
   */
  stranded(
    tx: Transaction,
    input: {
      readonly dueBefore: IsoDateTime;
      /** An attempted row is returned only once its attempt is older than this (the ending). */
      readonly attemptedBefore: IsoDateTime;
      readonly limit: number;
    },
  ): Promise<readonly StrandedPersonalNotification[]>;
  /** Stamps the recovery's one attempt, only while unstamped and pending; answers whether it did. */
  markRecoveryAttempt(
    tx: Transaction,
    input: { readonly id: Id; readonly at: IsoDateTime },
  ): Promise<boolean>;
}

/**
 * A channel opened for one call (TD-039 decisions 1–2): its adapter, built with **its own**
 * credentials, and the redactor that carries them composed over the platform's patterns. `null`
 * from {@link PersonalChannels.open} for a channel that is retired, gone, or of a provider this
 * build cannot build.
 */
export interface OpenedPersonalChannel {
  readonly channel: NotificationChannelPort;
  readonly redactor: SecretRedactor;
  readonly provider: string;
}

/** How the send reaches a channel — composed by the server, outside every transaction. */
export interface PersonalChannels {
  /** The process's one executor: audit, rate limit, egress check, shadow guard. */
  readonly executor: IntegrationActionExecutor;
  open(channelId: Id): Promise<OpenedPersonalChannel | null>;
}

/** What the decision and the send need beyond the pipeline's own collaborators. */
export interface PersonalNotificationOptions {
  readonly store: PersonalNotificationStore;
  readonly channels: PersonalChannels;
  /** The cause event, read back by position for the send's text and its re-check. */
  readonly readEvent: (position: number) => Promise<{ readonly event: DomainEvent } | null>;
}
