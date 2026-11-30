/**
 * What the `smtp` channel puts on the wire, built before any connection is opened (TD-039 decision
 * 6, S-31.2).
 *
 * **One part, `text/plain; charset=utf-8`, and nothing else.** No HTML alternative, no attachment,
 * no calendar part: the message is composed from a subject and a plain body only, and the composed
 * bytes are then **read back** by {@link assertPlainTextOnly}, which refuses anything whose
 * top-level `Content-Type` is not `text/plain` — so a later change that added an `html` key, or a
 * library default that started emitting `multipart/alternative`, fails here rather than mailing a
 * part a client renders as markup (BD-022).
 *
 * **Every header value is platform text, stripped and bounded**: {@link headerValue} removes CR,
 * LF and every C0/C1 control and cuts at 160 characters, so a hostile title — or a display name an
 * administrator typed — can never end a header line and start another (`Bcc:`). The port's schema
 * already refuses such a subject; this is the second guard, and the one that covers the `From`
 * name, which no port schema sees.
 *
 * **`Reply-To` only when the channel names one**, as one plain address in object form — checked
 * here again like the recipient and the sender, so a list, a display name or a line break never
 * reaches the composer; with none configured the header is absent.
 *
 * **Exactly one recipient**, given in object form and in an explicit envelope, so a string such as
 * `a@example.test, b@example.test` can never be parsed as a list.
 */
import MailComposer from 'nodemailer/lib/mail-composer';
import { SMTP_MAX_MESSAGE_BYTES, smtpAddressSchema } from './config.js';

/** Every header value's bound (decision 6). */
export const HEADER_VALUE_MAX_CHARS = 160;

/**
 * C0 and C1 controls, DEL, and the two Unicode line terminators a lenient reader may honour.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the controls are what is removed.
const HEADER_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/**
 * A header value the platform may write: controls removed (a run becomes one space, so words stay
 * apart), surrounding space trimmed, at most {@link HEADER_VALUE_MAX_CHARS} characters, never cut
 * inside a surrogate pair. An input that is nothing but controls answers `''`, which the caller
 * replaces with its own text.
 */
export const headerValue = (raw: string, max: number = HEADER_VALUE_MAX_CHARS): string => {
  const flattened = raw.replace(HEADER_UNSAFE, ' ').trim();
  const characters = Array.from(flattened);
  return characters.length <= max ? flattened : characters.slice(0, max).join('').trimEnd();
};

export interface SmtpOutgoingMessage {
  readonly from: { readonly name: string; readonly address: string };
  readonly to: string;
  /** The channel's `reply_to`, when it has one; absent writes no `Reply-To` header. */
  readonly replyTo?: string;
  readonly subject: string;
  readonly text: string;
}

export class SmtpMessageRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmtpMessageRefusedError';
  }
}

/** The message's top-level header block, unfolded — what {@link assertPlainTextOnly} reads. */
const headerBlockOf = (raw: Buffer): string => {
  const text = raw.toString('latin1');
  const end = text.indexOf('\r\n\r\n');
  return (end === -1 ? text : text.slice(0, end)).replace(/\r\n[ \t]+/g, ' ');
};

/**
 * Refuses a composed message that is anything but one `text/plain; charset=utf-8` part — the
 * read-back of decision 6. Exported so the refusal itself is tested with a planted HTML part.
 */
export const assertPlainTextOnly = (raw: Buffer): void => {
  const headers = headerBlockOf(raw).split('\r\n');
  const contentTypes = headers.filter((line) => /^content-type:/i.test(line));
  if (contentTypes.length !== 1) {
    throw new SmtpMessageRefusedError(
      `a notification email carries exactly one Content-Type header; this one has ${contentTypes.length}`,
    );
  }
  const value = (contentTypes[0] as string).slice('content-type:'.length).trim().toLowerCase();
  if (!/^text\/plain\s*;\s*charset=utf-8\s*(;.*)?$/.test(value)) {
    throw new SmtpMessageRefusedError(
      'a notification email is text/plain; charset=utf-8 and nothing else (TD-039 decision 6)',
    );
  }
};

/**
 * Composes the message's bytes. Refuses a recipient that is not one plain address, a message past
 * {@link SMTP_MAX_MESSAGE_BYTES}, and — through {@link assertPlainTextOnly} — any part but the one.
 */
export const composeSmtpMessage = async (message: SmtpOutgoingMessage): Promise<Buffer> => {
  if (!smtpAddressSchema.safeParse(message.to).success) {
    throw new SmtpMessageRefusedError('the recipient is not one plain email address');
  }
  if (!smtpAddressSchema.safeParse(message.from.address).success) {
    throw new SmtpMessageRefusedError('the sender is not one plain email address');
  }
  if (message.replyTo !== undefined && !smtpAddressSchema.safeParse(message.replyTo).success) {
    throw new SmtpMessageRefusedError('the Reply-To address is not one plain email address');
  }
  const subject = headerValue(message.subject);
  const raw = await new MailComposer({
    from: { name: headerValue(message.from.name) || 'Agentic', address: message.from.address },
    to: { name: '', address: message.to },
    ...(message.replyTo === undefined ? {} : { replyTo: { name: '', address: message.replyTo } }),
    subject: subject === '' ? 'Agentic' : subject,
    text: message.text,
    textEncoding: 'quoted-printable',
    xMailer: false,
    disableFileAccess: true,
    disableUrlAccess: true,
  })
    .compile()
    .build();
  if (raw.length > SMTP_MAX_MESSAGE_BYTES) {
    throw new SmtpMessageRefusedError(
      `the message is ${raw.length} bytes, past the channel's ${SMTP_MAX_MESSAGE_BYTES}`,
    );
  }
  assertPlainTextOnly(raw);
  return raw;
};
