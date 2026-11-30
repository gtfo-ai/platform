/**
 * An in-memory {@link PersonalNotificationStore} and a recording channel — technical/10: fakes are
 * first-class code (S-31.5). What the personal notifications' unit tier and the pipeline harness
 * run against; `PostgresPersonalNotificationStore` is held to the same behaviour by
 * `test/integration/notify/personal-notifications.integration.test.ts`.
 *
 * ## Divergence register — a fake may be stricter than the real adapter, never kinder
 *
 * | # | Divergence | Direction | Justification |
 * |---|---|---|---|
 * | 1 | No transaction isolation: a `Transaction` handle is accepted and ignored. | **kinder** | As every memory store here; the decision's idempotency is the unique key, asserted on PostgreSQL by the integration test. |
 * | 2 | `record` keys `(userId, channelId, causeKey, class)` as a string; PostgreSQL's unique index. | **same** | Both answer only the ids this call inserted. |
 * | 3 | Users, channels, addresses and preferences are seeded by the test; there are no foreign keys. | **kinder, stated** | No caller writes a row for a user or a channel it did not read. |
 * | 4 | `stranded` orders by insertion; the SQL adapter by the row's moment. | **different** | Neither order is part of the contract. |
 * | 5 | The channel delivers every message to an in-memory log; `failure` scripts `unavailable` or `forbidden`. | **kinder, stated** | The real adapters are S-31.2–S-31.4's, each with its own contract suite; this is the port, not a provider. |
 */
import type { Id, IsoDateTime, PersonalNotificationClass } from '@platform/contracts';
import type { IntegrationActionExecutor } from '../integrations/action-executor.js';
import { exactSecretRedactor } from '../integrations/redaction.js';
import type {
  NewPersonalNotification,
  PersonalChannelRow,
  PersonalChannels,
  PersonalNotificationReason,
  PersonalNotificationStatus,
  PersonalNotificationStore,
  PersonalPreferenceRow,
  PersonalRecipient,
  StoredPersonalNotification,
  StoredQuietHours,
} from '../notify/personal-ports.js';
import { IntegrationError } from '../ports/integrations/common.js';
import type {
  NotificationCapabilities,
  NotificationMessage,
} from '../ports/integrations/notification.js';

interface MemoryUser {
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly active: boolean;
}

export interface MemoryPersonalNotificationStore extends PersonalNotificationStore {
  /** Every row, oldest first, as it is now. */
  readonly rows: readonly (StoredPersonalNotification & {
    readonly finishedAt: IsoDateTime | null;
  })[];
  seedChannel(channel: PersonalChannelRow & { readonly retired?: boolean }): void;
  retireChannel(channelId: Id): void;
  seedUser(userId: Id, user: Partial<MemoryUser>): void;
  setPreference(row: PersonalPreferenceRow & { readonly userId: Id }): void;
  seedAddress(input: {
    readonly userId: Id;
    readonly channelId: Id;
    readonly address: string;
  }): void;
  /** Sets a row's `held_until` directly, whatever its status — a test's own setup. */
  hold(id: Id, until: IsoDateTime): void;
  /** Sets (or, with `null`, clears) a person's quiet window — what the settings route stores. */
  setQuietHours(userId: Id, window: StoredQuietHours | null): void;
}

export const createMemoryPersonalNotificationStore = (): MemoryPersonalNotificationStore => {
  const channels = new Map<Id, PersonalChannelRow & { retired: boolean }>();
  const users = new Map<Id, MemoryUser>();
  const preferences = new Map<string, PersonalPreferenceRow & { readonly userId: Id }>();
  const addresses = new Map<string, { address: string; status: 'linked' | 'unreachable' }>();
  const rows: (StoredPersonalNotification & { finishedAt: IsoDateTime | null })[] = [];
  const quiet = new Map<Id, StoredQuietHours>();
  const keys = new Set<string>();

  const keyOf = (row: NewPersonalNotification) =>
    `${row.userId}|${row.channelId}|${row.causeKey}|${row.notificationClass}`;
  const find = (id: Id) => rows.find((row) => row.id === id);
  const replace = (
    id: Id,
    patch: Partial<StoredPersonalNotification & { finishedAt: IsoDateTime | null }>,
  ): void => {
    const index = rows.findIndex((row) => row.id === id);
    const current = rows[index];
    if (current !== undefined) {
      rows[index] = { ...current, ...patch };
    }
  };

  return {
    get rows() {
      return rows.map((row) => structuredClone(row));
    },
    seedChannel: (channel) => {
      channels.set(channel.id, { ...channel, retired: channel.retired ?? false });
    },
    retireChannel: (channelId) => {
      const channel = channels.get(channelId);
      if (channel !== undefined) {
        channels.set(channelId, { ...channel, retired: true });
      }
    },
    seedUser: (userId, user) => {
      const current = users.get(userId) ?? { email: null, emailVerified: false, active: true };
      users.set(userId, { ...current, ...user });
    },
    setPreference: (row) => {
      preferences.set(`${row.userId}|${row.notificationClass}|${row.provider}`, row);
    },
    seedAddress: (input) => {
      addresses.set(`${input.userId}|${input.channelId}`, {
        address: input.address,
        status: 'linked',
      });
    },
    hold: (id, until) => replace(id, { heldUntil: until }),
    setQuietHours: (userId, window) => {
      if (window === null) {
        quiet.delete(userId);
      } else {
        quiet.set(userId, window);
      }
    },
    quietHours: async (_tx, userId) => quiet.get(userId) ?? null,
    holdUntil: async (_tx, input) => {
      const row = find(input.id);
      if (row === undefined || row.status !== 'pending') {
        return false;
      }
      replace(input.id, { heldUntil: input.heldUntil });
      return true;
    },

    liveChannels: async () =>
      [...channels.values()]
        .filter((channel) => !channel.retired)
        .map(({ id, provider }) => ({ id, provider })),
    channelProvider: async (_tx, channelId) => {
      const channel = channels.get(channelId);
      return channel === undefined || channel.retired ? null : channel.provider;
    },
    preferences: async (_tx, userId) =>
      [...preferences.values()]
        .filter((row) => row.userId === userId)
        .map(({ notificationClass, provider, enabled }) => ({
          notificationClass: notificationClass as PersonalNotificationClass,
          provider,
          enabled,
        })),
    record: async (_tx, entries) => {
      const inserted: Id[] = [];
      for (const entry of entries) {
        const key = keyOf(entry);
        if (keys.has(key)) {
          continue;
        }
        keys.add(key);
        rows.push({
          ...entry,
          status: 'pending',
          reason: null,
          recoveryAttemptedAt: null,
          finishedAt: null,
        });
        inserted.push(entry.id);
      }
      return inserted;
    },
    load: async (_tx, id) => {
      const row = find(id);
      if (row === undefined) {
        return null;
      }
      const { finishedAt: _finished, ...stored } = row;
      return structuredClone(stored);
    },
    userActive: async (_tx, userId) => users.get(userId)?.active ?? true,
    recipient: async (_tx, input): Promise<PersonalRecipient> => {
      if (input.kind === 'email') {
        const user = users.get(input.userId);
        if (user?.email === null || user?.email === undefined || !user.emailVerified) {
          return { kind: 'skip', reason: 'email_unverified' };
        }
        return { kind: 'address', address: user.email };
      }
      const address = addresses.get(`${input.userId}|${input.channelId}`);
      if (address === undefined) {
        return { kind: 'skip', reason: 'no_address' };
      }
      return address.status === 'unreachable'
        ? { kind: 'skip', reason: 'unreachable' }
        : { kind: 'address', address: address.address };
    },
    markUnreachable: async (_tx, input) => {
      const key = `${input.userId}|${input.channelId}`;
      const address = addresses.get(key);
      if (address !== undefined) {
        addresses.set(key, { ...address, status: 'unreachable' });
      }
    },
    finish: async (_tx, input) => {
      const row = find(input.id);
      const replacesStranded =
        row?.status === 'failed' &&
        row.reason === 'stranded' &&
        (input.status === 'delivered' || input.status === 'would_have');
      if (row === undefined || (row.status !== 'pending' && !replacesStranded)) {
        return false;
      }
      replace(input.id, {
        status: input.status as PersonalNotificationStatus,
        reason: input.reason as PersonalNotificationReason | null,
        finishedAt: input.at,
      });
      return true;
    },
    stranded: async (_tx, input) =>
      rows
        .filter(
          (row) =>
            row.status === 'pending' &&
            Date.parse(row.heldUntil ?? row.createdAt) < Date.parse(input.dueBefore) &&
            (row.recoveryAttemptedAt === null ||
              Date.parse(row.recoveryAttemptedAt) < Date.parse(input.attemptedBefore)),
        )
        .slice(0, input.limit)
        .map((row) => ({
          id: row.id,
          taskId: row.taskId,
          heldUntil: row.heldUntil,
          recoveryAttemptedAt: row.recoveryAttemptedAt,
        })),
    markRecoveryAttempt: async (_tx, input) => {
      const row = find(input.id);
      if (row === undefined || row.status !== 'pending' || row.recoveryAttemptedAt !== null) {
        return false;
      }
      replace(input.id, { recoveryAttemptedAt: input.at });
      return true;
    },
  };
};

/** One message a memory channel delivered. */
export interface MemoryPersonalMessage extends NotificationMessage {
  readonly channelId: Id;
}

export interface MemoryPersonalChannels extends PersonalChannels {
  /** Every message delivered, in order, across every channel. */
  readonly delivered: readonly MemoryPersonalMessage[];
  /** Scripts the next sends of a channel to throw (`unavailable`, or `forbidden` for the recipient). */
  fail(channelId: Id, failure: 'unavailable' | 'forbidden' | 'invalid_request' | null): void;
  /** Scripts a channel's `recipientScopeRefusal` (Slack DM's workspace re-check); `null` clears it. */
  refuseScope(channelId: Id, reason: 'workspace_mismatch' | null): void;
  /** How every channel addresses a person. @default 'email' */
  recipientKind: NotificationCapabilities['recipientKind'];
}

/**
 * Channels that deliver to an in-memory log, through the executor a test hands it — so the audit,
 * the shadow guard and the idempotency store are production's. `open` answers `null` for a channel
 * the store calls retired or never saw.
 */
export const createMemoryPersonalChannels = (input: {
  readonly executor: IntegrationActionExecutor;
  readonly store: Pick<PersonalNotificationStore, 'channelProvider'>;
}): MemoryPersonalChannels => {
  const delivered: MemoryPersonalMessage[] = [];
  const failures = new Map<Id, 'unavailable' | 'forbidden' | 'invalid_request'>();
  const scopes = new Map<Id, 'workspace_mismatch'>();
  const channels: MemoryPersonalChannels = {
    executor: input.executor,
    get delivered() {
      return [...delivered];
    },
    recipientKind: 'email',
    refuseScope: (channelId, reason) => {
      if (reason === null) {
        scopes.delete(channelId);
      } else {
        scopes.set(channelId, reason);
      }
    },
    fail: (channelId, failure) => {
      if (failure === null) {
        failures.delete(channelId);
      } else {
        failures.set(channelId, failure);
      }
    },
    open: async (channelId) => {
      const provider = await input.store.channelProvider({} as never, channelId);
      if (provider === null) {
        return null;
      }
      return {
        provider,
        redactor: exactSecretRedactor([]),
        channel: {
          ref: { integrationId: channelId, provider, type: 'notification', host: null },
          capabilities: () => ({ recipientKind: channels.recipientKind, maxTextChars: 4000 }),
          testConnection: async () => ({
            ok: true,
            checked_at: new Date(0).toISOString(),
            detail: 'memory channel',
            token_expires_at: null,
          }),
          recipientScopeRefusal: async () => scopes.get(channelId) ?? null,
          send: async (message) => {
            const failure = failures.get(channelId);
            if (failure !== undefined) {
              throw new IntegrationError(
                failure,
                provider,
                `the memory channel answers ${failure}`,
              );
            }
            delivered.push({ ...message, channelId });
            return { message_id: `memory-${delivered.length}` };
          },
        },
      };
    },
  };
  return channels;
};
