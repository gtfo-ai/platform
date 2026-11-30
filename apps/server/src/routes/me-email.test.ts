/**
 * *Verify your email* at the route tier (S-31.2 acceptance 3, BACKLOG 1679) — with **no database**:
 * the two reads and the send are injected, so each refusal is asserted with the send never reached,
 * and the one admitted ask with the send reached exactly once, with the caller's own address and
 * session headers. The database half (the rate limit under its lock, Better Auth's real link, the
 * click that verifies, an address change that clears it) is
 * `test/integration/server/email-verification.integration.test.ts`.
 */
import { IntegrationError } from '@platform/application';
import { type FastifyInstance, fastify } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, describe, expect, it } from 'vitest';
import { EMAIL_VERIFICATION_EXPIRES_IN_SECONDS } from '../auth/better-auth.js';
import { toApiError } from '../errors.js';
import { EmailChannelNotConfiguredError } from '../notification-email.js';
import type { EmailVerificationAdmission } from '../queries/email-verification-queries.js';
import {
  EMAIL_VERIFIED_CALLBACK_PATH,
  type EmailVerificationCommands,
  emailVerificationCommands,
  registerMeEmailRoutes,
} from './me-email.js';

const USER = '00000000-0000-4000-8000-0000003102d1';
const ADDRESS = 'person@example.test';

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

interface Script {
  readonly signedIn?: boolean;
  readonly verified?: boolean;
  readonly commands?: 'none' | 'configured' | 'unconfigured';
  readonly admission?: EmailVerificationAdmission;
  readonly sendFails?: unknown;
}

const build = async (script: Script = {}) => {
  const sent: { email: string; cookie: string | null }[] = [];
  const admitted: string[] = [];
  const instance = fastify();
  instance.setValidatorCompiler(validatorCompiler);
  instance.setSerializerCompiler(serializerCompiler);
  instance.setErrorHandler(async (error, _request, reply) => {
    const mapped = toApiError(error, 'test-request');
    return reply.status(mapped.statusCode).send(mapped.body);
  });
  if (script.signedIn !== false) {
    instance.addHook('onRequest', async (request) => {
      request.actor = {
        userId: USER,
        email: ADDRESS,
        name: 'Person',
        role: 'viewer',
        sessionId: 'session-1',
      };
    });
  }
  const commands: EmailVerificationCommands | null =
    script.commands === 'none'
      ? null
      : {
          configured: async () => script.commands !== 'unconfigured',
          send: async ({ headers, email }) => {
            sent.push({ email, cookie: headers.get('cookie') });
            if (script.sendFails !== undefined) {
              throw script.sendFails;
            }
          },
        };
  await registerMeEmailRoutes(instance, {
    database: {} as never,
    queries: {
      emailState: async () => ({ email: ADDRESS, emailVerified: script.verified === true }),
      admit: async ({ userId }) => {
        admitted.push(userId);
        return script.admission ?? { status: 'admitted' };
      },
    },
    commands,
  });
  await instance.ready();
  app = instance;
  const ask = () =>
    instance.inject({
      method: 'POST',
      url: '/api/me/email-verification',
      headers: { cookie: 'session=FAKE-session-cookie' },
      payload: {},
    });
  return { ask, sent, admitted };
};

const codeOf = (response: { json: () => unknown }): string =>
  (response.json() as { error: { code: string } }).error.code;

describe('POST /api/me/email-verification', () => {
  it('sends the link once, to the caller’s own address, with the caller’s session', async () => {
    const { ask, sent, admitted } = await build();
    const response = await ask();
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      email: ADDRESS,
      expires_in_seconds: EMAIL_VERIFICATION_EXPIRES_IN_SECONDS,
    });
    expect(admitted).toEqual([USER]);
    expect(sent).toEqual([{ email: ADDRESS, cookie: 'session=FAKE-session-cookie' }]);
  });

  it('refuses an anonymous caller, before anything else', async () => {
    const { ask, sent, admitted } = await build({ signedIn: false });
    const response = await ask();
    expect(`${response.statusCode} ${codeOf(response)}`).toBe('401 unauthenticated');
    expect(admitted).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('refuses an address that is already verified, sending nothing', async () => {
    const { ask, sent, admitted } = await build({ verified: true });
    const response = await ask();
    expect(`${response.statusCode} ${codeOf(response)}`).toBe('409 email_already_verified');
    expect(admitted).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('says no email channel is set up, and counts no ask', async () => {
    const { ask, sent, admitted } = await build({ commands: 'unconfigured' });
    const response = await ask();
    expect(`${response.statusCode} ${codeOf(response)}`).toBe('409 email_channel_not_configured');
    expect(response.body).toContain('Settings → Notification channels');
    expect(admitted).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('answers 503 by name on a process with no integration stack', async () => {
    const { ask } = await build({ commands: 'none' });
    const response = await ask();
    expect(`${response.statusCode} ${codeOf(response)}`).toBe('503 email_verification_unavailable');
  });

  it.each([
    ['person_cooldown', 42, 'less than a minute ago'],
    ['person_day', 3600, 'five verification links'],
    ['channel_hour', 900, 'hourly share'],
  ] as const)(
    'refuses a %s ask with Retry-After, sending nothing',
    async (limit, seconds, words) => {
      const { ask, sent } = await build({
        admission: { status: 'limited', limit, retryAfterSeconds: seconds },
      });
      const response = await ask();
      expect(`${response.statusCode} ${codeOf(response)}`).toBe(
        '429 email_verification_rate_limited',
      );
      expect(response.headers['retry-after']).toBe(String(seconds));
      expect(response.body).toContain(words);
      expect(sent).toEqual([]);
    },
  );

  it('answers 502 with a sentence and none of the email server’s words when the send fails', async () => {
    const failure = new IntegrationError(
      'unauthorised',
      'smtp',
      'the SMTP server refused the login (EAUTH at AUTH PLAIN): 535 [REDACTED:integration:smtp:password]',
    );
    for (const thrown of [failure, new Error('wrapped by the auth library', { cause: failure })]) {
      const { ask } = await build({ sendFails: thrown });
      const response = await ask();
      expect(`${response.statusCode} ${codeOf(response)}`).toBe(
        '502 email_verification_send_failed',
      );
      // A member is told what and what next, never the mail server's words (host, login, answer).
      expect(response.body).not.toContain('535');
      expect(response.body).not.toContain('REDACTED');
      expect(response.body).not.toContain('SMTP server');
      expect(response.body).toContain('Settings → Notification channels');
      await app?.close();
      app = undefined;
    }
  });

  it('answers 409 when the email channel disappeared between the check and the send', async () => {
    const { ask } = await build({ sendFails: new EmailChannelNotConfiguredError() });
    const response = await ask();
    expect(`${response.statusCode} ${codeOf(response)}`).toBe('409 email_channel_not_configured');
  });
});

describe('emailVerificationCommands — the production composition', () => {
  it('asks Better Auth for the link with the caller’s headers and the Settings page to return to', async () => {
    const calls: unknown[] = [];
    const commands = emailVerificationCommands({
      auth: {
        api: {
          sendVerificationEmail: async (request) => {
            calls.push(request);
            return { status: true };
          },
        },
      },
      email: { configured: async () => true },
    });
    const headers = new Headers({ cookie: 'session=FAKE' });
    await commands.send({ headers, email: ADDRESS });
    expect(calls).toEqual([
      { body: { email: ADDRESS, callbackURL: EMAIL_VERIFIED_CALLBACK_PATH }, headers },
    ]);
    expect(EMAIL_VERIFIED_CALLBACK_PATH.startsWith('/')).toBe(true);
    // Relative to this origin: a second slash would make it protocol-relative (another host).
    expect(EMAIL_VERIFIED_CALLBACK_PATH.charAt(1)).not.toBe('/');
  });
});
