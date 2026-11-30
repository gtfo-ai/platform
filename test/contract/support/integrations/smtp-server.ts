/**
 * An in-process SMTP server for the `smtp` channel's contract test (TD-039 decision 7, S-31.2).
 *
 * Small on purpose — enough of RFC 5321 for one client to greet, upgrade, log in and send one
 * message — and **harsh where it matters**: a refused login echoes the password *and* the AUTH
 * argument it received back in its `535`, the way a careless server or a proxy's error page can, so
 * a test that finds no credential in what the adapter raised has proven the adapter's redaction,
 * not a polite server (the fake channel's divergence 1, applied to the wire).
 *
 * It records what it saw — every command line, the AUTH arguments, each message's bytes — so a test
 * can assert both directions: what reached the server, and what never did (no `AUTH` before TLS).
 *
 * **The certificate is made at test time** with the `openssl` binary (present on every CI runner
 * and developer machine this repository supports): a private key checked into the repository would
 * be a credential in the tree (BD-002) and trip the secret scan. It names `127.0.0.1` and
 * `localhost`, and the adapter trusts it through its factory-only `trustedCa` seam — certificate
 * verification stays on, which is the point.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer, TLSSocket } from 'node:tls';

export interface TestCertificate {
  readonly key: string;
  readonly cert: string;
}

/** A throwaway self-signed certificate for `127.0.0.1` and `localhost`, valid for a day. */
export const makeTestCertificate = (): TestCertificate => {
  const directory = mkdtempSync(join(tmpdir(), 'smtp-contract-'));
  try {
    const key = join(directory, 'key.pem');
    const cert = join(directory, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1,DNS:localhost',
      ],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

export interface FakeSmtpServerOptions {
  readonly certificate: TestCertificate;
  /** `starttls`: plain greeting, STARTTLS offered; `implicit`: TLS from the first byte. */
  readonly mode: 'starttls' | 'implicit';
  /** For `starttls`: whether EHLO advertises STARTTLS at all. */
  readonly offerStartTls?: boolean;
  /** For `starttls`: what STARTTLS answers instead of `220` — a failing server's own words. */
  readonly startTlsAnswer?: string;
  /** The mechanisms EHLO advertises after TLS. */
  readonly authMechanisms?: readonly ('PLAIN' | 'LOGIN')[];
  readonly username: string;
  readonly password: string;
  /** Recipients `RCPT TO` refuses with a permanent `550`. */
  readonly unreachable?: readonly string[];
}

export interface FakeSmtpServer {
  readonly port: number;
  /** Every command line the server read, in order, with its TLS state. */
  readonly commands: readonly { readonly line: string; readonly tls: boolean }[];
  /** Every AUTH argument the server read (PLAIN's one, LOGIN's two), verbatim. */
  readonly authArguments: readonly string[];
  /** Every message accepted, as the bytes between `DATA` and the final dot. */
  readonly messages: readonly {
    readonly from: string;
    readonly to: string[];
    readonly raw: string;
  }[];
  /** How many connections the server accepted. */
  readonly connections: () => number;
  readonly close: () => Promise<void>;
}

const base64Decode = (text: string): string => Buffer.from(text, 'base64').toString('utf8');

export const startFakeSmtpServer = async (
  options: FakeSmtpServerOptions,
): Promise<FakeSmtpServer> => {
  const commands: { line: string; tls: boolean }[] = [];
  const authArguments: string[] = [];
  const messages: { from: string; to: string[]; raw: string }[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const mechanisms = options.authMechanisms ?? ['PLAIN', 'LOGIN'];
  const unreachable = new Set(options.unreachable ?? []);

  const session = (initial: Socket, startsSecure: boolean): void => {
    let socket: Socket = initial;
    let secure = startsSecure;
    let buffer = '';
    let inData = false;
    let data = '';
    let from = '';
    let to: string[] = [];
    let authenticated = false;
    /** The pending step of a multi-line AUTH exchange. */
    let authStep:
      | null
      | { kind: 'plain' }
      | { kind: 'login-user' }
      | { kind: 'login-pass'; user: string } = null;
    const write = (line: string): void => {
      socket.write(`${line}\r\n`);
    };
    const checkLogin = (user: string, password: string, argument: string): void => {
      if (user === options.username && password === options.password) {
        authenticated = true;
        write('235 2.7.0 Authentication successful');
        return;
      }
      // The harsh echo: the argument as it arrived on the wire, and the password it decodes to.
      write(`535 5.7.8 Authentication failed for ${argument} (password ${password})`);
    };
    const ehlo = (): void => {
      const lines = ['250-fake.smtp.test'];
      if (!secure && options.offerStartTls !== false) {
        lines.push('250-STARTTLS');
      }
      if (secure) {
        lines.push(`250-AUTH ${mechanisms.join(' ')}`);
      }
      lines.push('250-SIZE 1048576');
      lines.push('250 8BITMIME');
      socket.write(`${lines.join('\r\n')}\r\n`);
    };
    const onLine = (line: string): void => {
      if (authStep !== null) {
        authArguments.push(line);
        const step = authStep;
        authStep = null;
        if (step.kind === 'plain') {
          const [, user = '', password = ''] = base64Decode(line).split('\0');
          checkLogin(user, password, line);
        } else if (step.kind === 'login-user') {
          authStep = { kind: 'login-pass', user: base64Decode(line) };
          write('334 UGFzc3dvcmQ6');
        } else {
          checkLogin(step.user, base64Decode(line), line);
        }
        return;
      }
      commands.push({ line, tls: secure });
      const verb = line.split(' ')[0]?.toUpperCase() ?? '';
      switch (verb) {
        case 'EHLO':
          ehlo();
          return;
        case 'HELO':
          write('250 fake.smtp.test');
          return;
        case 'STARTTLS': {
          if (secure || options.offerStartTls === false) {
            write('502 5.5.1 STARTTLS not available');
            return;
          }
          if (options.startTlsAnswer !== undefined) {
            write(options.startTlsAnswer);
            return;
          }
          write('220 2.0.0 Ready to start TLS');
          socket.removeAllListeners('data');
          const upgraded = new TLSSocket(socket, {
            isServer: true,
            key: options.certificate.key,
            cert: options.certificate.cert,
          });
          upgraded.on('error', () => undefined);
          socket = upgraded;
          secure = true;
          buffer = '';
          upgraded.on('data', onData);
          return;
        }
        case 'AUTH': {
          if (!secure) {
            write('538 5.7.11 Encryption required for requested authentication mechanism');
            return;
          }
          const [, mechanism = '', argument] = line.split(' ');
          if (mechanism.toUpperCase() === 'PLAIN') {
            if (argument === undefined) {
              authStep = { kind: 'plain' };
              write('334 ');
              return;
            }
            authArguments.push(argument);
            const [, user = '', password = ''] = base64Decode(argument).split('\0');
            checkLogin(user, password, argument);
            return;
          }
          if (mechanism.toUpperCase() === 'LOGIN') {
            authStep = { kind: 'login-user' };
            write('334 VXNlcm5hbWU6');
            return;
          }
          write('504 5.5.4 Unrecognized authentication type');
          return;
        }
        case 'MAIL':
          if (!authenticated) {
            write('530 5.7.0 Authentication required');
            return;
          }
          from = line.replace(/^MAIL FROM:\s*/i, '').replace(/\s.*$/, '');
          to = [];
          write('250 2.1.0 Ok');
          return;
        case 'RCPT': {
          const recipient = line
            .replace(/^RCPT TO:\s*/i, '')
            .replace(/\s.*$/, '')
            .replace(/^<|>$/g, '');
          if (unreachable.has(recipient)) {
            write('550 5.1.1 Recipient address rejected: user unknown');
            return;
          }
          to.push(recipient);
          write('250 2.1.5 Ok');
          return;
        }
        case 'DATA':
          inData = true;
          data = '';
          write('354 End data with <CR><LF>.<CR><LF>');
          return;
        case 'RSET':
          from = '';
          to = [];
          write('250 2.0.0 Ok');
          return;
        case 'NOOP':
          write('250 2.0.0 Ok');
          return;
        case 'QUIT':
          write('221 2.0.0 Bye');
          socket.end();
          return;
        default:
          write('502 5.5.2 Command not recognized');
      }
    };
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('latin1');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) {
            return;
          }
          data += buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          messages.push({ from, to: [...to], raw: data });
          write('250 2.0.0 Ok: queued as FAKE1');
          continue;
        }
        const newline = buffer.indexOf('\r\n');
        if (newline === -1) {
          return;
        }
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        onLine(line);
      }
    };
    socket.on('data', onData);
    socket.on('error', () => undefined);
    write('220 fake.smtp.test ESMTP ready');
  };

  const onConnection = (socket: Socket, secure: boolean): void => {
    connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    session(socket, secure);
  };

  const server: Server =
    options.mode === 'implicit'
      ? createTlsServer(
          { key: options.certificate.key, cert: options.certificate.cert },
          (socket) => onConnection(socket, true),
        )
      : createServer((socket) => onConnection(socket, false));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    port,
    commands,
    authArguments,
    messages,
    connections: () => connections,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};
