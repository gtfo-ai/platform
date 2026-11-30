/**
 * The `smtp` configuration and the transport options it becomes (TD-039 decision 3, S-31.2
 * acceptance 1): no plaintext session has a spelling, and every TLS guarantee is a constant.
 */
import { describe, expect, it } from 'vitest';
import {
  SMTP_TIMEOUTS,
  smtpConfigSchema,
  smtpSecretFields,
  smtpTransportOptions,
} from './config.js';

const VALID = {
  host: 'smtp.example.test',
  port: 587,
  tls: 'starttls',
  username: 'agentic@example.test',
  from_address: 'agentic@example.test',
  password: 'FAKE-smtp-password-0001',
} as const;

const refusedAt = (document: Record<string, unknown>): string[] => {
  const parsed = smtpConfigSchema.safeParse(document);
  if (parsed.success) {
    return [];
  }
  return parsed.error.issues.flatMap((issue) =>
    issue.code === 'unrecognized_keys' ? issue.keys : [issue.path.join('.')],
  );
};

describe('the smtp configuration schema', () => {
  it('accepts both TLS modes, and the smallest valid document', () => {
    expect(refusedAt(VALID)).toEqual([]);
    expect(refusedAt({ ...VALID, tls: 'implicit', port: 465 })).toEqual([]);
    expect(smtpConfigSchema.parse(VALID).from_name).toBe('Agentic');
  });

  it('refuses a TLS mode outside implicit and starttls — there is no plaintext session', () => {
    for (const tls of ['none', 'plain', 'off', 'opportunistic', '', 'STARTTLS', true, false]) {
      expect(refusedAt({ ...VALID, tls }), String(tls)).toEqual(['tls']);
    }
  });

  it('refuses auth without TLS: a document with credentials and no tls mode', () => {
    const { tls: _dropped, ...withoutTls } = VALID;
    expect(refusedAt(withoutTls)).toEqual(['tls']);
  });

  it('refuses ignoreTLS, rejectUnauthorized: false and every other transport option by name', () => {
    expect(refusedAt({ ...VALID, ignoreTLS: true })).toEqual(['ignoreTLS']);
    expect(refusedAt({ ...VALID, rejectUnauthorized: false })).toEqual(['rejectUnauthorized']);
    expect(refusedAt({ ...VALID, tls_options: { rejectUnauthorized: false } })).toEqual([
      'tls_options',
    ]);
    expect(refusedAt({ ...VALID, secure: false })).toEqual(['secure']);
    expect(refusedAt({ ...VALID, requireTLS: false })).toEqual(['requireTLS']);
  });

  it('refuses a port outside 1–65535 and a host that is a URL', () => {
    expect(refusedAt({ ...VALID, port: 0 })).toEqual(['port']);
    expect(refusedAt({ ...VALID, port: 65536 })).toEqual(['port']);
    expect(refusedAt({ ...VALID, port: 65535 })).toEqual([]);
    expect(refusedAt({ ...VALID, port: 1 })).toEqual([]);
    expect(refusedAt({ ...VALID, host: 'smtp://smtp.example.test' })).toEqual(['host']);
    expect(refusedAt({ ...VALID, host: 'smtp.example.test:587' })).toEqual(['host']);
  });

  it('refuses a password a redactor could not hold (shorter than 8), and accepts 8', () => {
    expect(refusedAt({ ...VALID, password: 'short' })).toEqual(['password']);
    expect(refusedAt({ ...VALID, password: '' })).toEqual(['password']);
    expect(refusedAt({ ...VALID, password: '12345678' })).toEqual([]);
  });

  it('refuses a sender that is a list or carries a display name', () => {
    expect(refusedAt({ ...VALID, from_address: 'a@example.test, b@example.test' })).toEqual([
      'from_address',
    ]);
    expect(refusedAt({ ...VALID, from_address: 'Agentic <a@example.test>' })).toEqual([
      'from_address',
    ]);
  });
});

describe('reply_to — the optional Reply-To address', () => {
  it('is absent by default, and is configuration rather than a credential', () => {
    expect(smtpConfigSchema.parse(VALID)).not.toHaveProperty('reply_to');
    expect(smtpSecretFields).not.toContain('reply_to');
  });

  it('accepts one plain address', () => {
    expect(refusedAt({ ...VALID, reply_to: 'support@example.test' })).toEqual([]);
    expect(smtpConfigSchema.parse({ ...VALID, reply_to: 'support@example.test' }).reply_to).toBe(
      'support@example.test',
    );
  });

  it('refuses CR/LF, controls, a list, a display name and a value past 254 characters', () => {
    for (const reply_to of [
      'support@example.test\r\nBcc: victim@example.test',
      'support@example.test\nBcc: victim@example.test',
      'support@example.test\u0000',
      '\u001bsupport@example.test',
      'a@example.test, b@example.test',
      'a@example.test;b@example.test',
      'Support <support@example.test>',
      '"Support" support@example.test',
      'support@example.test (comment)',
      `${'a'.repeat(250)}@example.test`,
      '',
      42,
    ]) {
      expect(refusedAt({ ...VALID, reply_to }), JSON.stringify(reply_to)).toEqual(['reply_to']);
    }
  });
});

describe('the transport options a configuration becomes', () => {
  it('maps starttls to requireTLS: true and secure: false', () => {
    const options = smtpTransportOptions(smtpConfigSchema.parse(VALID));
    expect(options.secure).toBe(false);
    expect(options.requireTLS).toBe(true);
  });

  it('maps implicit to secure: true and requireTLS: false', () => {
    const options = smtpTransportOptions(
      smtpConfigSchema.parse({ ...VALID, tls: 'implicit', port: 465 }),
    );
    expect(options.secure).toBe(true);
    expect(options.requireTLS).toBe(false);
  });

  it('always sets TLSv1.2 as the minimum, verifies the certificate and never falls back', () => {
    for (const tls of ['starttls', 'implicit'] as const) {
      const options = smtpTransportOptions(smtpConfigSchema.parse({ ...VALID, tls }));
      expect(options.tls.minVersion).toBe('TLSv1.2');
      expect(options.tls.rejectUnauthorized).toBe(true);
      expect(options.ignoreTLS).toBe(false);
      expect(options.opportunisticTLS).toBe(false);
      expect(options).not.toHaveProperty('tls.ca');
    }
  });

  it('logs nothing and debugs nothing, so no SMTP line reaches a log (decision 7)', () => {
    const options = smtpTransportOptions(smtpConfigSchema.parse(VALID));
    expect(options.logger).toBe(false);
    expect(options.debug).toBe(false);
    expect(options.disableFileAccess).toBe(true);
    expect(options.disableUrlAccess).toBe(true);
  });

  it('bounds every phase of the session', () => {
    const options = smtpTransportOptions(smtpConfigSchema.parse(VALID));
    expect([
      options.connectionTimeout,
      options.greetingTimeout,
      options.socketTimeout,
      options.dnsTimeout,
    ]).toEqual([
      SMTP_TIMEOUTS.connectionMs,
      SMTP_TIMEOUTS.greetingMs,
      SMTP_TIMEOUTS.socketMs,
      SMTP_TIMEOUTS.dnsMs,
    ]);
  });

  it('adds a trust root only through the factory seam, and keeps verification on with it', () => {
    const options = smtpTransportOptions(smtpConfigSchema.parse(VALID), {
      trustedCa: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----',
    });
    expect(options.tls.rejectUnauthorized).toBe(true);
    expect(options.tls).toHaveProperty('ca');
  });
});
