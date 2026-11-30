/**
 * `FakeNotificationChannel` — the in-memory personal notification channel (TD-039 decision 1, M31).
 *
 * It is what S-31.1's door is tested against (no real notification provider ships until S-31.2),
 * what the `NotificationChannelPort` contract suite runs against, and what S-31.5's decision and
 * send are built against. It is **not** a shipped provider: it lives outside `providers/` (so no
 * provider-directory census counts it) and outside `SHIPPED_PROVIDERS`; a test composes it through
 * {@link FAKE_NOTIFICATION_CATALOGUE_ENTRY} and {@link fakeNotificationRegistration}.
 *
 * Its configuration is shaped like SMTP's on purpose: a **bare host** (`mail.example.test`), not a
 * URL — the shape the write-time host sweep misses unless the provider declares it through
 * `derivedEgressUrls`, which this one does, so the `403 integration_host_not_permitted` path of the
 * door is exercised the way SMTP will need it.
 *
 * ## Known divergences from a real channel
 *
 * The rule: **a fake may be stricter than the real adapter, never kinder.**
 *
 *  1. **Harsher — a scripted failure echoes the credential.** `failure: 'throw'` makes
 *     `testConnection` and `send` throw an `IntegrationError` whose message quotes the channel's
 *     password verbatim, the way an SMTP server's `535` or a client's request dump can. So a test
 *     that finds no credential downstream has proven the *caller's* redaction (the executor's, the
 *     route's), not a polite fake. `failure: 'answer'` makes the probe answer `ok: false` with the
 *     credential in its detail **redacted by the fake's own redactor**, as `healthProbeSchema`
 *     obliges every provider to.
 *  2. **Stricter — `send` parses the message with the port's schema** and refuses a subject with a
 *     line break or a body over the bound (`invalid_request`). A real adapter would truncate or
 *     encode; refusing makes a renderer that forgot its bounds fail here first.
 *  3. **Stricter — an empty password is a refusal at construction** (standing rule 14: an empty
 *     credential is a refusal, never an anonymous login).
 *  4. **Different — `host` on its ref is `null`**: the fake opens no socket, so the executor's
 *     call-time egress check has nothing to decide (`IntegrationRef.host`'s rule for fakes). The
 *     **write-time** check still sees the configured host through `derivedEgressUrls`.
 *  5. **Kinder, stated — no rate limit, no quota, no unreachable recipient** unless a test scripts
 *     `unreachable`, which makes `send` to that recipient a `forbidden` (Telegram's blocked bot).
 *  6. **Different — message ids are sequential** (`fake-1`, `fake-2`, …).
 *  7. **Different — two credential fields, `password` and `signing_key`**, so omit = keep is proven
 *     on a channel whose other credential survives a rotation; only `password` is ever quoted.
 *  8. **Scripted — `adminTest`** (S-31.2): absent, *Send test* asks the probe (S-31.1's shape);
 *     `send_to_self` makes it a real `send` to the administrator, as the `smtp` channel's is, so the
 *     integration tier drives that branch with a channel that records what it delivered.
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
  type SecretRedactor,
} from '@platform/application';
import type { Id } from '@platform/contracts';
import * as z from 'zod';
import type { ProviderCatalogueEntry } from '../catalogue.js';
import { catalogueEntryOf } from '../catalogue.js';
import type { ProviderRegistration } from '../registry.js';

export const FAKE_NOTIFICATION_PROVIDER = 'fake-notification';

/** A bare host name, as SMTP's will be: letters, digits, dots and hyphens. */
const bareHostSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i,
    'expected a host name',
  );

export const fakeNotificationConfigSchema = z.strictObject({
  host: bareHostSchema,
  sender: z.string().min(1).max(160).default('Agentic'),
  /** The credential — a secret field, sealed into `secrets`, never stored in `config`. */
  password: z.string().min(1).max(4096),
  /**
   * A second credential field, so a change that rotates one field and keeps the other is testable
   * (omit = keep, TD-039 decision 2) — the shape SMTP's user and password will have.
   */
  signing_key: z.string().min(1).max(4096),
});

export interface FakeNotificationOptions {
  readonly integrationId: Id;
  readonly host: string;
  readonly password: string;
  readonly redactor: SecretRedactor;
  /** A scripted failure — see divergence 1. Absent: every call succeeds. */
  readonly failure?: 'throw' | 'answer';
  /** Recipients the provider refuses (divergence 5). */
  readonly unreachable?: readonly string[];
  /**
   * What the administrator's *Send test* does with this channel (divergence 8). Absent: `probe`,
   * as S-31.1 built it; `send_to_self` makes it the email channel's real send.
   */
  readonly adminTest?: 'probe' | 'send_to_self';
  /**
   * Where delivered messages are kept — shared across every adapter a registration builds (S-31.5:
   * the loader builds one per call, so a test reads the log it handed the registration). Absent:
   * this adapter's own.
   */
  readonly log?: (NotificationMessage & { readonly message_id: string })[];
  readonly now?: () => string;
}

export interface FakeNotificationChannel extends NotificationChannelPort {
  /** Every message delivered, in order — what a test asserts a person received. */
  readonly delivered: () => readonly (NotificationMessage & { readonly message_id: string })[];
}

export const createFakeNotificationChannel = (
  options: FakeNotificationOptions,
): FakeNotificationChannel => {
  if (options.password.length === 0) {
    throw new IntegrationError(
      'invalid_request',
      FAKE_NOTIFICATION_PROVIDER,
      'a notification channel needs its credential; an empty one is refused',
    );
  }
  const ref: IntegrationRef = {
    integrationId: options.integrationId,
    provider: FAKE_NOTIFICATION_PROVIDER,
    type: 'notification',
    host: null,
  };
  const redactor = composeSecretRedactors(
    bindingSecretRedactor([
      { name: `${FAKE_NOTIFICATION_PROVIDER}:password`, value: options.password },
    ]),
    options.redactor,
  );
  const now = options.now ?? (() => new Date().toISOString());
  const unreachable = new Set(options.unreachable ?? []);
  const log: (NotificationMessage & { readonly message_id: string })[] = options.log ?? [];
  /** The provider's own words on a failure — the credential in them, as divergence 1 says. */
  const failureText = (): string =>
    `535 authentication failed for ${options.host} with password ${options.password}`;

  return {
    ref,
    capabilities: (): NotificationCapabilities => ({
      recipientKind: 'email',
      maxTextChars: 4000,
      ...(options.adminTest === undefined ? {} : { adminTest: options.adminTest }),
    }),
    testConnection: async (): Promise<HealthProbe> => {
      if (options.failure === 'throw') {
        throw new IntegrationError('unauthorised', FAKE_NOTIFICATION_PROVIDER, failureText());
      }
      if (options.failure === 'answer') {
        return {
          ok: false,
          checked_at: now(),
          detail: redactor.redactText(failureText()).value,
          token_expires_at: null,
        };
      }
      return {
        ok: true,
        checked_at: now(),
        detail: `${options.host} accepted the credential`,
        token_expires_at: null,
      };
    },
    send: async (message: NotificationMessage): Promise<NotificationReceipt> => {
      const parsed = notificationMessageSchema.safeParse(message);
      if (!parsed.success) {
        throw new IntegrationError(
          'invalid_request',
          FAKE_NOTIFICATION_PROVIDER,
          `the message is refused at ${parsed.error.issues.map((issue) => issue.path.join('.') || '(root)').join(', ')}`,
        );
      }
      if (options.failure === 'throw') {
        throw new IntegrationError('unavailable', FAKE_NOTIFICATION_PROVIDER, failureText());
      }
      if (unreachable.has(parsed.data.recipient)) {
        throw new IntegrationError(
          'forbidden',
          FAKE_NOTIFICATION_PROVIDER,
          'the recipient refuses messages from this channel',
        );
      }
      const messageId = `fake-${log.length + 1}`;
      log.push({ ...parsed.data, message_id: messageId });
      return { message_id: messageId };
    },
    // An email-shaped channel: its recipients carry no workspace scope (S-31.5).
    recipientScopeRefusal: async () => null,
    delivered: () => [...log],
  };
};

/**
 * The fake as a registration — what a test hands the door and the *Send test* in place of the
 * shipped notification providers. `configSchema` carries the credential field, as every real
 * registration's does; the catalogue judges the account's document without it.
 */
export const fakeNotificationRegistration = (
  script: Pick<FakeNotificationOptions, 'failure' | 'unreachable' | 'adminTest' | 'log'> = {},
): ProviderRegistration<'notification'> => ({
  id: FAKE_NOTIFICATION_PROVIDER,
  type: 'notification',
  displayName: 'Fake notification channel',
  configSchema: fakeNotificationConfigSchema,
  secretFields: ['password', 'signing_key'],
  setupGuidePath: 'packages/integrations/src/notification/fake-setup-guide.md',
  agentTooling: null,
  derivedEgressUrls: (config) =>
    typeof config.host === 'string' && bareHostSchema.safeParse(config.host).success
      ? [`https://${config.host}`]
      : [],
  create: (input) => {
    const config = fakeNotificationConfigSchema.parse({ ...(input.config as object) });
    return createFakeNotificationChannel({
      integrationId: input.integrationId,
      host: config.host,
      password: config.password,
      redactor: input.redactor,
      ...script,
    });
  },
});

/** The fake's catalogue entry: what the door reads its fields, defaults and host sweep from. */
export const FAKE_NOTIFICATION_CATALOGUE_ENTRY: ProviderCatalogueEntry = catalogueEntryOf(
  fakeNotificationRegistration(),
);
