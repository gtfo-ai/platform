/**
 * *Verify your email* — a person proves the address personal email goes to (TD-039 decision 4,
 * S-31.2).
 *
 *   POST /api/me/email-verification   send the signed-in person a link to their own address
 *
 * Email is sent to a person only when `users.email_verified` is true, because an invitee types
 * their own address and nobody checked it. This route is how it becomes true: it sends **Better
 * Auth's** verification link (`auth.api.sendVerificationEmail`, in-process with the caller's
 * session, so it can only go to the session's own address) over the organisation's `smtp` channel,
 * and the person's click on `GET /api/auth/verify-email` — Better Auth's token check — sets the
 * flag. A change of address clears it again (`auth/better-auth.ts`,
 * `clearVerificationOnAddressChange`).
 *
 * **Bounded** (BACKLOG 1679): one ask a minute and five a day per person, thirty an hour across the
 * organisation (`queries/email-verification-queries.ts`), recorded as the ask's `human_actions` row
 * under one advisory lock, so every API process shares the count. Better Auth's own
 * `POST /api/auth/send-verification-email` is refused at the mount (`auth/plugin.ts`): its
 * session-less branch would mail any unverified address an anonymous caller names. And the hook
 * itself sends only inside this route's `withVerificationAsk`, so no other path reaches a mailbox.
 *
 * Every refusal says what happened, why and what to do next: already verified, no email channel
 * set up (an administrator's step), too many asks (when to try again), the email server refused
 * (a sentence only: the server's answer is the administrator's, on the channel's health).
 */
import { IntegrationError } from '@platform/application';
import { apiErrorSchema, emailVerificationRequestedSchema } from '@platform/contracts';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { EMAIL_VERIFICATION_EXPIRES_IN_SECONDS, withVerificationAsk } from '../auth/better-auth.js';
import { requireSession } from '../auth/plugin.js';
import { HttpError } from '../errors.js';
import { EmailChannelNotConfiguredError, type PlatformEmail } from '../notification-email.js';
import {
  admitEmailVerificationAsk,
  type EmailVerificationAdmission,
} from '../queries/email-verification-queries.js';
import { type Database, findEmailState } from '../queries/identity-queries.js';

/**
 * Where Better Auth sends the browser once the link is opened: the person's own Settings page,
 * relative, so its origin check (`originCheck` on `verify-email`) admits it.
 */
export const EMAIL_VERIFIED_CALLBACK_PATH = '/settings/session';

/** What the route needs beyond the database: the channel's state and Better Auth's send. */
export interface EmailVerificationCommands {
  /** Whether the organisation's email channel is set up. */
  readonly configured: () => Promise<boolean>;
  /**
   * Better Auth's `sendVerificationEmail`, in-process, with the caller's own request headers — so
   * the session decides the address, never the body.
   */
  readonly send: (input: { readonly headers: Headers; readonly email: string }) => Promise<void>;
}

/**
 * The commands over a Better Auth instance and the platform's email — the one composition
 * `app.ts` and the integration tier both use, so the test drives the production wiring.
 */
export const emailVerificationCommands = (input: {
  readonly auth: {
    readonly api: {
      readonly sendVerificationEmail: (request: {
        body: { email: string; callbackURL?: string };
        headers: Headers;
      }) => Promise<unknown>;
    };
  };
  readonly email: Pick<PlatformEmail, 'configured'>;
}): EmailVerificationCommands => ({
  configured: input.email.configured,
  send: async ({ headers, email }) => {
    // The only scope in which Better Auth's hook sends (`withVerificationAsk`).
    await withVerificationAsk(() =>
      input.auth.api.sendVerificationEmail({
        body: { email, callbackURL: EMAIL_VERIFIED_CALLBACK_PATH },
        headers,
      }),
    );
  },
});

/** The two reads the route makes; the production ones are the database's. */
export interface MeEmailQueries {
  readonly emailState: (
    userId: string,
  ) => Promise<{ readonly email: string; readonly emailVerified: boolean } | null>;
  readonly admit: (input: {
    readonly userId: string;
    readonly now: Date;
  }) => Promise<EmailVerificationAdmission>;
}

export interface MeEmailRoutesOptions {
  readonly database: Database;
  /** Absent: the database's (`findEmailState`, `admitEmailVerificationAsk`). */
  readonly queries?: MeEmailQueries;
  /** `null` on a process with no integration stack: the route answers 503 by name. */
  readonly commands: EmailVerificationCommands | null;
  readonly now?: () => Date;
}

/** What a person reads when an ask is refused for its rate, per limit. */
const LIMIT_SENTENCE: Readonly<
  Record<Extract<EmailVerificationAdmission, { status: 'limited' }>['limit'], string>
> = {
  person_cooldown:
    'a verification link was sent to you less than a minute ago; check your inbox (and spam folder) for it, or ask again in a minute',
  person_day:
    'you have asked for five verification links in the last 24 hours, so no more are sent today; use the newest one, or ask again later',
  channel_hour:
    'the organisation’s email channel has sent its hourly share of verification links; ask again later',
};

/** The first error in a cause chain that `predicate` accepts. */
const findInChain = <T>(
  error: unknown,
  predicate: (candidate: unknown) => candidate is T,
): T | null => {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined && current !== null; depth += 1) {
    if (predicate(current)) {
      return current;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return null;
};

export const registerMeEmailRoutes = async (
  app: FastifyInstance,
  options: MeEmailRoutesOptions,
): Promise<void> => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const now = options.now ?? (() => new Date());
  const queries: MeEmailQueries = options.queries ?? {
    emailState: async (userId) => findEmailState(options.database, userId),
    admit: async (input) => admitEmailVerificationAsk(options.database, input),
  };

  typed.post(
    '/api/me/email-verification',
    {
      // Before the body is validated, so an anonymous request with a body is 401, never a 400.
      preValidation: async (request: FastifyRequest) => {
        await requireSession(request);
      },
      schema: {
        summary: 'Send yourself the link that verifies your email address',
        description:
          'Personal email is sent only to a verified address (TD-039 decision 4). This sends Better Auth’s verification link to **the signed-in person’s own address** over the organisation’s email channel; opening it (`GET /api/auth/verify-email`) verifies the address. The link is valid one hour and is never in this answer. `409 email_already_verified`; `409 email_channel_not_configured` when no administrator has set up the email channel; `429 email_verification_rate_limited` with `Retry-After` past one ask a minute or five a day per person, or thirty an hour across the organisation (BACKLOG 1679); `502 email_verification_send_failed` when the channel could not send — a sentence only, never the email server’s answer, which is recorded on the channel’s health and in the audit for an administrator; `503 email_verification_unavailable` on a process with no integration stack. Any signed-in person. An admitted ask leaves one `human_actions` row.',
        tags: ['identity'],
        response: {
          200: emailVerificationRequestedSchema,
          409: apiErrorSchema,
          429: apiErrorSchema,
          502: apiErrorSchema,
          503: apiErrorSchema,
        },
      },
    },
    async (request: FastifyRequest, reply) => {
      const actor = await requireSession(request);
      const state = await queries.emailState(actor.userId);
      if (state === null) {
        throw new HttpError(401, 'unauthenticated', 'this endpoint needs an authenticated session');
      }
      if (state.emailVerified) {
        throw new HttpError(
          409,
          'email_already_verified',
          `your address ${state.email} is already verified, so there is nothing to send`,
        );
      }
      const commands = options.commands;
      if (commands === null) {
        throw new HttpError(
          503,
          'email_verification_unavailable',
          'this process composed no integration stack, so it cannot send email; ask an instance that serves the API with its workers',
        );
      }
      if (!(await commands.configured())) {
        throw new HttpError(
          409,
          'email_channel_not_configured',
          'no email channel is set up yet, so the platform cannot send you a link; ask an administrator to set up Email under Settings → Notification channels',
        );
      }
      const admission = await queries.admit({ userId: actor.userId, now: now() });
      if (admission.status === 'limited') {
        reply.header('retry-after', String(admission.retryAfterSeconds));
        throw new HttpError(
          429,
          'email_verification_rate_limited',
          LIMIT_SENTENCE[admission.limit],
        );
      }
      try {
        await commands.send({
          headers: fromNodeHeaders(request.raw.headers),
          email: state.email,
        });
      } catch (error) {
        if (
          findInChain(
            error,
            (e): e is EmailChannelNotConfiguredError => e instanceof EmailChannelNotConfiguredError,
          )
        ) {
          throw new HttpError(
            409,
            'email_channel_not_configured',
            'the email channel was removed just now, so the platform cannot send you a link; ask an administrator to set up Email under Settings → Notification channels',
          );
        }
        // A provider's refusal or outage, or a stored channel that cannot be built: the caller is
        // any member, so they get what, why and what next — never the mail server's own words
        // (its host, an address, a login), which stay in the channel's health and the audit row an
        // administrator reads (`createPlatformEmail` records them).
        if (
          findInChain(error, (e): e is IntegrationError => e instanceof IntegrationError) !==
            null ||
          findInChain(error, (e): e is HttpError => e instanceof HttpError) !== null
        ) {
          throw new HttpError(
            502,
            'email_verification_send_failed',
            'the organisation’s email channel could not send your link; its administrator can see why under Settings → Notification channels. Try again later',
          );
        }
        throw error;
      }
      return { email: state.email, expires_in_seconds: EMAIL_VERIFICATION_EXPIRES_IN_SECONDS };
    },
  );
};
