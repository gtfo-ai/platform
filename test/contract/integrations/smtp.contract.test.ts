/**
 * The `smtp` notification channel against an in-process SMTP server (technical/10 contract tier,
 * TD-039 decisions 3, 6 and 7, S-31.2).
 *
 * Three halves:
 *
 *  1. **The port contract** every notification channel owes (`notification-channel-contract-suite`),
 *     run against the real adapter over a real TLS session — STARTTLS, AUTH, `DATA` — with the
 *     server's certificate made at test time and trusted through the adapter's factory-only seam.
 *  2. **Decision 7's equivalents of the HTTP censuses**, which do not apply to a socket
 *     (`providers/not-http.ts`): what goes on the wire is one `text/plain` part to one address; a
 *     server that does not offer STARTTLS is refused before any `AUTH`; a host nobody declared is
 *     refused by the executor before any connection, and at save through the catalogue; a
 *     certificate the platform does not trust is refused before any `AUTH`; the socket timeouts and
 *     the message-size bound are the adapter's constants. `Reply-To` is on the wire only when the
 *     channel names one, and never in the envelope.
 *  3. **BACKLOG 1682**: the base64 forms AUTH PLAIN and AUTH LOGIN put on the wire — each planted by
 *     the server's harsh echo, each asserted to have **reached** the server first (the harness
 *     canary, standing rule 3) — appear in no thrown error, no probe detail, no audit row and no log
 *     line, with the **caller's redactor disarmed**, so the adapter's own redaction is what is
 *     proven.
 */
import {
  createIntegrationActionExecutor,
  createIntegrationEgressPolicy,
  createMemoryAuditLog,
  createVirtualTimer,
  IntegrationEgressRefusedError,
  IntegrationError,
  type Logger,
  noSecretsRedactor,
  probeNotificationChannel,
  sendThroughNotificationChannel,
} from '@platform/application';
import { fixedClock } from '@platform/domain';
import {
  assertPlainTextOnly,
  authLoginLines,
  authPlainArgument,
  composeSmtpMessage,
  createSmtpChannel,
  findShippedProvider,
  SMTP_MAX_MESSAGE_BYTES,
  SMTP_TIMEOUTS,
  smtpConfigSchema,
  smtpTransportOptions,
} from '@platform/integrations';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runNotificationChannelContract } from '../support/integrations/notification-channel-contract-suite.js';
import { expectIntegrationError } from '../support/integrations/shared.js';
import {
  type FakeSmtpServer,
  type FakeSmtpServerOptions,
  makeTestCertificate,
  startFakeSmtpServer,
  type TestCertificate,
} from '../support/integrations/smtp-server.js';

const INTEGRATION_ID = '00000000-0000-4000-8000-0000000003b2';
const USERNAME = 'agentic-mailer@example.test';
/** Obviously fake (BD-002), shaped past any provider's token pattern (standing rule 93). */
const PASSWORD = 'FAKE-smtp-contract-password-0001';
/** A password the server refuses — its wire forms are what the redaction cases look for. */
const WRONG_PASSWORD = 'FAKE-smtp-refused-password-0002';
const RECIPIENT = 'owner@example.test';
const BLOCKED = 'blocked@example.test';

let certificate: TestCertificate;
const servers: FakeSmtpServer[] = [];

beforeAll(() => {
  certificate = makeTestCertificate();
});

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

const serve = async (
  options: Partial<Omit<FakeSmtpServerOptions, 'certificate'>> = {},
): Promise<FakeSmtpServer> => {
  const server = await startFakeSmtpServer({
    certificate,
    mode: 'starttls',
    username: USERNAME,
    password: PASSWORD,
    unreachable: [BLOCKED],
    ...options,
  });
  servers.push(server);
  return server;
};

const channel = (
  server: FakeSmtpServer,
  overrides: {
    readonly password?: string;
    readonly tls?: 'starttls' | 'implicit';
    readonly reply_to?: string;
  } = {},
  trusted = true,
) =>
  createSmtpChannel({
    integrationId: INTEGRATION_ID as never,
    config: smtpConfigSchema.parse({
      host: '127.0.0.1',
      port: server.port,
      tls: overrides.tls ?? 'starttls',
      username: USERNAME,
      from_address: 'agentic@example.test',
      ...(overrides.reply_to === undefined ? {} : { reply_to: overrides.reply_to }),
      password: overrides.password ?? PASSWORD,
    }),
    // Disarmed on purpose: what is proven below is the adapter's own redaction (rule 31).
    redactor: noSecretsRedactor(),
    ...(trusted ? { trustedCa: certificate.cert } : {}),
  });

/** Everything an error can carry to a log or an audit row, as one string. */
const surfaceOf = (error: unknown): string =>
  error instanceof Error
    ? `${error.message}\n${error.stack ?? ''}\n${JSON.stringify(error)}\n${String(error.cause ?? '')}`
    : String(error);

runNotificationChannelContract({
  name: 'smtp over STARTTLS, against an in-process server',
  create: async () => {
    const server = await serve();
    return {
      port: channel(server),
      recipient: RECIPIENT,
      unreachableRecipient: BLOCKED,
      refusedPort: channel(server, { password: WRONG_PASSWORD }),
      credential: WRONG_PASSWORD,
    };
  },
});

describe('the smtp channel on the wire (TD-039 decisions 6 and 7)', () => {
  it('sends one text/plain; charset=utf-8 part to exactly one address, after TLS and AUTH', async () => {
    const server = await serve();
    await channel(server).send({
      recipient: RECIPIENT,
      subject: 'Your task needs you',
      text: 'PROJ-1 is waiting for you.\nhttps://agentic.example.test/tasks/1',
    });
    expect(server.messages).toHaveLength(1);
    const [message] = server.messages;
    expect(message?.to).toEqual([RECIPIENT]);
    const headers = (message?.raw ?? '').split('\r\n\r\n')[0] ?? '';
    expect(headers).toMatch(/^Content-Type: text\/plain; charset=utf-8$/m);
    expect(headers).not.toMatch(/multipart|text\/html/i);
    expect(headers.match(/^Content-Type:/gim)).toHaveLength(1);
    // Every command after the greeting's EHLO and STARTTLS ran inside TLS.
    const plain = server.commands
      .filter((command) => !command.tls)
      .map((c) => c.line.split(' ')[0]);
    expect(plain).toEqual(['EHLO', 'STARTTLS']);
    expect(server.commands.some((c) => c.line.startsWith('AUTH') && c.tls)).toBe(true);
  });

  it('refuses a non-text/plain part before any connection, and what it sends passes the same read-back', async () => {
    // The read-back the channel applies to every composed message (decision 6): an HTML part, a
    // multipart body or a second Content-Type is refused.
    for (const raw of [
      'Content-Type: text/html; charset=utf-8\r\n\r\n<b>bold</b>',
      'Content-Type: multipart/alternative; boundary="b"\r\n\r\n--b\r\n',
      'Content-Type: text/plain; charset=utf-8\r\nContent-Type: text/html\r\n\r\nx',
      'Subject: no content type\r\n\r\nx',
    ]) {
      expect(() => assertPlainTextOnly(Buffer.from(raw, 'latin1')), raw).toThrow(
        /text\/plain|Content-Type/,
      );
    }
    const server = await serve();
    await channel(server).send({ recipient: RECIPIENT, subject: 'Read back', text: 'x' });
    const received = server.messages[0]?.raw ?? '';
    expect(() => assertPlainTextOnly(Buffer.from(received, 'latin1'))).not.toThrow();
  });

  it('writes Reply-To only when the channel names one, and never adds it to the envelope', async () => {
    const server = await serve();
    await channel(server, { reply_to: 'support@example.test' }).send({
      recipient: RECIPIENT,
      subject: 'With Reply-To',
      text: 'x',
    });
    await channel(server).send({ recipient: RECIPIENT, subject: 'Without Reply-To', text: 'x' });
    expect(server.messages).toHaveLength(2);
    const [withReplyTo, without] = server.messages.map(
      (message) => message.raw.split('\r\n\r\n')[0] ?? '',
    );
    expect(withReplyTo?.match(/^Reply-To:.*$/gim)).toEqual(['Reply-To: support@example.test']);
    expect(without).not.toMatch(/^Reply-To:/im);
    // The reply address routes a person's answer; it is never a recipient of this message.
    expect(server.messages.map((message) => message.to)).toEqual([[RECIPIENT], [RECIPIENT]]);
  });

  it('sends over implicit TLS too', async () => {
    const server = await serve({ mode: 'implicit' });
    await channel(server, { tls: 'implicit' }).send({
      recipient: RECIPIENT,
      subject: 'Implicit',
      text: 'x',
    });
    expect(server.messages).toHaveLength(1);
    expect(server.commands.every((command) => command.tls)).toBe(true);
  });

  it('refuses a server that does not offer STARTTLS, before any AUTH or MAIL', async () => {
    const server = await serve({ offerStartTls: false });
    const error = await expectIntegrationError(
      () => channel(server).send({ recipient: RECIPIENT, subject: 'x', text: 'x' }),
      'invalid_request',
    );
    expect(error.message).toContain('did not start TLS');
    expect(server.connections(), 'the refusal is the server’s, so it was reached').toBe(1);
    expect(server.commands.map((command) => command.line.split(' ')[0])).toEqual([
      'EHLO',
      'STARTTLS',
    ]);
    expect(server.authArguments).toEqual([]);
    expect(server.messages).toEqual([]);
  });

  it('refuses a certificate the platform does not trust, before any AUTH', async () => {
    const server = await serve();
    await expectIntegrationError(() => channel(server, {}, false).testConnection(), 'unavailable');
    expect(server.authArguments).toEqual([]);
    expect(server.commands.some((command) => command.line.startsWith('AUTH'))).toBe(false);
  });

  it('refuses a host nobody declared at send, opening no connection', async () => {
    const server = await serve();
    const audit = createMemoryAuditLog();
    const executor = createIntegrationActionExecutor({
      egress: createIntegrationEgressPolicy(['smtp.declared.example.test']),
      auditLog: audit,
      redactor: noSecretsRedactor(),
      timer: createVirtualTimer({ autoAdvance: true }),
      clock: fixedClock('2026-11-30T12:00:00.000Z'),
    });
    await expect(
      sendThroughNotificationChannel({
        executor,
        channel: channel(server),
        redactor: noSecretsRedactor(),
        message: { recipient: RECIPIENT, subject: 'x', text: 'x' },
        payload: { provider: 'smtp', purpose: 'contract' },
        mode: 'normal',
      }),
    ).rejects.toBeInstanceOf(IntegrationEgressRefusedError);
    expect(server.connections()).toBe(0);
    // The positive anchor: the same channel, declared, does connect.
    const open = createIntegrationActionExecutor({
      egress: createIntegrationEgressPolicy(['127.0.0.1']),
      auditLog: audit,
      redactor: noSecretsRedactor(),
      timer: createVirtualTimer({ autoAdvance: true }),
      clock: fixedClock('2026-11-30T12:00:00.000Z'),
    });
    await sendThroughNotificationChannel({
      executor: open,
      channel: channel(server),
      redactor: noSecretsRedactor(),
      message: { recipient: RECIPIENT, subject: 'x', text: 'x' },
      payload: { provider: 'smtp', purpose: 'contract' },
      mode: 'normal',
    });
    expect(server.connections()).toBe(1);
  });

  it('names its host to the write-time sweep, so a save to an undeclared host is refused', () => {
    const entry = findShippedProvider('smtp');
    expect(entry?.type).toBe('notification');
    const urls = entry?.derivedEgressUrlsOf({ host: 'smtp.undeclared.example.test' }) ?? [];
    expect(urls).toEqual(['https://smtp.undeclared.example.test']);
    const policy = createIntegrationEgressPolicy(['smtp.declared.example.test']);
    expect(urls.map((url) => policy.check(url).allowed)).toEqual([false]);
    expect(
      (entry?.derivedEgressUrlsOf({ host: 'smtp.declared.example.test' }) ?? []).map(
        (url) => policy.check(url).allowed,
      ),
    ).toEqual([true]);
  });

  it('a shadow task’s message reaches no server', async () => {
    const server = await serve();
    const outcome = await sendThroughNotificationChannel({
      executor: createIntegrationActionExecutor({
        egress: createIntegrationEgressPolicy(['127.0.0.1']),
        auditLog: createMemoryAuditLog(),
        redactor: noSecretsRedactor(),
        timer: createVirtualTimer({ autoAdvance: true }),
        clock: fixedClock('2026-11-30T12:00:00.000Z'),
      }),
      channel: channel(server),
      redactor: noSecretsRedactor(),
      message: { recipient: RECIPIENT, subject: 'x', text: 'x' },
      payload: { provider: 'smtp', purpose: 'contract' },
      mode: 'shadow',
    });
    expect(outcome.delivered).toBe(false);
    expect(server.connections()).toBe(0);
  });

  it('bounds every phase of the session and the message size with its own constants', async () => {
    const options = smtpTransportOptions(
      smtpConfigSchema.parse({
        host: 'smtp.example.test',
        port: 587,
        tls: 'starttls',
        username: USERNAME,
        from_address: 'agentic@example.test',
        password: PASSWORD,
      }),
    );
    expect(options).toMatchObject({
      connectionTimeout: SMTP_TIMEOUTS.connectionMs,
      greetingTimeout: SMTP_TIMEOUTS.greetingMs,
      socketTimeout: SMTP_TIMEOUTS.socketMs,
      dnsTimeout: SMTP_TIMEOUTS.dnsMs,
    });
    for (const timeout of Object.values(SMTP_TIMEOUTS)) {
      expect(timeout).toBeGreaterThan(0);
      expect(timeout).toBeLessThanOrEqual(30_000);
    }
    await expect(
      composeSmtpMessage({
        from: { name: 'Agentic', address: 'agentic@example.test' },
        to: RECIPIENT,
        subject: 'x',
        text: 'x'.repeat(SMTP_MAX_MESSAGE_BYTES + 1),
      }),
    ).rejects.toThrow(/past the channel/);
  });
});

describe('the SMTP credential’s wire forms are redacted (BACKLOG 1682, TD-039 decision 7)', () => {
  const plain = authPlainArgument(USERNAME, WRONG_PASSWORD);
  const login = authLoginLines(USERNAME, WRONG_PASSWORD);
  const FORMS = [WRONG_PASSWORD, plain, login.password, login.username];

  const expectNoForm = (label: string, text: string): void => {
    for (const form of FORMS) {
      expect(text, `${label} carries a credential form`).not.toContain(form);
    }
  };

  const capturingLogger = (lines: string[]): Logger => {
    const push = (fields: unknown, message: string) => {
      lines.push(`${message} ${JSON.stringify(fields)}`);
    };
    return { debug: push, info: push, warn: push, error: push };
  };

  it.each([
    ['AUTH PLAIN', ['PLAIN'] as const, [plain]],
    ['AUTH LOGIN', ['LOGIN'] as const, [login.username, login.password]],
  ])(
    '%s: the forms reach the server, and nothing the platform keeps',
    async (_name, mechanisms, onWire) => {
      const server = await serve({ authMechanisms: mechanisms });
      const port = channel(server, { password: WRONG_PASSWORD });

      // 1 — a thrown send.
      let thrown: unknown;
      try {
        await port.send({ recipient: RECIPIENT, subject: 'x', text: 'x' });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(IntegrationError);
      expect((thrown as IntegrationError).code).toBe('unauthorised');

      // The harness canary: the forms really were on the wire, and the server echoed them.
      expect(server.authArguments).toEqual(expect.arrayContaining(onWire));
      expect((thrown as Error).message).toContain('[REDACTED:integration:smtp:');
      expectNoForm('the thrown error', surfaceOf(thrown));

      // 2 — the probe's detail.
      const probe = await port.testConnection();
      expect(probe.ok).toBe(false);
      expectNoForm('the probe detail', probe.detail ?? '');

      // 3 — through the executor: the audit row, its event and the log lines.
      const audit = createMemoryAuditLog();
      const lines: string[] = [];
      const executor = createIntegrationActionExecutor({
        egress: createIntegrationEgressPolicy(['127.0.0.1']),
        auditLog: audit,
        redactor: noSecretsRedactor(),
        timer: createVirtualTimer({ autoAdvance: true }),
        clock: fixedClock('2026-11-30T12:00:00.000Z'),
        logger: capturingLogger(lines),
      });
      const outcome = await probeNotificationChannel({
        executor,
        channel: port,
        redactor: noSecretsRedactor(),
        payload: { provider: 'smtp' },
        now: () => '2026-11-30T12:00:00.000Z',
      });
      expect(outcome.ok).toBe(false);
      expectNoForm('the probe outcome', outcome.detail);
      await expect(
        sendThroughNotificationChannel({
          executor,
          channel: port,
          redactor: noSecretsRedactor(),
          message: { recipient: RECIPIENT, subject: 'x', text: 'x' },
          payload: { provider: 'smtp', purpose: 'contract' },
          mode: 'normal',
        }),
      ).rejects.toBeInstanceOf(IntegrationError);
      expect(audit.entries.length, 'the executor recorded the calls it made').toBeGreaterThan(0);
      expectNoForm('the audit rows', JSON.stringify(audit.entries));
      expectNoForm('the audit events', JSON.stringify(audit.events));
      expectNoForm('the log lines', lines.join('\n'));
    },
  );

  it('redacts a failing server’s own answer that quotes the password', async () => {
    const server = await serve({ startTlsAnswer: `454 4.7.0 TLS not available, ${PASSWORD}` });
    const error = await expectIntegrationError(
      () => channel(server).send({ recipient: RECIPIENT, subject: 'x', text: 'x' }),
      'invalid_request',
    );
    // The canary: the server's answer carried the password.
    expect(error.message).toContain('454 4.7.0 TLS not available');
    expect(error.message).toContain('[REDACTED:integration:smtp:password]');
    expect(surfaceOf(error)).not.toContain(PASSWORD);
  });
});
