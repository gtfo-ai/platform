/**
 * The `smtp` notification channel's configuration (TD-039 decisions 3 and 7, S-31.2).
 *
 * **TLS is not a choice between on and off.** `tls` is `implicit` (nodemailer `secure: true`,
 * usually port 465) or `starttls` (`secure: false, requireTLS: true`, usually 587, 2525 or 25), and
 * nothing else: the schema is **strict**, so `ignoreTLS`, `rejectUnauthorized`, `secure` or any
 * other transport option is an unrecognised key rather than something an administrator can switch
 * on, and a plaintext session — and with it AUTH without TLS — has no spelling at all. The minimum
 * protocol (`TLSv1.2`) and certificate verification are constants of {@link smtpTransportOptions},
 * never configuration. The allow-list is per host (`APP_INTEGRATION_HOSTS`); the TLS rule is what
 * makes any port on that host safe to dial ([nodemailer SMTP](https://nodemailer.com/smtp/):
 * `secure`, `requireTLS`, `tls` "passed directly to Node.js TLSSocket").
 *
 * The one credential is `password` (sealed into `secrets`, never stored in `config`). `username` is
 * configuration: it is shown back to the administrator, and it is still on the redactor's list in
 * its base64 form because AUTH LOGIN puts it on the wire that way (decision 7, `redaction.ts`).
 *
 * `reply_to` is optional configuration too (the owner's request of 2026-11-30): one plain address
 * that every email of the channel names in its `Reply-To` header, so a person's reply reaches — say
 * — a team inbox while `From` stays the provider's verified sender. The platform never reads a
 * reply; absent, no `Reply-To` header is written. A field left out of a `PATCH` keeps its value and
 * `remove: ['reply_to']` deletes it.
 *
 * **No refinement here reads `password`** — `catalogue.ts`'s `withoutCredentials` rebuilds this
 * schema without it and carries every refinement over, so one that read it would refuse every
 * account document.
 */
import * as z from 'zod';

export const SMTP_PROVIDER_ID = 'smtp';

/** The two TLS modes; there is no third (decision 3). */
export const SMTP_TLS_MODES = ['starttls', 'implicit'] as const;

/**
 * A bare host name or an IPv4 literal — never a URL, never a port, never credentials. Letters,
 * digits, dots and hyphens, as DNS has them; a trailing dot is not accepted, so the allow-list sees
 * one spelling.
 */
export const smtpHostSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i,
    'expected a host name such as smtp.example.com, without a scheme or a port',
  );

/** One mailbox — no display name, no list, no comment: `owner@example.com`. */
export const smtpAddressSchema = z.email().max(254);

export const smtpConfigSchema = z.strictObject({
  host: smtpHostSchema,
  port: z.int().min(1).max(65535),
  tls: z.enum(SMTP_TLS_MODES),
  /** The SMTP login. Configuration, shown back; its base64 form is still redacted (decision 7). */
  username: z.string().min(1).max(320),
  /** The envelope sender and the `From` address. */
  from_address: smtpAddressSchema,
  /** The `From` display name — a template value, stripped of controls and bounded at send. */
  from_name: z.string().min(1).max(120).default('Agentic'),
  /** The `Reply-To` address — optional, one plain address like `from_address`; never a credential. */
  reply_to: smtpAddressSchema.optional(),
  /** The credential: sealed into `secrets`, never stored in `config` (BD-036 decision 3). */
  password: z
    .string()
    .min(
      8,
      "the password is at least 8 characters: a shorter one could not be redacted (TD-012's MIN_SECRET_LENGTH)",
    )
    .max(4096),
});

export type SmtpConfig = z.infer<typeof smtpConfigSchema>;

export const smtpSecretFields = ['password'] as const;

/**
 * How long any one phase of an SMTP session may take (decision 7: "the socket timeouts"). Short on
 * purpose: a notification is one message to one person, and a server that has not greeted in ten
 * seconds is an outage the caller retries, not a session worth holding a slot for.
 */
export const SMTP_TIMEOUTS = {
  connectionMs: 10_000,
  greetingMs: 10_000,
  socketMs: 30_000,
  dnsMs: 10_000,
} as const;

/**
 * The largest message the channel builds (decision 7: "a message-size bound"). A notification body
 * is at most 4000 characters (`NOTIFICATION_TEXT_MAX_CHARS`); four bytes each, quoted-printable's
 * expansion and the headers fit in 64 KiB with room to spare, so a message past it is a defect in
 * the composer, refused before any connection is opened.
 */
export const SMTP_MAX_MESSAGE_BYTES = 64 * 1024;

/**
 * The transport options for one session — the only place a config becomes nodemailer options.
 *
 * Everything that decides whether the session is encrypted is a constant here: `requireTLS` for
 * `starttls` (nodemailer refuses a server that does not offer STARTTLS, before AUTH), `secure` for
 * `implicit`, `ignoreTLS: false` and `opportunisticTLS: false` written out, `tls.minVersion` and
 * `rejectUnauthorized: true`. `logger: false, debug: false` so no SMTP line — an AUTH argument
 * included — reaches a log (decision 7). `trustedCa` is the contract tier's seam for its own test
 * certificate: it is a **factory** argument, never configuration, and it only ever adds a trust
 * root — verification stays on.
 */
export const smtpTransportOptions = (
  config: SmtpConfig,
  options: { readonly trustedCa?: string } = {},
) => ({
  host: config.host,
  port: config.port,
  secure: config.tls === 'implicit',
  requireTLS: config.tls === 'starttls',
  ignoreTLS: false,
  opportunisticTLS: false,
  tls: {
    minVersion: 'TLSv1.2' as const,
    rejectUnauthorized: true,
    ...(options.trustedCa === undefined ? {} : { ca: [options.trustedCa] }),
  },
  auth: { user: config.username, pass: config.password },
  connectionTimeout: SMTP_TIMEOUTS.connectionMs,
  greetingTimeout: SMTP_TIMEOUTS.greetingMs,
  socketTimeout: SMTP_TIMEOUTS.socketMs,
  dnsTimeout: SMTP_TIMEOUTS.dnsMs,
  logger: false,
  debug: false,
  disableFileAccess: true,
  disableUrlAccess: true,
});
