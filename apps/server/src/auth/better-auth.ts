/**
 * Better Auth, configured for this platform (TD-022).
 *
 * What TD-022 asks for and where it is realised here:
 *
 * | TD-022 | here |
 * |---|---|
 * | email + password with Argon2id at OWASP parameters (`@node-rs/argon2`) | `emailAndPassword.password` |
 * | opaque database sessions, 7-day sliding, revocable | `session` |
 * | `__Host-` cookie, SameSite=Lax | `advanced.cookies.session_token` + `sessionCookieName` |
 * | the `admin` plugin | `plugins` |
 * | our own RBAC with numeric role levels | not here — `packages/domain`'s `can()`, via `rbac.ts` |
 * | OIDC-ready schema | the `accounts` table of migration 0011 |
 *
 * ### Why the field maps exist
 * Better Auth names its fields in camelCase; the platform's wire and column format is snake_case
 * everywhere (CLAUDE.md). Rather than making the auth tables the one snake_case exception, every
 * field is mapped to its column here. `test/integration/auth/better-auth-schema.integration.test.ts`
 * asks Better Auth itself whether migration 0011 satisfies this configuration, so a version bump
 * that adds a column fails a test instead of a login.
 *
 * ### Why `role` stays an enum in the database
 * `users.role` is the `user_role` enum of migration 0002. Better Auth's admin plugin writes it as
 * text and PostgreSQL casts the parameter, so the database keeps enforcing TD-022's four-role
 * vocabulary. Better Auth logs one warning about the type at start-up; that warning is the
 * guarantee working, not a defect. It is why `defaultRole` and `adminRoles` below are enum labels
 * and not the plugin's own `user` / `admin` defaults.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { Algorithm } from '@node-rs/argon2';
import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@platform/contracts';
import { type BetterAuthOptions, betterAuth } from 'better-auth';
import { admin } from 'better-auth/plugins/admin';
import type pg from 'pg';
import type { ServerConfig } from '../config.js';
import { userMayAct } from '../queries/identity-queries.js';

/**
 * `Algorithm.Argon2id`, spelled as its value.
 *
 * `@node-rs/argon2` declares `Algorithm` as an ambient `const enum`, which TypeScript refuses to
 * read under `verbatimModuleSyntax` (there is no runtime object to import). The value is part of
 * the Argon2 specification — 0 = Argon2d, 1 = Argon2i, 2 = Argon2id — so pinning it here is a
 * transcription of the standard, not a magic number.
 */
const ARGON2ID = 2 as Algorithm;

/**
 * The session cookie's name.
 *
 * TD-022 asks for `__Host-session`. The `__Host-` prefix is only *valid* on a cookie that is
 * `Secure`, and a browser will not store a `Secure` cookie received over plain HTTP — so on an
 * `http://` base URL (local development, the test harness, an instance behind a proxy that
 * terminates TLS but is addressed by its internal name) the prefixed name would make login
 * silently impossible. The prefix is therefore applied exactly when it can hold.
 */
export const sessionCookieName = (baseUrl: string): string =>
  new URL(baseUrl).protocol === 'https:' ? '__Host-session' : 'session';

export interface CreateAuthOptions {
  /** The platform's own pool, so Better Auth runs as the least-privilege role like everything else. */
  readonly pool: pg.Pool;
  readonly config: ServerConfig;
  /**
   * Told about every session this instance creates (WP-291) — the served instance passes
   * `SetupState.signedIn`, so the sign-in page's bootstrap hint goes away after the first sign-in.
   *
   * **Absent on the bootstrap instance** (`auth/bootstrap.ts`), and that is load-bearing: its
   * `signUpEmail` may create a session for the account it makes, and the operator has not signed
   * in because the server created their account.
   */
  readonly onSessionCreated?: (userId: string) => Promise<void>;
  /**
   * Told about a user an update left unable to act — banned, or `status = 'disabled'` (WP-280,
   * TD-031 §7): the served instance expires the leases of that user's workers' live runs, so the
   * ordinary lease sweep ends them. Their credentials stop authenticating without it, because
   * `findCredentialSubject` reads the user's state on every call.
   *
   * **Not the update's own transaction**: Better Auth's adapter owns that one and runs an `after`
   * hook once it has committed. A failure here is reported and never fails the update; the runs'
   * leases then expire at their own TTL instead (`docs/technical/BACKLOG.md` 711).
   */
  readonly onUserDeactivated?: (userId: string) => Promise<void>;
  /**
   * Sends the *Verify your email* link (TD-039 decision 4, S-31.2) — the served instance passes
   * the email channel's sender (`notification-email.ts`). Present, it becomes Better Auth's
   * `emailVerification.sendVerificationEmail`, with every automatic send off: nothing is sent at
   * sign-up or sign-in, only when the person asks through `POST /api/me/email-verification`, which
   * rate-limits the ask (BACKLOG 1679). Better Auth's own `POST /api/auth/send-verification-email`
   * is refused at the mount (`auth/plugin.ts`): its session-less branch would email any unverified
   * address an anonymous caller names. Absent (the bootstrap instance, a process with no
   * integration stack): Better Auth has no verification email at all.
   */
  readonly sendVerificationEmail?: (input: {
    readonly email: string;
    readonly url: string;
  }) => Promise<void>;
}

/** A user row an update produced, as far as deactivation reads it. */
interface UpdatedUser {
  readonly id: string;
  readonly banned?: boolean | null;
  readonly banExpires?: Date | string | null;
  readonly status?: string | null;
}

export const isDeactivated = (user: UpdatedUser, now: Date = new Date()): boolean =>
  !userMayAct(user, now);

/** Reports a failed `onSessionCreated` through Better Auth's own logger, when the hook has one. */
const reportHookFailure = (context: unknown, error: unknown, hook = 'onSessionCreated'): void => {
  const logger = (context as { context?: { logger?: { error?: unknown } } } | null)?.context
    ?.logger;
  if (typeof logger?.error === 'function') {
    (logger.error as (...args: unknown[]) => void)(`${hook} failed`, String(error));
  }
};

/**
 * Marks a verification send the platform asked for (S-31.2). Better Auth calls
 * `sendVerificationEmail` from more than one endpoint — `send-verification-email` with **and
 * without** a session, and the sign-up and change-email flows — so the hook sends only inside
 * {@link withVerificationAsk}, which `POST /api/me/email-verification` wraps around its in-process
 * call after its own checks and rate limit. Anything else that reaches the hook — a path spelling
 * the mount did not refuse, a flow a later version adds — sends nothing, and the endpoint answers as
 * it would for an address it does not know.
 */
const verificationAsk = new AsyncLocalStorage<true>();

/** Runs `run` as a verification send the platform asked for; the hook sends nothing outside one. */
export const withVerificationAsk = <T>(run: () => Promise<T>): Promise<T> =>
  verificationAsk.run(true, run);

/** The *Verify your email* link's lifetime, in seconds (Better Auth's `emailVerification.expiresIn`). */
export const EMAIL_VERIFICATION_EXPIRES_IN_SECONDS = 60 * 60;

/** A user update as the `before` hook sees it: only the fields the update writes. */
interface UserUpdate {
  readonly email?: unknown;
  readonly emailVerified?: unknown;
}

/**
 * **A change of address clears its verification** (TD-039 decision 4, S-31.2). The only writer of
 * `users.email` in this build is the admin plugin's `update-user`, which leaves `emailVerified` as
 * it was — so a verified address an administrator changed would stay "verified" for an address
 * nobody proved, and the next personal notification would go there. Any update that writes an
 * email writes `emailVerified: false` with it (Better Auth's own change-email flow, which is the one
 * path that sets both at once, is not enabled). An update that writes no email is left alone.
 */
export const clearVerificationOnAddressChange = async (
  update: UserUpdate,
): Promise<{ data: { emailVerified: false } } | undefined> =>
  typeof update.email === 'string' ? { data: { emailVerified: false } } : undefined;

/**
 * The instance's hooks: the address-change rule always, the two callbacks each when present.
 */
const databaseHooksOf = (options: CreateAuthOptions): BetterAuthOptions['databaseHooks'] => ({
  ...(options.onSessionCreated === undefined
    ? {}
    : {
        session: {
          create: {
            // A failure here never fails the sign-in it follows: the hint is not worth a 500
            // on a correct password. `SetupState.signedIn` already absorbs and logs its own
            // errors; anything else that escapes is reported through Better Auth's logger.
            after: async (session: { userId: string }, context: unknown) => {
              try {
                await options.onSessionCreated?.(session.userId);
              } catch (error) {
                reportHookFailure(context, error);
              }
            },
          },
        },
      }),
  user: {
    update: {
      before: async (update: UserUpdate) => clearVerificationOnAddressChange(update),
      ...(options.onUserDeactivated === undefined
        ? {}
        : {
            after: async (user: UpdatedUser, context: unknown) => {
              if (!isDeactivated(user)) {
                return;
              }
              try {
                await options.onUserDeactivated?.(user.id);
              } catch (error) {
                reportHookFailure(context, error, 'onUserDeactivated');
              }
            },
          }),
    },
  },
});

/**
 * The configuration object, separated from the instance it builds.
 *
 * `getMigrations()` from `better-auth/db/migration` takes exactly these options and reports what it
 * would still have to create in a live database. Exposing them lets
 * `test/integration/auth/better-auth-schema.integration.test.ts` hold migration 0011 to *this*
 * configuration rather than to a second copy of it written in the test — which would only ever
 * prove the copy right.
 */
export const authOptions = (options: CreateAuthOptions): BetterAuthOptions => {
  const { config } = options;
  // Normalised for the same reason `auth/plugin.ts` normalises its trusted-origin list, and to the
  // same value: a trailing slash or a default port in `APP_BASE_URL` must not be able to make the
  // two disagree about what this instance's origin is. Better Auth happens to normalise internally
  // today, which means passing the raw string is harmless *and* invisible — so the symmetry is
  // made explicit here rather than depending on a library's internals staying that way.
  const origin = new URL(config.baseUrl).origin;
  const secure = new URL(config.baseUrl).protocol === 'https:';
  const argon2Options = {
    algorithm: ARGON2ID,
    memoryCost: config.argon2.memoryCostKib,
    timeCost: config.argon2.timeCost,
    parallelism: config.argon2.parallelism,
  } as const;

  return {
    appName: 'agentic',
    secret: config.secretKey,
    baseURL: origin,
    basePath: '/api/auth',
    database: options.pool,
    // One instance, one organisation (BD-009), so the only origin that may drive the API is the
    // instance's own. A deployment that serves the SPA from somewhere else adds it here.
    trustedOrigins: [origin],
    telemetry: { enabled: false },

    emailAndPassword: {
      enabled: true,
      disableSignUp: !config.allowSignUp,
      // One bound for every way a password is set (`@platform/contracts`): the bootstrap's 12,
      // so changing a password (Settings → Password) cannot make it shorter than the first one.
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      // Better Auth's default is scrypt; TD-022 says Argon2id at OWASP parameters.
      password: {
        hash: async (password) => argon2Hash(password, argon2Options),
        verify: async ({ hash, password }) => {
          try {
            return await argon2Verify(hash, password, argon2Options);
          } catch {
            // A malformed or foreign hash is a failed verification, not a 500: it is exactly what
            // an attacker would provoke by pointing the instance at a half-migrated table.
            return false;
          }
        },
      },
    },

    advanced: {
      database: { generateId: 'uuid' },
      // The `__Secure-` prefix Better Auth adds on its own would produce `__Secure-__Host-session`;
      // `secure` is set explicitly below instead, which is the attribute that actually matters.
      useSecureCookies: false,
      defaultCookieAttributes: { secure, httpOnly: true, sameSite: 'lax', path: '/' },
      cookies: { session_token: { name: sessionCookieName(origin) } },
    },

    user: {
      modelName: 'users',
      fields: {
        emailVerified: 'email_verified',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
      additionalFields: {
        // Already a column (technical/03); declared so Better Auth does not try to add it and so
        // `status` survives a round trip through the adapter.
        status: { type: 'string', required: false, input: false, defaultValue: 'active' },
      },
    },
    session: {
      expiresIn: config.sessionTtlDays * 24 * 60 * 60,
      // Sliding: a session in daily use is extended, an abandoned one expires (TD-022).
      updateAge: 24 * 60 * 60,
      // The cookie cache would let a revoked session keep working until the cache expired.
      // Revocability is the property TD-022 chose database sessions for, so it stays off.
      cookieCache: { enabled: false },
      modelName: 'sessions',
      fields: {
        expiresAt: 'expires_at',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
        ipAddress: 'ip_address',
        userAgent: 'user_agent',
        userId: 'user_id',
      },
    },
    account: {
      modelName: 'accounts',
      fields: {
        accountId: 'account_id',
        providerId: 'provider_id',
        userId: 'user_id',
        accessToken: 'access_token',
        refreshToken: 'refresh_token',
        idToken: 'id_token',
        accessTokenExpiresAt: 'access_token_expires_at',
        refreshTokenExpiresAt: 'refresh_token_expires_at',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
    },
    verification: {
      modelName: 'verifications',
      fields: { expiresAt: 'expires_at', createdAt: 'created_at', updatedAt: 'updated_at' },
    },

    // Every instance clears a changed address's verification (S-31.2); the bootstrap instance
    // passes neither callback, so it has that hook and no other.
    databaseHooks: databaseHooksOf(options),

    // S-31.2 (TD-039 decision 4): the *Verify your email* link, only when a sender is composed,
    // and never on its own — not at sign-up, not at sign-in, never required to sign in.
    ...(options.sendVerificationEmail === undefined
      ? {}
      : {
          emailVerification: {
            sendVerificationEmail: async ({
              user,
              url,
            }: {
              user: { email: string };
              url: string;
            }) => {
              if (verificationAsk.getStore() !== true) {
                return;
              }
              await options.sendVerificationEmail?.({ email: user.email, url });
            },
            sendOnSignUp: false,
            sendOnSignIn: false,
            autoSignInAfterVerification: false,
            expiresIn: EMAIL_VERIFICATION_EXPIRES_IN_SECONDS,
          },
        }),

    plugins: [
      admin({
        // Enum labels, not the plugin's `user` / `admin` defaults — see the module note.
        defaultRole: 'member',
        adminRoles: ['admin'],
        schema: {
          user: { fields: { banReason: 'ban_reason', banExpires: 'ban_expires' } },
          session: { fields: { impersonatedBy: 'impersonated_by' } },
        },
      }),
    ],
  };
};

export const createAuth = (options: CreateAuthOptions) => betterAuth(authOptions(options));

/** The configured Better Auth instance, with this platform's plugins and field maps. */
export type Auth = ReturnType<typeof createAuth>;

export interface PendingAuthSchema {
  /** Tables Better Auth would still have to create; empty when the migrations satisfy it. */
  readonly tablesToCreate: string[];
  /** Columns it would still have to add, per table. */
  readonly columnsToAdd: { readonly table: string; readonly fields: string[] }[];
}

/**
 * What Better Auth would still have to change about a live database to satisfy this configuration.
 *
 * The auth tables are hand-written SQL (TD-011/TD-019) whose shape is dictated by a library and two
 * plugins, so "these are the columns Better Auth wants" is a claim that has to be *asked*, not
 * asserted in a comment: the day an upgrade adds a column, a comment stays true-looking and the
 * login breaks. `test/integration/auth/better-auth-schema.integration.test.ts` calls this against a
 * freshly migrated database and requires both lists to be empty.
 *
 * It lives here rather than in the test so the check runs against the **real** options object
 * above; a copy of the configuration written in a test would only ever prove the copy right.
 */
export const pendingAuthSchema = async (options: CreateAuthOptions): Promise<PendingAuthSchema> => {
  const { getMigrations } = await import('better-auth/db/migration');
  const { toBeCreated, toBeAdded } = await getMigrations(authOptions(options));
  return {
    tablesToCreate: toBeCreated.map((table) => table.table),
    columnsToAdd: toBeAdded.map((table) => ({
      table: table.table,
      fields: Object.keys(table.fields),
    })),
  };
};
