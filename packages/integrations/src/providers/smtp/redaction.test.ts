/**
 * The SMTP credential's wire forms (TD-039 decision 7, BACKLOG 1682): the PLAIN argument and the
 * LOGIN lines are what nodemailer sends, and the channel's redactor knows each of them. The
 * end-to-end half — the forms planted by a real server's echo and found nowhere the platform keeps —
 * is `test/contract/integrations/smtp.contract.test.ts`.
 */
import { noSecretsRedactor } from '@platform/application';
import { describe, expect, it } from 'vitest';
import { smtpConfigSchema } from './config.js';
import { createSmtpChannel, SMTP_ANSWER_MAX_CHARS, smtpFailure } from './provider.js';
import { authLoginLines, authPlainArgument, smtpCredentialRedactor } from './redaction.js';

const USERNAME = 'agentic-mailer@example.test';
const PASSWORD = 'FAKE-smtp-password-0123456789';

describe('the forms an SMTP credential takes on the wire', () => {
  it('builds AUTH PLAIN as base64 of an empty authzid, the user and the password (RFC 4616)', () => {
    const decoded = Buffer.from(authPlainArgument(USERNAME, PASSWORD), 'base64').toString('utf8');
    expect(decoded.split('\0')).toEqual(['', USERNAME, PASSWORD]);
  });

  it('builds AUTH LOGIN as two base64 lines', () => {
    const lines = authLoginLines(USERNAME, PASSWORD);
    expect(Buffer.from(lines.username, 'base64').toString('utf8')).toBe(USERNAME);
    expect(Buffer.from(lines.password, 'base64').toString('utf8')).toBe(PASSWORD);
  });

  it('redacts the password and each of its three wire forms, each by its own name', () => {
    const redactor = smtpCredentialRedactor(USERNAME, PASSWORD);
    const login = authLoginLines(USERNAME, PASSWORD);
    const forms = [PASSWORD, authPlainArgument(USERNAME, PASSWORD), login.password, login.username];
    const text = `535 got ${forms.join(' and ')}`;
    const redacted = redactor.redactText(text);
    expect(redacted.count).toBe(4);
    for (const form of forms) {
      expect(redacted.value).not.toContain(form);
    }
    for (const name of ['password', 'auth_plain', 'auth_login_password', 'auth_login_username']) {
      expect(redacted.value).toContain(`[REDACTED:integration:smtp:${name}]`);
    }
  });
});

describe('a failure leaves the adapter redacted, whatever the caller passed', () => {
  const config = smtpConfigSchema.parse({
    host: 'smtp.example.test',
    port: 587,
    tls: 'starttls',
    username: USERNAME,
    from_address: 'agentic@example.test',
    password: PASSWORD,
  });

  it('turns a refused login into unauthorised, with the echoed forms redacted and no cause', () => {
    const plain = authPlainArgument(USERNAME, PASSWORD);
    const failure = smtpFailure(
      Object.assign(new Error(`Invalid login: 535 5.7.8 failed for ${plain} (${PASSWORD})`), {
        code: 'EAUTH',
        command: 'AUTH PLAIN',
        responseCode: 535,
        response: `535 5.7.8 failed for ${plain} (${PASSWORD})`,
      }),
      'send_notification',
      smtpCredentialRedactor(USERNAME, PASSWORD),
    );
    expect(failure.code).toBe('unauthorised');
    expect(failure.message).not.toContain(PASSWORD);
    expect(failure.message).not.toContain(plain);
    expect(failure.message).toContain('[REDACTED:integration:smtp:auth_plain]');
    // The library's error — its `response` and `command` — is not kept.
    expect(failure.cause).toBeUndefined();
  });

  it('redacts before it cuts: a password planted across the answer’s bound leaves no fragment', () => {
    const redactor = smtpCredentialRedactor(USERNAME, PASSWORD);
    for (const offset of [-20, -10, -1, 0, 1]) {
      // `smtp: …` prefixes and the phrase move the cut; plant the password around character 300.
      const padding = 'x'.repeat(Math.max(0, SMTP_ANSWER_MAX_CHARS + offset - PASSWORD.length / 2));
      const failure = smtpFailure(
        Object.assign(new Error(`${padding}${PASSWORD} trailing words`), {
          code: 'EAUTH',
          command: `AUTH PLAIN ${authPlainArgument(USERNAME, PASSWORD)}`,
        }),
        'send_notification',
        redactor,
      );
      expect(failure.message, String(offset)).not.toContain(PASSWORD.slice(0, 12));
      expect(failure.message, String(offset)).not.toContain(PASSWORD.slice(-12));
      expect(failure.message).not.toContain(authPlainArgument(USERNAME, PASSWORD).slice(0, 12));
    }
  });

  it('classifies a refused recipient, a refused message, a refused STARTTLS and an outage', () => {
    const redactor = noSecretsRedactor();
    const failure = (fields: Record<string, unknown>) =>
      smtpFailure(Object.assign(new Error('x'), fields), 'send_notification', redactor).code;
    expect(failure({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 })).toBe('forbidden');
    expect(failure({ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 450 })).toBe(
      'unavailable',
    );
    expect(failure({ code: 'EMESSAGE', command: 'DATA', responseCode: 554 })).toBe(
      'invalid_request',
    );
    expect(failure({ code: 'ETLS', command: 'STARTTLS', responseCode: 502 })).toBe(
      'invalid_request',
    );
    expect(failure({ code: 'ETIMEDOUT', command: 'CONN' })).toBe('unavailable');
    expect(failure({ code: 'ECONNECTION' })).toBe('unavailable');
  });

  it('builds a channel whose ref names its configured host, so the executor can refuse it', () => {
    const channel = createSmtpChannel({
      integrationId: '00000000-0000-4000-8000-0000000003c1' as never,
      config,
      redactor: noSecretsRedactor(),
    });
    expect(channel.ref).toEqual({
      integrationId: '00000000-0000-4000-8000-0000000003c1',
      provider: 'smtp',
      type: 'notification',
      host: 'smtp.example.test',
    });
    expect(channel.capabilities()).toEqual({
      recipientKind: 'email',
      maxTextChars: 4000,
      adminTest: 'send_to_self',
    });
  });
});
