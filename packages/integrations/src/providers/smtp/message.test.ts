/**
 * What the `smtp` channel composes (TD-039 decision 6, S-31.2 acceptance 2): header values lose CR,
 * LF and every C0/C1 control and are bounded — a property over hostile titles — and the message is
 * one `text/plain; charset=utf-8` part to one address, read back before it is sent. `Reply-To` is
 * written only when the channel names one, as exactly that one address.
 */
import fc from 'fast-check';
import MailComposer from 'nodemailer/lib/mail-composer';
import { describe, expect, it } from 'vitest';
import { SMTP_MAX_MESSAGE_BYTES } from './config.js';
import {
  assertPlainTextOnly,
  composeSmtpMessage,
  HEADER_VALUE_MAX_CHARS,
  headerValue,
  SmtpMessageRefusedError,
} from './message.js';

// biome-ignore lint/suspicious/noControlCharactersInRegex: the controls are what is looked for.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Strings rich in what an attacker puts in a ticket title: line breaks, controls, header names. */
const hostileTitle = fc
  .array(
    fc.oneof(
      fc.string(),
      fc.constantFrom('\r\n', '\n', '\r', '\u0000', '\u0085', '\u001b', '\u2028', '\u009b', '\t'),
      fc.constantFrom('Bcc: victim@example.test', 'Content-Type: text/html', '=?utf-8?B?'),
      fc.string({ unit: 'grapheme' }),
    ),
    { maxLength: 40 },
  )
  .map((parts) => parts.join(''));

/** The header block of a composed message, unfolded, one header per entry. */
const headersOf = (raw: Buffer): string[] => {
  const text = raw.toString('latin1');
  return text
    .slice(0, text.indexOf('\r\n\r\n'))
    .replace(/\r\n[ \t]+/g, ' ')
    .split('\r\n');
};

const HEADER_NAMES = [
  'Content-Transfer-Encoding',
  'Content-Type',
  'Date',
  'From',
  'MIME-Version',
  'Message-ID',
  'Subject',
  'To',
];

describe('headerValue', () => {
  it('never answers a control, a line break or more than 160 characters (property)', () => {
    fc.assert(
      fc.property(hostileTitle, (title) => {
        const value = headerValue(title);
        expect(UNSAFE.test(value)).toBe(false);
        expect(Array.from(value).length).toBeLessThanOrEqual(HEADER_VALUE_MAX_CHARS);
        // Idempotent: a value already safe is not changed again.
        expect(headerValue(value)).toBe(value);
      }),
    );
  });

  it('keeps ordinary text and cuts at the bound, never inside a surrogate pair', () => {
    expect(headerValue('Your task PROJ-1 needs you')).toBe('Your task PROJ-1 needs you');
    expect(headerValue('a\r\nBcc: x@example.test')).toBe('a Bcc: x@example.test');
    expect(Array.from(headerValue('😀'.repeat(200)))).toHaveLength(HEADER_VALUE_MAX_CHARS);
    expect(headerValue('😀'.repeat(200))).toBe('😀'.repeat(HEADER_VALUE_MAX_CHARS));
    expect(headerValue('x'.repeat(HEADER_VALUE_MAX_CHARS))).toHaveLength(HEADER_VALUE_MAX_CHARS);
  });
});

describe('composeSmtpMessage', () => {
  it('writes exactly the eight headers — no Reply-To unless one is configured — whatever a hostile title or display name holds (property)', async () => {
    await fc.assert(
      fc.asyncProperty(hostileTitle, hostileTitle, async (subject, name) => {
        const raw = await composeSmtpMessage({
          from: { name, address: 'agentic@example.test' },
          to: 'owner@example.test',
          subject,
          text: 'PROJ-1 is waiting for you.',
        });
        const headers = headersOf(raw);
        expect(headers.map((line) => line.slice(0, line.indexOf(':'))).sort()).toEqual(
          HEADER_NAMES,
        );
        expect(headers.some((line) => /^bcc:/i.test(line))).toBe(false);
        expect(headers.filter((line) => /^to:/i.test(line))).toEqual(['To: owner@example.test']);
      }),
      { numRuns: 60 },
    );
  });

  it('writes one Reply-To with the configured address, whatever a hostile title or name holds (property)', async () => {
    await fc.assert(
      fc.asyncProperty(hostileTitle, hostileTitle, async (subject, name) => {
        const raw = await composeSmtpMessage({
          from: { name, address: 'agentic@example.test' },
          to: 'owner@example.test',
          replyTo: 'support@example.test',
          subject,
          text: 'PROJ-1 is waiting for you.',
        });
        const headers = headersOf(raw);
        expect(headers.map((line) => line.slice(0, line.indexOf(':'))).sort()).toEqual(
          [...HEADER_NAMES, 'Reply-To'].sort(),
        );
        expect(headers.filter((line) => /^reply-to:/i.test(line))).toEqual([
          'Reply-To: support@example.test',
        ]);
        expect(headers.filter((line) => /^to:/i.test(line))).toEqual(['To: owner@example.test']);
      }),
      { numRuns: 30 },
    );
  });

  it('refuses a Reply-To that is not one plain address, before composing anything', async () => {
    await fc.assert(
      fc.asyncProperty(hostileTitle, async (replyTo) => {
        const composed = composeSmtpMessage({
          from: { name: 'Agentic', address: 'agentic@example.test' },
          to: 'owner@example.test',
          replyTo,
          subject: 'x',
          text: 'x',
        });
        // A hostile string is refused, or — when it happens to be one plain address — written as
        // exactly that one line.
        const outcome = await composed.then(
          (raw) => headersOf(raw).filter((line) => /^reply-to:/i.test(line)),
          (error: unknown) => error,
        );
        if (Array.isArray(outcome)) {
          expect(outcome).toEqual([`Reply-To: ${replyTo}`]);
        } else {
          expect(outcome).toBeInstanceOf(SmtpMessageRefusedError);
        }
      }),
      { numRuns: 60 },
    );
    for (const replyTo of [
      'a@example.test, b@example.test',
      'Support <support@example.test>',
      'support@example.test\r\nBcc: x@example.test',
      '',
    ]) {
      await expect(
        composeSmtpMessage({
          from: { name: 'Agentic', address: 'agentic@example.test' },
          to: 'owner@example.test',
          replyTo,
          subject: 'x',
          text: 'x',
        }),
        JSON.stringify(replyTo),
      ).rejects.toBeInstanceOf(SmtpMessageRefusedError);
    }
  });

  it('is one text/plain; charset=utf-8 part', async () => {
    const raw = await composeSmtpMessage({
      from: { name: 'Agentic', address: 'agentic@example.test' },
      to: 'owner@example.test',
      subject: 'Your task needs you',
      text: 'Příliš žluťoučký kůň — PROJ-1',
    });
    expect(headersOf(raw)).toContain('Content-Type: text/plain; charset=utf-8');
    expect(raw.toString('latin1')).not.toMatch(/multipart|text\/html/i);
  });

  it('refuses a recipient that is not one plain address', async () => {
    for (const to of [
      'a@example.test, b@example.test',
      'Owner <owner@example.test>',
      'owner@example.test\r\nBcc: x@example.test',
      '',
    ]) {
      await expect(
        composeSmtpMessage({
          from: { name: 'Agentic', address: 'agentic@example.test' },
          to,
          subject: 'x',
          text: 'x',
        }),
        JSON.stringify(to),
      ).rejects.toBeInstanceOf(SmtpMessageRefusedError);
    }
  });

  it('refuses a message past the size bound, and accepts one inside it', async () => {
    const compose = (text: string) =>
      composeSmtpMessage({
        from: { name: 'Agentic', address: 'agentic@example.test' },
        to: 'owner@example.test',
        subject: 'x',
        text,
      });
    await expect(compose('x'.repeat(SMTP_MAX_MESSAGE_BYTES))).rejects.toBeInstanceOf(
      SmtpMessageRefusedError,
    );
    await expect(compose('x'.repeat(4000))).resolves.toBeInstanceOf(Buffer);
  });
});

describe('assertPlainTextOnly — the read-back (decision 6)', () => {
  const build = (mail: ConstructorParameters<typeof MailComposer>[0]) =>
    new MailComposer({
      from: 'agentic@example.test',
      to: 'owner@example.test',
      subject: 'x',
      ...mail,
    })
      .compile()
      .build();

  it('passes a lone text part', async () => {
    const raw = await build({ text: 'plain' });
    expect(() => assertPlainTextOnly(raw)).not.toThrow();
  });

  it('refuses a message with an HTML part, an HTML body or an attachment', async () => {
    for (const mail of [
      { text: 'plain', html: '<b>bold</b>' },
      { html: '<b>bold</b>' },
      { text: 'plain', attachments: [{ filename: 'a.txt', content: 'a' }] },
    ]) {
      const raw = await build(mail);
      expect(() => assertPlainTextOnly(raw), JSON.stringify(Object.keys(mail))).toThrow(
        SmtpMessageRefusedError,
      );
    }
  });
});
