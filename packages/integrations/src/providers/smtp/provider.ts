/**
 * The `smtp` notification channel — email to one verified address, over nodemailer (TD-039
 * decisions 3, 4, 6 and 7, S-31.2).
 *
 * **SMTP is not HTTP**, so none of the HTTP clients' machinery applies (no `fetch`, no redirect, no
 * response body): what stands in for it is stated here and asserted by the SMTP contract test.
 *
 *  - **Where it may connect**: `ref.host` is the configured host, so `IntegrationActionExecutor`
 *    refuses a call to a host nobody declared before this module opens a socket (decision 3), and
 *    the write-time sweep sees the same host through the registration's `derivedEgressUrls`.
 *  - **How**: {@link smtpTransportOptions} — TLS always (implicit or required STARTTLS, minimum
 *    TLSv1.2, the certificate verified), bounded socket timeouts, no logger and no debug, so no
 *    SMTP line reaches a log.
 *  - **What**: one `text/plain; charset=utf-8` part to exactly one address, composed and read back
 *    before the connection opens (`message.ts`), bounded in bytes.
 *  - **What a failure says**: the server's answer, with every wire form of the credential
 *    redacted (`redaction.ts`) by this adapter's own redactor composed over the caller's, cut to a
 *    line, and **no `cause`**: nodemailer's error carries the raw `response` and `command`, and an
 *    error the platform keeps is the platform's text.
 *
 * One session per call, closed after it — a personal notification is one message, and a pooled
 * connection would outlive the request that knew its credential.
 */
import {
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
import { createTransport } from 'nodemailer';
import { SMTP_PROVIDER_ID, type SmtpConfig, smtpTransportOptions } from './config.js';
import { composeSmtpMessage, headerValue, SmtpMessageRefusedError } from './message.js';
import { smtpCredentialRedactor } from './redaction.js';

/** How much of a server's answer an error keeps: one line of it. */
export const SMTP_ANSWER_MAX_CHARS = 300;

/** The longest body an email notification takes — the port's own bound. */
const SMTP_MAX_TEXT_CHARS = 4000;

export interface SmtpChannelOptions {
  readonly integrationId: Id;
  /** Parsed by the registration with the password merged in (`smtpConfigSchema`). */
  readonly config: SmtpConfig;
  /** The caller's redactor (TD-012 step 2 and anything it knows); this adapter composes its own. */
  readonly redactor: SecretRedactor;
  /**
   * **The contract tier's seam, never configuration**: one extra PEM trust root for the in-process
   * test server's certificate. It only adds a root — verification stays on — and no registration
   * passes it.
   */
  readonly trustedCa?: string;
  readonly now?: () => string;
}

/** The fields of a nodemailer error this module reads; every one may be absent. */
interface SmtpLibraryError {
  readonly code?: unknown;
  readonly responseCode?: unknown;
  readonly command?: unknown;
  readonly response?: unknown;
  readonly message?: unknown;
}

const stringOf = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

/**
 * Translates a failure into the port's vocabulary, with the server's words redacted and bounded.
 *
 *  - a login the server refused (`EAUTH`) is `unauthorised`;
 *  - a recipient the server refused for good (`RCPT TO`, 5xx) is `forbidden` — the address does
 *    not take mail from this channel;
 *  - a sender or message the server refused for good (5xx) is `invalid_request`: the channel's
 *    configuration, never a retry;
 *  - a server that will not start TLS is `invalid_request`: nothing is sent in the clear, and a
 *    retry meets the same server;
 *  - everything else — a 4xx, a timeout, a refused connection, a certificate the platform does not
 *    trust — is `unavailable`.
 */
export const smtpFailure = (
  error: unknown,
  action: string,
  redactor: SecretRedactor,
): IntegrationError => {
  if (error instanceof IntegrationError) {
    return error;
  }
  if (error instanceof SmtpMessageRefusedError) {
    return new IntegrationError('invalid_request', SMTP_PROVIDER_ID, error.message, { action });
  }
  const failure = (typeof error === 'object' && error !== null ? error : {}) as SmtpLibraryError;
  const code = stringOf(failure.code) ?? 'ESMTP';
  const command = stringOf(failure.command);
  const responseCode = typeof failure.responseCode === 'number' ? failure.responseCode : null;
  const permanent = responseCode !== null && responseCode >= 500 && responseCode < 600;
  const answer = headerValue(
    redactor.redactText(stringOf(failure.message) ?? String(error)).value,
    SMTP_ANSWER_MAX_CHARS,
  );
  // The command too goes through the redactor: an AUTH command line can carry its argument.
  const where = `${code}${command === null ? '' : ` at ${headerValue(redactor.redactText(command).value, 40)}`}`;
  const make = (errorCode: IntegrationError['code'], phrase: string): IntegrationError =>
    new IntegrationError(errorCode, SMTP_PROVIDER_ID, `${phrase} (${where}): ${answer}`, {
      action,
    });
  if (code === 'EAUTH') {
    return make('unauthorised', 'the SMTP server refused the login');
  }
  if (command === 'STARTTLS' || code === 'ETLS') {
    return make(
      'invalid_request',
      'the SMTP server did not start TLS, and this channel never sends without it — use a server that offers STARTTLS, or tls: implicit',
    );
  }
  if (command === 'RCPT TO' && permanent) {
    return make('forbidden', 'the SMTP server refused the recipient');
  }
  if (permanent && (command === 'MAIL FROM' || command === 'DATA')) {
    return make('invalid_request', 'the SMTP server refused the message');
  }
  return make('unavailable', 'the SMTP server could not be reached or did not accept the message');
};

export const createSmtpChannel = (options: SmtpChannelOptions): NotificationChannelPort => {
  const { config } = options;
  if (config.password.length === 0) {
    // Standing rule 14: an empty credential is a refusal, never an anonymous session.
    throw new IntegrationError(
      'invalid_request',
      SMTP_PROVIDER_ID,
      'an SMTP channel needs its password; an empty one is refused',
    );
  }
  const ref: IntegrationRef = {
    integrationId: options.integrationId,
    provider: SMTP_PROVIDER_ID,
    type: 'notification',
    host: config.host,
  };
  // The adapter's own credential forms over the caller's redactor, so a caller that passes
  // `noSecretsRedactor()` cannot disarm it (standing rule 31).
  const redactor = composeSecretRedactors(
    smtpCredentialRedactor(config.username, config.password),
    options.redactor,
  );
  const now = options.now ?? (() => new Date().toISOString());
  const transportOf = () =>
    createTransport(
      smtpTransportOptions(
        config,
        options.trustedCa === undefined ? {} : { trustedCa: options.trustedCa },
      ),
    );

  return {
    ref,
    capabilities: (): NotificationCapabilities => ({
      recipientKind: 'email',
      maxTextChars: SMTP_MAX_TEXT_CHARS,
      // TD-039 decision 8: the administrator's *Send test* is a real email to their own address.
      adminTest: 'send_to_self',
    }),
    // An email address carries no workspace scope (S-31.5: the port's fail-closed declaration).
    recipientScopeRefusal: async () => null,
    testConnection: async (): Promise<HealthProbe> => {
      const transport = transportOf();
      try {
        await transport.verify();
        return {
          ok: true,
          checked_at: now() as HealthProbe['checked_at'],
          detail: `${config.host}:${config.port} accepted the login over TLS`,
          token_expires_at: null,
        };
      } catch (error) {
        const failure = smtpFailure(error, 'test_connection', redactor);
        if (failure.code !== 'unauthorised') {
          throw failure;
        }
        return {
          ok: false,
          checked_at: now() as HealthProbe['checked_at'],
          detail: failure.message,
          token_expires_at: null,
        };
      } finally {
        transport.close();
      }
    },
    send: async (message: NotificationMessage): Promise<NotificationReceipt> => {
      const parsed = notificationMessageSchema.safeParse(message);
      if (!parsed.success) {
        throw new IntegrationError(
          'invalid_request',
          SMTP_PROVIDER_ID,
          `the message is refused at ${parsed.error.issues.map((issue) => issue.path.join('.') || '(root)').join(', ')}`,
          { action: 'send_notification' },
        );
      }
      if (parsed.data.text.length > SMTP_MAX_TEXT_CHARS) {
        throw new IntegrationError(
          'invalid_request',
          SMTP_PROVIDER_ID,
          `the body is past this channel's ${SMTP_MAX_TEXT_CHARS} characters`,
          { action: 'send_notification' },
        );
      }
      let raw: Buffer;
      try {
        raw = await composeSmtpMessage({
          from: { name: config.from_name, address: config.from_address },
          to: parsed.data.recipient,
          ...(config.reply_to === undefined ? {} : { replyTo: config.reply_to }),
          subject: parsed.data.subject,
          text: parsed.data.text,
        });
      } catch (error) {
        throw smtpFailure(error, 'send_notification', redactor);
      }
      const transport = transportOf();
      try {
        const info = await transport.sendMail({
          // Exactly one recipient, in the envelope and nowhere else the transport would parse.
          envelope: { from: config.from_address, to: [parsed.data.recipient] },
          raw,
        });
        if (info.rejected.length > 0 || info.accepted.length !== 1) {
          throw new IntegrationError(
            'forbidden',
            SMTP_PROVIDER_ID,
            'the SMTP server did not accept the recipient',
            { action: 'send_notification' },
          );
        }
        const id = headerValue(redactor.redactText(stringOf(info.messageId) ?? '').value, 255);
        return { message_id: id === '' ? null : id };
      } catch (error) {
        throw smtpFailure(error, 'send_notification', redactor);
      } finally {
        transport.close();
      }
    },
  };
};
