/**
 * Building a personal notification channel's adapter, and the platform's own emails over the
 * `smtp` channel (TD-039 decisions 2, 4 and 8, S-31.2).
 *
 * {@link buildNotificationChannel} is the one place a stored channel becomes a callable adapter:
 * its sealed credentials opened, its redactor composed over them, its configuration parsed by the
 * provider's own schema with the credentials merged in. The administrator's *Send test*
 * (`routes/notification-channels.ts`) and the emails below both use it.
 *
 * {@link createPlatformEmail} sends the platform's two emails that are not notifications about a
 * task: the *Verify your email* link (Better Auth's `sendVerificationEmail`, `auth/better-auth.ts`)
 * — **the one email the platform deliberately sends to an address that is not verified yet**, to the
 * signed-in person's own address and nowhere else — and nothing else today. Each goes through
 * `IntegrationActionExecutor` (`sendThroughNotificationChannel`), so it leaves one
 * `integration_actions` row whose payload names the purpose and never the message: a verification
 * email's body carries a bearer token no redactor knows.
 */
import {
  bindingSecretRedactor,
  composeSecretRedactors,
  IntegrationError,
  type NotificationChannelPort,
  type SecretRedactor,
  sendThroughNotificationChannel,
} from '@platform/application';
import { secrets as secretAdapters } from '@platform/infrastructure';
import { HttpError } from './errors.js';
import type { Database } from './queries/identity-queries.js';
import {
  listNotificationChannelRows,
  type NotificationChannelRow,
  openChannelSecrets,
} from './queries/notification-channel-queries.js';
import { writeIntegrationHealth } from './queries/onboarding-queries.js';
import type { NotificationChannelTesting } from './routes/notification-channels.js';

/** The provider id of the email channel (TD-039 decision 1: `name` = provider id). */
export const EMAIL_CHANNEL_PROVIDER = 'smtp';

export interface BuiltNotificationChannel {
  readonly channel: NotificationChannelPort;
  /** The channel's own credentials over the platform's patterns (TD-012 steps 1–2). */
  readonly redactor: SecretRedactor;
}

/**
 * A stored channel as a callable adapter.
 *
 * @throws {HttpError} 409 `provider_not_shipped` when this build cannot build the row's provider,
 * 409 `invalid_integration_config` naming the paths (never a value: the merged document holds the
 * credential) when the stored configuration and credentials do not parse.
 */
export const buildNotificationChannel = async (input: {
  readonly database: Database;
  readonly secretKey: secretAdapters.SecretKey;
  readonly testing: NotificationChannelTesting;
  readonly row: NotificationChannelRow;
}): Promise<BuiltNotificationChannel> => {
  const { row } = input;
  const registration = input.testing.registrations.find((entry) => entry.id === row.provider);
  if (registration === undefined) {
    throw new HttpError(
      409,
      'provider_not_shipped',
      `channel ${row.id} names provider "${row.provider}", which this build cannot build`,
    );
  }
  const values = await openChannelSecrets(input.database, input.secretKey, row);
  const redactor = composeSecretRedactors(
    bindingSecretRedactor(
      Object.entries(values).map(([field, value]) => ({
        name: `${row.provider}:${row.id}:${field}`,
        value,
      })),
    ),
    input.testing.platformRedactor,
  );
  const parsed = registration.configSchema.safeParse({ ...row.config, ...values });
  if (!parsed.success) {
    // Paths only: the merged document holds the credential.
    const paths = parsed.error.issues.map((issue) => issue.path.join('.') || '(root)');
    throw new HttpError(
      409,
      'invalid_integration_config',
      `channel ${row.id}'s stored configuration and credentials do not parse at ${paths.join(', ')}; change it with PATCH /api/org/notification-channels/${row.id}`,
      paths.map((path) => ({ path, message: 'refused by the provider schema' })),
    );
  }
  const channel: NotificationChannelPort = registration.create({
    integrationId: row.id as never,
    config: parsed.data,
    secrets: values,
    redactor,
  });
  return { channel, redactor };
};

/** The live email channel's row, or `undefined` when none is set up (or it was removed). */
export const findLiveEmailChannel = async (
  database: Database,
  provider: string = EMAIL_CHANNEL_PROVIDER,
): Promise<NotificationChannelRow | undefined> =>
  (await listNotificationChannelRows(database)).find(
    (row) => row.provider === provider && row.retiredAt === null,
  );

/** No email channel is set up, so the platform has no way to send an email. */
export class EmailChannelNotConfiguredError extends Error {
  constructor() {
    super(
      'no email channel is set up, so the platform cannot send an email; an administrator sets one up under Settings → Notification channels',
    );
    this.name = 'EmailChannelNotConfiguredError';
  }
}

/** The verification email's words — platform text, plain, with the one link Better Auth built. */
export const verificationEmailText = (input: {
  readonly url: string;
  readonly instance: string;
}): { readonly subject: string; readonly text: string } => ({
  subject: 'Verify your email address for Agentic',
  text: [
    `Someone — most likely you — asked Agentic at ${input.instance} to verify this email address.`,
    '',
    'Open this link within one hour to confirm it is yours:',
    input.url,
    '',
    'Once it is verified, Agentic can email you when your own work needs you.',
    'If you did not ask for this, ignore this email: nothing changes.',
  ].join('\n'),
});

export interface PlatformEmail {
  /** Whether a live email channel exists. */
  readonly configured: () => Promise<boolean>;
  /**
   * Better Auth's `sendVerificationEmail` hook: the link to the person's own address, through the
   * email channel and the executor.
   *
   * @throws {EmailChannelNotConfiguredError} when no channel is set up;
   * {@link IntegrationError} (redacted) when the server refused or could not be reached.
   */
  readonly sendVerification: (input: {
    readonly email: string;
    readonly url: string;
  }) => Promise<void>;
}

export const createPlatformEmail = (options: {
  readonly database: Database;
  /** `APP_SECRET_KEY`, the envelope the channel's credentials are sealed under. */
  readonly secretKey: string;
  /** `APP_BASE_URL`, named in the email so a person knows which instance asked. */
  readonly baseUrl: string;
  readonly testing: NotificationChannelTesting;
  /**
   * **A test seam**: the provider whose channel carries email — `smtp` in production; the
   * integration tier names the fake channel, which records what it delivered.
   */
  readonly provider?: string;
}): PlatformEmail => {
  const secretKey = secretAdapters.deriveSecretKey(options.secretKey);
  const instance = new URL(options.baseUrl).host;
  return {
    configured: async () =>
      (await findLiveEmailChannel(options.database, options.provider)) !== undefined,
    sendVerification: async ({ email, url }) => {
      const row = await findLiveEmailChannel(options.database, options.provider);
      if (row === undefined) {
        throw new EmailChannelNotConfiguredError();
      }
      const built = await buildNotificationChannel({
        database: options.database,
        secretKey,
        testing: options.testing,
        row,
      });
      const words = verificationEmailText({ url, instance });
      try {
        await sendThroughNotificationChannel({
          executor: options.testing.executor,
          channel: built.channel,
          redactor: built.redactor,
          message: { recipient: email, subject: words.subject, text: words.text },
          // The purpose, never the message: its link is a bearer token no redactor knows.
          payload: { provider: row.provider, purpose: 'email_verification' },
          mode: 'normal',
        });
      } catch (error) {
        if (error instanceof IntegrationError) {
          // The administrator's record of why (already redacted with the channel's credentials):
          // the member who asked is answered with a sentence only (`routes/me-email.ts`).
          await writeIntegrationHealth(options.database, row.id, {
            ok: false,
            checkedAt: new Date().toISOString(),
            detail: built.redactor.redactText(`${error.code}: ${error.message}`).value,
          });
        }
        throw error;
      }
    },
  };
};
