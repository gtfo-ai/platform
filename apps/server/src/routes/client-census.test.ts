/**
 * **Every `/api/...` path the web app names is served by this server, or is an admitted gap.**
 *
 * PROGRESS backlog 29: `apps/web/src/api/endpoints.ts` called twenty distinct `/api/*` paths and
 * `apps/server` registered four, and **every tier was green** — because the only tier that
 * exercises the client's endpoint list (`pnpm test:web-e2e`) answers it with a fake API backend, so
 * sixteen missing routes were invisible everywhere. Nothing compared the two lists. This file is
 * that comparison, and it is the part of WP-15h that closes the recurrence rather than the
 * instance.
 *
 * ## How each half is obtained, and why neither is a list in this file
 *
 * - **The client's half is read off disk**, from every `.ts`/`.tsx` file under `apps/web/src` that
 *   git knows about — tracked **and** untracked-but-not-ignored. The second half of that is
 *   standing rule **85**, paid for by a rejected push the same morning this was written: a guard
 *   that reads `git ls-files` is green on a file the author has not committed yet, so the census
 *   would pass locally and fail on CI. It is **not** scoped to `endpoints.ts`, which makes that
 *   file's own docblock claim ("every endpoint of technical/08 this app talks to") enforced rather
 *   than decorative (standing rule 44): a `fetch('/api/…')` written anywhere else in the app is
 *   caught by the same sweep.
 * - **The server's half is the running router.** Not a list, not `openapi.json` — which would miss
 *   `/api/auth/*`, registered with `schema: {hide: true}` — but a real unauthenticated request
 *   through the real `buildApp`, classified by whether the reply is the not-found handler's own
 *   body. That makes the census also the **per-route auth assertion** the plan row asks for
 *   (standing rule 68: enumerate what you branch on), because the same probe shows which routes
 *   answer 401 to an anonymous caller and which are deliberately public.
 *
 * ## What it cannot see, stated rather than implied
 *
 * A path the app builds from pieces (`'/api/' + resource`), a path in a `*.test.ts`/`*.test.tsx`
 * file (deliberately out of scope — `api/http.test.ts` names `/api/thing`, which is not an
 * endpoint), and a path in a comment (every comment is stripped, trailing ones included, which
 * the first case below asserts over `clientPaths` itself — it used to be asserted against
 * `endpoints.ts`'s docblock naming `GET /api/org/stats`, and WP-41 made the app a real caller of
 * that path). It also says nothing about the *shape* either side expects; that is
 * `packages/contracts`, which both import.
 */
import { WORKER_API_PREFIX, WORKER_PATHS, WORKER_PROTOCOL_VERSION } from '@platform/contracts';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import type { Auth } from '../auth/better-auth.js';
import { loadServerConfig } from '../config.js';
import { createLogger } from '../logging.js';
import { createMetrics } from '../metrics.js';
import type { Database } from '../queries/identity-queries.js';
import { SseHub } from '../sse/hub.js';
import { readSource, webSourceFiles, withoutComments } from './web-sources.js';

/**
 * The worker's local page (WP-292, `apps/web/worker.html`) is a second entry of `apps/web` whose
 * `/api/local/*` calls go to the **remote worker** that serves it, never to this core — so its
 * sources are not the core's client. Asserted, not assumed: the page names only `/api/local/` paths
 * and this core serves none of them (the last case below).
 */
const WORKER_PAGE_SOURCES = 'apps/web/src/worker/';
const coreClientFiles = (): string[] =>
  webSourceFiles().filter((path) => !path.startsWith(WORKER_PAGE_SOURCES));

/**
 * The endpoints the client calls and this server does not serve yet, each with the row that owns
 * it — the shape `apps/launcher/src/docker-access.test.ts` uses.
 *
 * It is an **admitted gap list, not a filter**: the assertion below is an equality in both
 * directions, so a path that leaves this list without a route fails, and a path that gains a route
 * while still listed here fails too. A list that only suppressed failures would go stale silently,
 * which is standing rule 7's corollary.
 */
const ADMITTED_GAPS: Readonly<Record<string, string>> = {
  // **Empty, and it is meant to stay that way.** Twelve commands were listed here until WP-15i;
  // eleven landed with that row and the twelfth — `POST /api/runs/:id/steer` — landed with WP-27,
  // which is why this object is now empty rather than one line shorter. Every path the client names
  // is served, and both directions of the comparison below are asserted, so a new client call with
  // no route fails here whether or not anybody remembers to add an entry.
  //
  // **The wizard's seven were never on this list**, which is worth saying because a list of
  // commands reads as if it were about all of them. WP-21 added the client's calls and the
  // server's routes in one change, so the two halves were never out of step and there was nothing
  // to admit; they too are asserted positively below.
  //
  // What this census **cannot** see is a route no screen calls, and that list is now **empty**:
  // the last path on it, `GET /api/projects/:id/kb/health` (WP-15h part 2), left it when WP-95
  // gave it the knowledge screen's health panel. WP-31's `/api/org/identities` pair left it when
  // WP-43 gave it a screen, and WP-27's `take-over`/`hand-back` and WP-40's breakdown pair left it
  // when WP-44 did, so the comparison above now sees all of them. A route added without a caller
  // is invisible here again, and nothing but a hand-written case would say so. WP-112's task export
  // was that case until WP-122 gave it the task page's *Download JSON*; since WP-181 such a route is
  // listed in `SERVED_BEFORE_ITS_CALLER` below, with the row that gives it one — and that list is
  // empty again since WP-182 gave `GET …/ticket-statuses` its pick lists.
};

/**
 * Routes this server serves that **no screen calls yet**, each with the row that adds its caller —
 * the reverse of {@link ADMITTED_GAPS}, which the comparison above cannot see by itself (a route no
 * client names is simply absent from the client's half).
 *
 * Asserted in both directions like every list here: each entry must be served **and guarded**
 * (401 to an anonymous caller) and must **not** be named by the client yet, so the day its caller
 * lands the entry fails until it is removed — and a route added with no caller and no entry is still
 * the one class this census cannot see, stated rather than implied.
 */
const SERVED_BEFORE_ITS_CALLER: Readonly<Record<string, string>> = {
  // WP-181's `/api/projects/{}/ticket-statuses` (entered here with WP-182 as its caller) left when
  // WP-182's lifecycle pick lists called it; the comparison above now holds it.
  //
  // S-26.1's owner command left when S-26.8b's *Take it* and *Unassign* called it
  // (`setTaskOwner`); the comparison above now holds it. Its follow-up's
  // `/api/projects/{}/owner-candidates` left when S-26.8b's *Assign…* picker called it
  // (`ownerCandidates`).
  //
  // S-26.6's six account-link routes left when S-26.8a gave each its caller (*Settings → Your
  // accounts* and *Linked accounts*' Unlink); the comparison above now holds them.
};

/**
 * The routes that answer an anonymous caller with something other than 401, and why.
 *
 * Both directions are asserted: a path here that turns out to be guarded fails (the list is stale),
 * and a served path *not* here that does not answer 401 fails (a route lost its guard). That second
 * direction is the one this file exists to keep — an endpoint added without `requirePermission`
 * would otherwise be caught by nothing.
 */
const PUBLIC_PREFIXES: readonly {
  readonly prefix: string;
  readonly why: string;
  /** Matched as the whole path rather than as a prefix, so nothing added beside it is exempt. */
  readonly exact?: boolean;
}[] = [
  {
    prefix: '/api/auth/',
    why: 'Better Auth owns sign-in, sign-out and the session read; a login endpoint that needed a session could never be used',
  },
  { prefix: '/api/version', why: 'build metadata, and the SPA reads it before anybody signs in' },
  {
    prefix: '/api/setup-state',
    why: 'WP-291: the sign-in page reads it before a session exists; it discloses one bit, whether anybody has ever signed in (technical/08)',
  },
  {
    prefix: '/api/invites/inspect',
    exact: true,
    why: 'TD-022’s 2026-11-26 amendment: the invite page reads a link before its holder has an account; the 256-bit token in the body is the credential, and inspecting never consumes it',
  },
  {
    prefix: '/api/invites/accept',
    exact: true,
    why: 'TD-022’s 2026-11-26 amendment: the invite page makes its holder’s account, which has no session yet; the token in the body is the credential, claimed once',
  },
];

/** A quoted literal beginning `/api/`, in any of the three quote styles. */
const API_PATH = /(['"`])(\/api\/[^'"`]*)\1/g;

/**
 * `/api/runs/${seg(runId)}/messages` → `/api/runs/{}/messages`.
 *
 * The interpolations become one opaque token so that the client's `${id}` and the server's
 * `:run_id` are the same path. A trailing slash is dropped for the same reason.
 */
export const normalisePath = (path: string): string =>
  path
    .replaceAll(/\$\{[^}]*\}/g, '{}')
    .replace(/\/$/, '')
    .replace(/\?.*$/, '');

export const clientPaths = (files: readonly { path: string; source: string }[]): string[] => {
  const found = new Set<string>();
  for (const file of files) {
    for (const [, , path] of withoutComments(file.source).matchAll(API_PATH)) {
      if (path !== undefined) {
        found.add(normalisePath(path));
      }
    }
  }
  return [...found].sort();
};

/** A syntactically valid id for every `{}`, so a route's own `z.uuid()` params validate. */
const PROBE_ID = '00000000-0000-4000-8000-000000000000';
const probeUrl = (path: string): string => path.replaceAll('{}', PROBE_ID);

const anonymousAuth = {
  api: { getSession: async () => null },
  handler: async () => new Response('{}', { status: 200 }),
} as unknown as Auth;

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({
    config: loadServerConfig({
      DATABASE_URL: 'postgres://app:app@db:5432/app',
      APP_SECRET_KEY: 'x'.repeat(40),
      APP_BASE_URL: 'http://localhost:8080',
    }),
    logger: createLogger({ level: 'silent', format: 'json', role: 'all' }),
    metrics: createMetrics({ defaultMetrics: false }),
    // No database is needed: every guarded route refuses an anonymous caller in a preHandler,
    // which is exactly the probe below. A route that reached the database here would be a route
    // with no guard — and that is the failure the auth half of this census reports.
    database: {} as Database,
    auth: anonymousAuth,
    hub: new SseHub({
      bufferSize: 4,
      maxQueuedFrames: 8,
      maxTopicsPerConnection: 4,
      maxBufferedTopics: 8,
      retryMs: 1_000,
      pingIntervalMs: 0,
      maxConnections: 2,
      shutdownDrainMs: 100,
    }),
    webhooks: null,
    // The commands a process with no pipeline composes: the routes are still registered and still
    // refuse an anonymous caller, which is what this census probes (the 503 is behind the guard).
    knowledge: null,
    onboarding: null,
    // WP-34: no pipeline here, so the batch command refuses by name and the gate cannot answer.
    shadow: null,
    shadowGate: null,
    organisationCredentials: null,
    projectSettings: {
      forProject: async () => {
        throw new Error('this test reads no project settings');
      },
    },
    historyBootstrap: null,
    historyBootstrapGate: null,
    rediscoveryGate: null,
    commands: null,
    // WP-31: no pipeline here, so the ask command refuses by name; the reads answer nothing.
    asks: {
      commands: null,
      queries: { listAsks: async () => [], taskAudit: async () => [] },
    },
    // WP-40: no pipeline store here, so the decision refuses by name and the queue reads empty.
    breakdown: null,
    setupState: { firstSignInPending: async () => true },
    version: { version: '0.0.0-test', commit: null, builtAt: null },
    readiness: async () => ({ status: 'ok', checks: {} }),
    isShuttingDown: () => false,
  });
});

afterAll(async () => {
  await app?.close();
});

/** The shape of every error body this server sends (`apiErrorSchema`). */
interface ApiErrorBody {
  readonly error?: { readonly code?: string };
}

interface Probe {
  readonly path: string;
  readonly served: boolean;
  readonly status: number;
  readonly code: string | null;
}

/**
 * Asks the router, through a real request.
 *
 * "Not served" is the not-found handler's **own** body (`app.ts`'s `setNotFoundHandler`), not a bare
 * 404: a route that exists and answers 404 — `GET /api/runs/<unknown>` does — must not be read as a
 * route that does not exist. A command route is registered for one method only, so a path that
 * answers not-found to GET is asked again with POST, **PUT** and **PATCH** before it is called
 * missing.
 *
 * `PUT` was added at WP-21 and it was not cosmetic: `PUT /api/projects/:id/bindings` and
 * `PUT /api/projects/:id/config` both have a GET sibling on the same path, so they passed on the
 * *sibling's* answer and this census could not have told a missing PUT from a present one.
 * `PATCH` was added at WP-100 for the first command path with **no** sibling on any other method,
 * `PATCH /api/integrations/:id`: without it the path read as missing however it was registered.
 * `DELETE` was added at WP-114 with the first `DELETE` route, the retire on that same path — which
 * the probe met on its `PATCH` sibling, so the method is asked positively in its own case below.
 */
const probe = async (path: string): Promise<Probe> => {
  const url = probeUrl(path);
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    const response = await app.inject({ method, url });
    const body = response.json() as { error?: { code?: string } };
    const code = body.error?.code ?? null;
    const missing = response.statusCode === 404 && code === 'not_found';
    if (!missing) {
      return { path, served: true, status: response.statusCode, code };
    }
  }
  return { path, served: false, status: 404, code: 'not_found' };
};

/**
 * **The worker as the census's second client** (WP-281, the plan row's criterion 7).
 *
 * The worker's half is `WORKER_PATHS` in `@platform/contracts` — the one module the core's routes and
 * the worker's client both read (the worker process itself is WP-283's). Each verb is asked through
 * the real `buildApp`, with an accepted `X-Worker-Protocol` and **no** credential: a served verb
 * answers `401 unauthenticated`, the device flow's two answer without one (public by design,
 * rate-limited, TD-031 §10c), and every verb answers `426` to a request with no protocol header.
 * The verbs a later row serves are admitted **with the row**, and both directions are asserted, so
 * a verb that gains a route while still listed fails as surely as one that loses its route.
 *
 * **First in the file, deliberately**: `@fastify/under-pressure` answers `503` once the event loop's
 * utilisation passes its bound, and the web-source sweeps below are synchronous reads of every
 * client file — measured: run after them, these probes met `Service Unavailable` on a busy host.
 */
const WORKER_VERBS_SERVED_LATER: Readonly<Partial<Record<keyof typeof WORKER_PATHS, string>>> = {
  // WP-282 served `transcript`, `tools/:name`, `approvals`, `session` and `ssh-sign`; WP-284
  // `release` and `compose.yml`; WP-285 `pause`; WP-287 `update-report`.
};
const PUBLIC_WORKER_VERBS: readonly (keyof typeof WORKER_PATHS)[] = [
  'device',
  'deviceToken',
  // TD-031's 2026-11-05 amendment (backlog 760): a person's first-install download, no credential.
  'composeFile',
  // TD-031's first-run amendment §6 (WP-294): a worker's wizard checks an address with it before it
  // has a credential; the protocol check stays.
  'release',
  // TD-031's 2026-11-05 install-scripts amendment (S-22.20): the one-command install, likewise.
  'installSh',
  'installPs1',
];
/** The public verbs that are downloads, the only ones outside the protocol check. */
const PUBLIC_DOWNLOAD_VERBS: readonly (keyof typeof WORKER_PATHS)[] = [
  'composeFile',
  'installSh',
  'installPs1',
];

describe('the worker as a second client (WP-281)', () => {
  const workerUrl = (verb: string): string =>
    `${WORKER_API_PREFIX}/${verb.replaceAll(':id', PROBE_ID).replaceAll(':name', 'kb_search')}`;
  const askWorker = async (verb: string, headers: Record<string, string>) => {
    for (const method of ['POST', 'GET'] as const) {
      const response = await app.inject({
        method,
        url: workerUrl(verb),
        headers,
        payload: method === 'POST' ? {} : undefined,
      });
      // A download (S-22.20's scripts) answers a body that is not JSON, and no error code.
      const json = String(response.headers['content-type'] ?? '').startsWith('application/json');
      const code = json ? ((response.json() as ApiErrorBody).error?.code ?? null) : null;
      if (!(response.statusCode === 404 && code === 'not_found')) {
        return { served: true, status: response.statusCode, code };
      }
    }
    return { served: false, status: 404, code: 'not_found' };
  };

  it('serves every verb of the protocol but the ones a later row owns, and each authenticated one refuses a caller with no credential', async () => {
    const protocol = { 'x-worker-protocol': String(WORKER_PROTOCOL_VERSION) };
    const served: string[] = [];
    for (const [name, verb] of Object.entries(WORKER_PATHS) as [
      keyof typeof WORKER_PATHS,
      string,
    ][]) {
      const probed = await askWorker(verb, protocol);
      if (!probed.served) continue;
      served.push(name);
      if (PUBLIC_WORKER_VERBS.includes(name)) {
        expect(`${name} ${probed.status}`).not.toBe(`${name} 401`);
      } else {
        expect(`${name} ${probed.status} ${probed.code}`).toBe(`${name} 401 unauthenticated`);
      }
    }
    // Both directions: exactly the verbs no later row owns are served.
    expect(served.sort()).toEqual(
      (Object.keys(WORKER_PATHS) as (keyof typeof WORKER_PATHS)[])
        .filter((name) => WORKER_VERBS_SERVED_LATER[name] === undefined)
        .sort(),
    );
    expect(served).toContain('finish');
    expect(served).toContain('sshSign');
  }, 15_000);

  it('answers 426 to every served verb that carries no protocol header — the device flow’s too (backlog 712)', async () => {
    for (const [name, verb] of Object.entries(WORKER_PATHS) as [
      keyof typeof WORKER_PATHS,
      string,
    ][]) {
      if (WORKER_VERBS_SERVED_LATER[name] !== undefined || PUBLIC_DOWNLOAD_VERBS.includes(name)) {
        continue;
      }
      const probed = await askWorker(verb, {});
      expect(`${name} ${probed.status} ${probed.code}`).toBe(`${name} 426 upgrade_required`);
    }
    // The exceptions (TD-031's 2026-11-05 amendments): a `GET` of a public download with no header
    // is not 426 — and each is a download, so a `POST` to it still is.
    for (const name of PUBLIC_DOWNLOAD_VERBS) {
      const download = await app.inject({ method: 'GET', url: workerUrl(WORKER_PATHS[name]) });
      expect(`${name} ${download.statusCode}`).not.toBe(`${name} 426`);
      const posted = await app.inject({ method: 'POST', url: workerUrl(WORKER_PATHS[name]) });
      expect(`${name} ${posted.statusCode}`).toBe(`${name} 426`);
    }
  }, 15_000);
});

describe('the client’s endpoint list against the server’s router', () => {
  // WP-249: slowest of 10 green CI runs 319 ms (median under 300 ms); 2× it, 15 s floor.
  it('finds the client’s paths on disk, including a file that is not committed yet', () => {
    // The scope, asserted before anything is concluded from it (standing rule 4): a census whose
    // sweep found nothing would report a perfectly clean result.
    const files = coreClientFiles();
    expect(files).toContain('apps/web/src/api/endpoints.ts');
    expect(files.length).toBeGreaterThan(20);
    // Test files are out of scope by suffix, not by name: `api/http.test.ts` calls `/api/thing`.
    expect(files.some((file) => file.endsWith('.test.ts'))).toBe(false);

    const paths = clientPaths(files.map((path) => ({ path, source: readSource(path) })));
    expect(paths).toContain('/api/runs/{}/messages');
    expect(paths).toContain('/api/auth/get-session');
    // …and a path that appears only in a comment is not a path the app calls. This used to be
    // asserted against `/api/org/stats`, which `endpoints.ts` named in a docblock while nothing
    // called it — **WP-41 made the app a caller**, so the assertion moved from an observation about
    // the repository to a case over the function itself, which is stronger and cannot go stale the
    // same way (standing rule 83: closing a gap falsifies the sentence that described it).
    expect(
      clientPaths([
        { path: 'fake.ts', source: '/** names `/api/never-called` */\nconst a = 1;\n' },
        { path: 'fake2.ts', source: '// also /api/never-called-either\nconst b = 2;\n' },
      ]),
    ).toEqual([]);
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves every path the client names, or admits the gap with the row that owns it', async () => {
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    const probes = await Promise.all(paths.map(probe));
    const missing = probes.filter((entry) => !entry.served).map((entry) => entry.path);

    // Direction 1 — a path the client calls that nothing serves and nobody owns. This is the
    // failure backlog 29 describes, and the message names the path so the next reader does not
    // have to diff two lists by eye.
    expect(missing.filter((path) => ADMITTED_GAPS[path] === undefined)).toEqual([]);

    // Direction 2 — an admitted gap that is no longer a gap, or was never a path the client names.
    // Without this the list would be a filter that silently outlives what it excuses.
    const served = new Set(probes.filter((entry) => entry.served).map((entry) => entry.path));
    const known = new Set(paths);
    expect(
      Object.keys(ADMITTED_GAPS).filter((path) => served.has(path) || !known.has(path)),
    ).toEqual([]);
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves each route listed before its caller, guarded, and no client names it yet (WP-181)', async () => {
    const paths = new Set(
      clientPaths(
        coreClientFiles().map((path) => ({
          path,
          source: readSource(path),
        })),
      ),
    );
    // WP-182: the entry this list was written for has its caller, so the client names the path —
    // asserted positively, so an empty list is not satisfied by a sweep that found nothing.
    expect(paths.has('/api/projects/{}/ticket-statuses')).toBe(true);
    for (const [path, caller] of Object.entries(SERVED_BEFORE_ITS_CALLER)) {
      const probed = await probe(path);
      expect(probed.served, path).toBe(true);
      expect(probed.status, path).toBe(401);
      expect(probed.code, path).toBe('unauthenticated');
      // Direction 2: once `caller` gives it one, the client names the path and this entry must go.
      expect(paths.has(path), `${path} is called now (${caller}); remove its entry`).toBe(false);
    }
  }, 15_000);

  it('serves this iteration’s five endpoints', async () => {
    // Named positively as well, because "not in the gap list" is satisfied by a path the sweep
    // failed to find at all (standing rule 10: assert which branch ran).
    for (const path of [
      '/api/tasks/{}',
      '/api/runs/{}',
      '/api/runs/{}/messages',
      '/api/runs/{}/prompt',
      '/api/runs/{}/context-pack',
    ]) {
      expect((await probe(path)).served, path).toBe(true);
    }
  });

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the artifact body WP-52 added, and the client calls it', async () => {
    // PROGRESS backlog 85: the task projection published `url: null` as a literal and no route
    // served a body, so every artifact on every task screen was a row a reader could see and not
    // open. Named positively **and** matched against the client's own sweep (standing rule 10), and
    // asked for its 401 like every other guarded read — `artifact.read` had been in
    // `PERMISSION_REQUIREMENTS` since WP-04 with no user until this route.
    const probed = await probe('/api/artifacts/{}');
    expect(probed.served).toBe(true);
    expect(probed.status).toBe(401);
    expect(probed.code).toBe('unauthenticated');
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    expect(paths).toContain('/api/artifacts/{}');
  }, 15_000);

  it('serves the four knowledge endpoints WP-18b took off the gap list', async () => {
    for (const path of [
      '/api/projects/{}/kb/tree',
      '/api/projects/{}/kb/doc',
      '/api/projects/{}/kb/proposals',
      '/api/projects/{}/kb/proposals/{}/{}',
    ]) {
      expect((await probe(path)).served, path).toBe(true);
    }
  });

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the model list WP-159 added, guarded, and the client calls it', async () => {
    // Both directions, named (standing rule 10): the router serves it and refuses an anonymous
    // caller, and the client's own sweep finds the path *Retry run* reads its options from.
    const probed = await probe('/api/org/models');
    expect(probed.served).toBe(true);
    expect(probed.status).toBe(401);
    expect(probed.code).toBe('unauthenticated');
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    expect(paths).toContain('/api/org/models');
  }, 15_000);

  it('serves the seven reads WP-15h part 2 took off the gap list', async () => {
    // The other direction of the equality above, named (standing rule 10): "not in the gap list"
    // is also satisfied by a path the client sweep failed to find at all.
    for (const path of [
      '/api/org/agents',
      '/api/org/inbox',
      '/api/integrations',
      '/api/integrations/{}/setup-guide',
      '/api/projects',
      '/api/projects/{}/readiness',
      '/api/projects/{}/tasks',
    ]) {
      expect((await probe(path)).served, path).toBe(true);
    }
  });

  it('serves the seven onboarding commands WP-21 added', async () => {
    // The wizard's whole surface, named (standing rule 10). Six of the seven **write** — only
    // `…/readiness` is a read, and `…/bindings` is both — so this case is also the other half of
    // the auth assertion below: a command registered without `requirePermission` would answer
    // something other than 401 there.
    for (const path of [
      '/api/projects',
      '/api/integrations',
      '/api/integrations/{}/test',
      '/api/projects/{}/bindings',
      '/api/projects/{}/config',
      '/api/projects/{}/discovery',
      '/api/projects/{}/readiness',
    ]) {
      expect((await probe(path)).served, path).toBe(true);
    }
  });

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the provider catalogue and the configuration repair WP-100 added, guarded', async () => {
    // Named positively (standing rule 10), and each asked by its own method with no body: the
    // PATCH takes a body, so a guard that slipped back to `preHandler` would answer 400 here.
    for (const path of ['/api/integrations/providers', '/api/integrations/{}']) {
      expect((await probe(path)).served, path).toBe(true);
    }
    const paths = clientPaths(
      coreClientFiles().map((path) => ({ path, source: readSource(path) })),
    );
    expect(paths).toEqual(
      expect.arrayContaining(['/api/integrations/providers', '/api/integrations/{}']),
    );
    for (const [method, path] of [
      ['GET', '/api/integrations/providers'],
      ['PATCH', '/api/integrations/{}'],
    ] as const) {
      const response = await app.inject({ method, url: probeUrl(path) });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${path} -> ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${path} -> 401 unauthenticated`,
      );
    }
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the re-seal and the retire WP-114 added, and refuses an anonymous caller on each', async () => {
    // Named positively (standing rule 10), each by its own method with no body: the re-seal takes a
    // body, so a guard that slipped back to `preHandler` would answer 400 here, not 401.
    expect((await probe('/api/integrations/{}/secrets')).served).toBe(true);
    const paths = clientPaths(
      coreClientFiles().map((path) => ({ path, source: readSource(path) })),
    );
    expect(paths).toEqual(
      expect.arrayContaining(['/api/integrations/{}/secrets', '/api/integrations/{}']),
    );
    for (const [method, path] of [
      ['POST', '/api/integrations/{}/secrets'],
      ['DELETE', '/api/integrations/{}'],
    ] as const) {
      const response = await app.inject({ method, url: probeUrl(path) });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${path} -> ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${path} -> 401 unauthenticated`,
      );
    }
  }, 15_000);

  it('serves the statistics pair WP-41 added', async () => {
    // Named positively (standing rule 10): "not in the gap list" is also satisfied by a path the
    // client sweep failed to find at all. Two paths rather than one `?format=` parameter, because
    // one of them answers `text/csv` and a route cannot publish two response schemas honestly
    // (`routes/stats.ts` says so).
    for (const path of ['/api/org/stats', '/api/org/stats.csv']) {
      expect((await probe(path)).served, path).toBe(true);
    }
  });

  it('serves the two history-bootstrap endpoints WP-35 added', async () => {
    // Named positively (standing rule 10): "not in the gap list" is also satisfied by a path the
    // client sweep failed to find at all. One path carrying both methods — the read publishes the
    // gate and the estimate the write refuses on, which is what keeps the wizard from offering a
    // button that answers 409.
    expect((await probe('/api/projects/{}/history-bootstraps')).served).toBe(true);
  });

  it('serves the re-evaluate pair WP-94 added, and refuses an anonymous caller on each method', async () => {
    // Named positively (standing rule 10). One path carrying both methods, like the history
    // bootstrap's: the read publishes the gate and the ceiling the write refuses and spends on.
    expect((await probe('/api/projects/{}/rediscovery')).served).toBe(true);
    for (const method of ['GET', 'POST'] as const) {
      const response = await app.inject({ method, url: probeUrl('/api/projects/{}/rediscovery') });
      const body = response.json() as ApiErrorBody;
      expect(`${method} -> ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} -> 401 unauthenticated`,
      );
    }
  });

  it('serves the three shadow-mode endpoints WP-34 added', async () => {
    // Named positively (standing rule 10): "not in the gap list" is also satisfied by a path the
    // client sweep failed to find at all. `/api/shadow-batches/{}` is **not** under a project, and
    // that is deliberate — the batch id is what a reader has after starting one.
    for (const path of ['/api/projects/{}/shadow-batches', '/api/shadow-batches/{}']) {
      expect((await probe(path)).served, path).toBe(true);
    }
  });

  it('refuses an anonymous caller on the shadow batch command, by its own method', async () => {
    // POST with **no body at all**, for the reason the wizard's case gives: Fastify validates the
    // body before `preHandler`, so a guard that slipped back to `preHandler` answers 400 here.
    const response = await app.inject({
      method: 'POST',
      url: probeUrl('/api/projects/{}/shadow-batches'),
    });
    const body = response.json() as ApiErrorBody;
    expect(`${response.statusCode} ${body.error?.code ?? ''}`).toBe('401 unauthenticated');
  });

  it('serves the six settings endpoints WP-30 added', async () => {
    // Named positively for standing rule 10's reason, and by their own methods below. Two of them
    // are the first production writers of `budgets`: before WP-30 every budget in existence was a
    // row a test had seeded, so BD-010's org and project caps were inert on a real instance.
    for (const path of [
      '/api/projects/{}/autonomy',
      '/api/projects/{}/budgets',
      '/api/org/budgets',
      '/api/projects/{}/audit',
    ]) {
      expect((await probe(path)).served, path).toBe(true);
    }
  });

  it('serves the spend breakdown S-25.7 added, and refuses an anonymous caller before its query', async () => {
    // Named positively (standing rule 10). The Budgets tab's per-stage and top-task breakdown: a
    // bad `window` from an anonymous caller is still a 401, because the guard runs at
    // `preValidation` — before the querystring is validated — and a 400 would describe the route.
    expect((await probe('/api/projects/{}/spend')).served).toBe(true);
    const response = await app.inject({
      method: 'GET',
      url: `${probeUrl('/api/projects/{}/spend')}?window=fortnight`,
    });
    const body = response.json() as ApiErrorBody;
    expect(`${response.statusCode} ${body.error?.code ?? ''}`).toBe('401 unauthenticated');
  });

  it('refuses an anonymous caller on every settings write, by its own method', async () => {
    // The same hole the wizard's commands have — Fastify validates the body before `preHandler` —
    // asked with **no body at all**, so a guard that slipped back answers 400 and fails here.
    for (const [method, path] of [
      ['PUT', '/api/projects/{}/autonomy'],
      ['PUT', '/api/projects/{}/budgets'],
      ['PUT', '/api/org/budgets'],
    ] as const) {
      const response = await app.inject({ method, url: probeUrl(path) });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${path} -> ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${path} -> 401 unauthenticated`,
      );
    }
  });

  it('refuses an anonymous caller on every wizard command, by its own method', async () => {
    /**
     * Two holes this closes, both found by the WP-21 review and by this case itself.
     *
     * **The method.** `probe()` tried GET then POST, so a path with a GET sibling —
     * `…/bindings` and `…/config` both have one — was reported "served" whatever happened to its
     * PUT, and the anonymous-401 sweep below judged it on the sibling's answer.
     *
     * **The hook.** Asked by its own method, `PUT …/bindings` answered **400** rather than 401:
     * Fastify validates the body before `preHandler`, so an unauthenticated caller was told the
     * route's shape before being refused. The guards moved to `preValidation`, which is exactly
     * what `routes/kb.ts` did for a query parameter. A route that slips back fails here.
     */
    for (const [method, path] of [
      ['POST', '/api/projects'],
      ['POST', '/api/integrations'],
      ['POST', '/api/integrations/{}/test'],
      ['PUT', '/api/projects/{}/bindings'],
      ['PUT', '/api/projects/{}/config'],
      ['POST', '/api/projects/{}/discovery'],
    ] as const) {
      const response = await app.inject({ method, url: probeUrl(path) });
      const body = response.json() as { error?: { code?: string } };
      expect(`${method} ${path} -> ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${path} -> 401 unauthenticated`,
      );
    }
  });

  it('serves the eleven task and run commands WP-15i took off the gap list', async () => {
    // Named positively, and this is the case that makes the gap list's shrinking mean something:
    // the equality above is also satisfied by a path the client sweep failed to find (standing
    // rule 10). Eleven, not twelve — `…/steer` is WP-27's and has its own case below.
    for (const path of [
      '/api/tasks/{}/pause',
      '/api/tasks/{}/resume',
      '/api/tasks/{}/cancel',
      '/api/tasks/{}/retry-stage',
      '/api/tasks/{}/return-to-stage',
      '/api/tasks/{}/rework',
      '/api/tasks/{}/feedback',
      '/api/tasks/{}/questions/{}/answer',
      '/api/tasks/{}/approvals/{}/decide',
      '/api/runs/{}/retry',
      '/api/runs/{}/cancel',
    ]) {
      expect((await probe(path)).served, path).toBe(true);
    }
  });

  it('refuses an anonymous caller on every command, by POST and before validating the body', async () => {
    /**
     * The hole this closes is the one WP-21's review found for the wizard, one family later: these
     * routes all take a **body**, and Fastify validates it before `preHandler` — so a guard in the
     * wrong position answers an anonymous caller `400` describing the route's shape instead of
     * `401`. Every command below is therefore asked by its own method with **no body at all**: a
     * route whose guard slipped back to `preHandler` fails here with a 400.
     */
    for (const path of [
      '/api/tasks/{}/pause',
      '/api/tasks/{}/resume',
      '/api/tasks/{}/cancel',
      '/api/tasks/{}/retry-stage',
      '/api/tasks/{}/return-to-stage',
      '/api/tasks/{}/rework',
      '/api/tasks/{}/feedback',
      '/api/tasks/{}/questions/{}/answer',
      '/api/tasks/{}/approvals/{}/decide',
      '/api/runs/{}/retry',
      '/api/runs/{}/cancel',
    ]) {
      const response = await app.inject({ method: 'POST', url: probeUrl(path) });
      const body = response.json() as { error?: { code?: string } };
      expect(`POST ${path} -> ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `POST ${path} -> 401 unauthenticated`,
      );
    }
  });

  /**
   * WP-131 review round 1: *Raise this task's cap* — the client's half is the task page's control
   * (`endpoints.raiseTaskBudget`), and the equality in both directions above is what holds that the
   * client calls it and the server registers it. Named positively here, with the guard's position.
   */
  it('serves the task cap raise, and refuses an anonymous caller before validating the body (WP-131)', async () => {
    expect((await probe('/api/tasks/{}/budget')).served).toBe(true);
    const response = await app.inject({ method: 'POST', url: probeUrl('/api/tasks/{}/budget') });
    const body = response.json() as { error?: { code?: string } };
    expect(`${response.statusCode} ${body.error?.code ?? ''}`).toBe('401 unauthenticated');
  });

  it('serves the steer command WP-27 took off the gap list — the last entry on it', async () => {
    // The twelfth command, and the one that needed a different work package rather than a later
    // iteration: it pushes a user turn into a **live session**, which is why WP-15i left it here.
    // Asserted positively for standing rule 10's reason, and by POST because a GET would answer
    // not-found and the probe would then be judging the wrong method.
    const probed = await probe('/api/runs/{}/steer');
    expect(probed.served).toBe(true);
    const response = await app.inject({ method: 'POST', url: probeUrl('/api/runs/{}/steer') });
    expect(`${response.statusCode} ${(response.json() as ApiErrorBody).error?.code ?? ''}`).toBe(
      '401 unauthenticated',
    );
  });

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the three ask-the-task paths WP-31 added, and the client calls all three', async () => {
    // Criterion 7's other half. `POST /api/tasks/:id/ask` was the route this census was blind to by
    // construction — the SPA did not call it — and `features/ask-thread.tsx` is what changed that,
    // so the comparison above now covers all three. They are named here positively as well, because
    // a route that leaves the client's list would otherwise drop silently out of both halves at
    // once (the shape `serves the seven reads WP-15h part 2 took off the gap list` already uses).
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    for (const path of ['/api/tasks/{}/ask', '/api/tasks/{}/asks', '/api/tasks/{}/audit']) {
      const probed = await probe(path);
      expect(probed.served, path).toBe(true);
      expect(probed.status, path).toBe(401);
      expect(probed.code, path).toBe('unauthenticated');
      expect(paths, path).toContain(path);
    }
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the identity pair the settings page calls, by each of its own methods', async () => {
    // `POST /api/org/identities` is the writer `user_identities` had never had (WP-31, PROGRESS
    // backlog 79) and `GET` is the list beside it. **No screen called either until WP-43**, which
    // is what left every chat decision `unmapped_identity`; the settings page's identity section
    // (`features/identities.tsx`) calls both now, and the last assertion below is the inverted
    // form of the one that used to hold it absent. Asked **by each method**, because `probe()` tries GET first and would
    // otherwise judge the POST on its sibling's answer (the hole WP-21's review found), and with
    // **no body at all**, because the write's guard is a `preValidation` hook: one that slipped
    // back to `preHandler` would answer `400` describing the route's shape instead of `401`.
    const probed = await probe('/api/org/identities');
    expect(probed.served).toBe(true);
    expect(probed.status).toBe(401);
    expect(probed.code).toBe('unauthenticated');
    for (const method of ['GET', 'POST'] as const) {
      const response = await app.inject({ method, url: '/api/org/identities' });
      const body = response.json() as ApiErrorBody;
      expect(`${method} -> ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} -> 401 unauthenticated`,
      );
    }

    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    // The screen calls it — the inverse of the pre-WP-43 assertion, so a screen that lost the call
    // fails here rather than quietly returning the product to `unmapped_identity`.
    expect(paths).toContain('/api/org/identities');
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the take-over, hand-back, breakdown and download paths WP-44 gave a screen', async () => {
    // **Two hand-written cases used to stand here** — take-over/hand-back (WP-27) and the breakdown
    // pair (WP-40) — asserting routes no screen called, which a client-driven census cannot see.
    // WP-44 gave all four a caller (`features/take-over.tsx`, `features/breakdown-panel.tsx`), so the
    // comparison above covers them and **the deletion of those two cases is the assertion the row
    // landed** (PROGRESS backlog 70 and 108). What stays is the positive naming every family here
    // gets (standing rule 10), and the two downloads (backlog 68), which are new paths.
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    for (const path of [
      '/api/tasks/{}/take-over',
      '/api/tasks/{}/hand-back',
      '/api/tasks/{}/breakdown',
      '/api/tasks/{}/breakdown/decide',
      '/api/runs/{}/transcript.jsonl',
      '/api/runs/{}/export.tar',
    ]) {
      expect(paths, path).toContain(path);
      const probed = await probe(path);
      expect(probed.served, path).toBe(true);
      expect(`${probed.status} ${probed.code}`, path).toBe('401 unauthenticated');
    }
    // The three commands by their own method and with no body at all: each guard is a
    // `preValidation` hook, and one that slipped back to `preHandler` would answer 400.
    for (const path of [
      '/api/tasks/{}/take-over',
      '/api/tasks/{}/hand-back',
      '/api/tasks/{}/breakdown/decide',
    ]) {
      const response = await app.inject({ method: 'POST', url: probeUrl(path) });
      const body = response.json() as ApiErrorBody;
      expect(`POST ${path} -> ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `POST ${path} -> 401 unauthenticated`,
      );
    }
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the kb health read WP-95 gave a screen, and the client calls it', async () => {
    // `GET /api/projects/:id/kb/health` reads `kb_health_reports` (WP-18b, migration 0018). Until
    // WP-95 **no screen asked for it**, so it was in neither half of the comparison above and this
    // case asserted it by hand — served, 401, and *absent* from the client's list (PROGRESS backlog
    // 37). The knowledge screen's health panel (`features/project-panels.tsx`) is its caller now, so
    // the comparison covers it, and the last assertion is the inverted form of the one that held it
    // absent: a screen that loses the call fails here rather than returning the report to nobody.
    const probed = await probe('/api/projects/{}/kb/health');
    expect(probed.served).toBe(true);
    expect(probed.status).toBe(401);
    expect(probed.code).toBe('unauthenticated');

    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    expect(paths).toContain('/api/projects/{}/kb/health');
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the run settings read WP-112 added, the client calls it, and it refuses an anonymous caller', async () => {
    // PROGRESS backlog 309: `runs.settings_snapshot` had a writer (WP-91) and no reader. Named in
    // both directions (standing rule 10): the run screen's Settings tab is the caller, so a screen
    // that loses the call fails here, and a route that loses its registration or its guard fails
    // on the probe.
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    expect(paths).toContain('/api/runs/{}/settings');
    const probed = await probe('/api/runs/{}/settings');
    expect(probed.served).toBe(true);
    expect(`${probed.status} ${probed.code}`).toBe('401 unauthenticated');
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the task export WP-112 added, the client calls it, and it refuses an anonymous caller', async () => {
    // PROGRESS backlog 310 served it and 381 gave it a caller: the task page's *Download JSON*
    // (WP-122), so the two-way equality above now covers it and the hand assertion that stood here
    // — *absent* from the client's list — is inverted, as the `kb/health` case was at WP-95.
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    expect(paths).toContain('/api/tasks/{}/export');
    const probed = await probe('/api/tasks/{}/export');
    expect(probed.served).toBe(true);
    expect(`${probed.status} ${probed.code}`).toBe('401 unauthenticated');
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the manual start WP-122 added, the client calls it, and it refuses an anonymous caller by POST before validating the body', async () => {
    // product/04's manual Start (backlog 379). The path has a `GET` sibling — the board's task
    // read — so the probe above meets that one; the `POST` is asked by its own method, with no
    // body at all, so a guard that slipped to `preHandler` answers 400 here instead of 401.
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    expect(paths).toContain('/api/projects/{}/tasks');
    const response = await app.inject({ method: 'POST', url: probeUrl('/api/projects/{}/tasks') });
    const body = response.json() as ApiErrorBody;
    expect(`${response.statusCode} ${body.error?.code ?? ''}`).toBe('401 unauthenticated');
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the dead-letter pair WP-95 added, the client calls both, and each refuses an anonymous caller by its own method', async () => {
    // PROGRESS backlog 126: a dead-lettered event was a gauge and a hand-typed `update`. Named
    // positively (standing rule 10) and matched against the client's own sweep, and each method is
    // asked with **no body at all**: both guards are `preValidation` hooks, and one that slipped back
    // to `preHandler` would answer the route's shape (400) instead of 401.
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    for (const path of ['/api/org/dead-letters', '/api/org/dead-letters/{}/requeue']) {
      expect(paths, path).toContain(path);
      expect((await probe(path)).served, path).toBe(true);
    }
    for (const [method, url] of [
      ['GET', '/api/org/dead-letters?cursor=not-a-cursor'],
      ['POST', '/api/org/dead-letters/not-a-position/requeue'],
    ] as const) {
      const response = await app.inject({ method, url });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${url} -> ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${url} -> 401 unauthenticated`,
      );
    }
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  it('serves the failed-jobs read WP-108 added, the client calls it, and it refuses an anonymous caller', async () => {
    // PROGRESS backlog 325: a job pg-boss gave up on had no list. Named positively (standing rule
    // 10), and asked with an invalid limit so a guard that slipped to `preHandler` answers 400.
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    expect(paths).toContain('/api/org/failed-jobs');
    expect((await probe('/api/org/failed-jobs')).served).toBe(true);
    const response = await app.inject({ method: 'GET', url: '/api/org/failed-jobs?limit=0' });
    const body = response.json() as ApiErrorBody;
    expect(`${response.statusCode} ${body.error?.code ?? ''}`).toBe('401 unauthenticated');
  }, 15_000);

  it('serves the worker surface WP-280 added, the client calls all four, and each refuses an anonymous caller', async () => {
    // Named positively (standing rule 10). The device flow's machine half (`/api/worker/v1/device…`)
    // is not the SPA's to call and is not here: it is public by design, and the worker is this
    // census's second client since WP-281 (`the worker as a second client`, below).
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    for (const path of [
      '/api/workers',
      '/api/workers/device/lookup',
      '/api/workers/device/approve',
      '/api/workers/{}',
      // BD-035 (S-30.1): what the machine's card may offer, the projects it does not see included.
      '/api/workers/{}/claim-scope',
    ]) {
      expect(paths).toContain(path);
    }
    for (const [method, url] of [
      ['GET', '/api/workers'],
      ['POST', '/api/workers/device/lookup'],
      ['POST', '/api/workers/device/approve'],
      ['DELETE', `/api/workers/${PROBE_ID}`],
      // S-26.4: the claim policy's session write. No screen calls it yet (the Workers screen's
      // card is S-26.8a's), so it is asked here rather than read off the client.
      ['PUT', `/api/workers/${PROBE_ID}/claim-policy`],
      ['GET', `/api/workers/${PROBE_ID}/claim-scope`],
    ] as const) {
      const response = await app.inject({ method, url });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${url} ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${url} 401 unauthenticated`,
      );
    }
  }, 15_000);

  it('serves a person’s task limit S-28.6 added, the client calls all four, and each refuses an anonymous caller', async () => {
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    for (const path of [
      '/api/me/task-limit',
      '/api/org/task-limits',
      '/api/org/users/{}/task-limit',
    ]) {
      expect(paths).toContain(path);
    }
    for (const [method, url] of [
      ['GET', '/api/me/task-limit'],
      ['PUT', '/api/me/task-limit'],
      ['GET', '/api/org/task-limits'],
      ['PUT', `/api/org/users/${PROBE_ID}/task-limit`],
    ] as const) {
      const response = await app.inject({ method, url });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${url} ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${url} 401 unauthenticated`,
      );
    }
  }, 15_000);

  it('serves the execution setting WP-278 added, the client calls it, and both methods refuse an anonymous caller', async () => {
    // Named positively (standing rule 10): TD-031 decision 8's read and its administrator's write.
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    expect(paths).toContain('/api/projects/{}/execution');
    for (const method of ['GET', 'PUT'] as const) {
      const url = `/api/projects/${PROBE_ID}/execution`;
      const response = await app.inject({ method, url });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} 401 unauthenticated`,
      );
    }
  }, 15_000);

  // WP-249: under 300 ms in all 10 green CI runs (vitest printed no duration); the 15 s floor.
  // WP-291: walks the web sources like its neighbours, so it carries their 15 s floor (WP-249).
  it('serves the setup state to an anonymous caller, and the sign-in page names it (WP-291)', async () => {
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    // Named positively: "public" is a list entry, and the entry is only honest while the client
    // calls the path and the server answers it without a session.
    expect(paths).toContain('/api/setup-state');
    const response = await app.inject({ method: 'GET', url: '/api/setup-state' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ first_sign_in_pending: true });
  }, 15_000);

  // No sweep of the web sources here: that the client calls the four paths is held by the two-way
  // equality above and by the public list, which names the two public paths exactly. (A sweep here
  // once left every later probe answering 500 on CI — not the census's fault but the app's: its
  // `@fastify/under-pressure` refused every request after an event-loop spike. `app.ts`'s
  // `UNDER_PRESSURE_OPTIONS` fixes that, and `app.test.ts` holds it.)
  it('serves the invite links: the admin three refuse an anonymous caller by their own method, the public pair does not (TD-022 2026-11-26)', async () => {
    // With no body at all: the two admin writes are guarded in `preValidation`, so a guard that
    // slipped to `preHandler` would answer the route's shape (400) instead of 401.
    for (const [method, url] of [
      ['GET', '/api/org/users/invites'],
      ['POST', '/api/org/users/invites'],
      ['POST', `/api/org/users/invites/${PROBE_ID}/revoke`],
    ] as const) {
      const response = await app.inject({ method, url });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${url} ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${url} 401 unauthenticated`,
      );
    }
    // Public: an anonymous caller meets the body's validation, never the session guard.
    for (const url of ['/api/invites/inspect', '/api/invites/accept']) {
      const response = await app.inject({ method: 'POST', url, payload: {} });
      expect(`${url} ${response.statusCode}`).toBe(`${url} 400`);
    }
  }, 15_000);

  // S-31.1 (TD-039 decisions 1–2): the notification channels' six routes, named positively, each
  // refusing an anonymous caller by its own method with no body — guarded in `preValidation`, so a
  // guard that slipped to `preHandler` would answer the body's shape (400) instead.
  it('names the notification channel paths and refuses an anonymous caller on each (S-31.1)', async () => {
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    for (const path of [
      '/api/org/notification-channels',
      '/api/org/notification-channels/{}',
      '/api/org/notification-channels/{}/test',
      '/api/org/notification-channels/setup-guides/{}',
    ]) {
      expect(paths).toContain(path);
    }
    for (const [method, url] of [
      ['GET', '/api/org/notification-channels'],
      ['POST', '/api/org/notification-channels'],
      ['PATCH', `/api/org/notification-channels/${PROBE_ID}`],
      ['DELETE', `/api/org/notification-channels/${PROBE_ID}`],
      ['POST', `/api/org/notification-channels/${PROBE_ID}/test`],
      ['GET', '/api/org/notification-channels/setup-guides/fake-notification'],
    ] as const) {
      const response = await app.inject({ method, url });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${url} ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${url} 401 unauthenticated`,
      );
    }
  }, 15_000);

  // S-31.2 (TD-039 decision 4): *Verify your email*, named positively and refusing an anonymous
  // caller before its body is read.
  it('names the email verification path and refuses an anonymous caller on it (S-31.2)', async () => {
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    expect(paths).toContain('/api/me/email-verification');
    const response = await app.inject({
      method: 'POST',
      url: '/api/me/email-verification',
      payload: {},
    });
    const body = response.json() as ApiErrorBody;
    expect(`${response.statusCode} ${body.error?.code ?? ''}`).toBe('401 unauthenticated');
  }, 15_000);

  it('names a person’s own notification paths and refuses an anonymous caller on each (S-31.5)', async () => {
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    for (const path of [
      '/api/me/notification-preferences',
      '/api/me/notifications/test',
      '/api/me/notification-quiet-hours',
    ]) {
      expect(paths).toContain(path);
    }
    for (const [method, url] of [
      ['GET', '/api/me/notification-preferences'],
      ['PUT', '/api/me/notification-preferences'],
      ['POST', '/api/me/notifications/test'],
      // S-31.6: quiet hours.
      ['GET', '/api/me/notification-quiet-hours'],
      ['PUT', '/api/me/notification-quiet-hours'],
    ] as const) {
      const response = await app.inject({ method, url });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${url} ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${url} 401 unauthenticated`,
      );
    }
  }, 15_000);

  // S-31.3 (TD-039 decision 4): *Connect Telegram* and the caller's link state, named positively,
  // each refusing an anonymous caller — the `POST` guarded in `preValidation`.
  it('names the notification address paths and refuses an anonymous caller on each (S-31.3)', async () => {
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    for (const path of [
      '/api/me/notification-addresses',
      '/api/me/notification-addresses/telegram',
    ]) {
      expect(paths).toContain(path);
    }
    for (const [method, url] of [
      ['GET', '/api/me/notification-addresses'],
      ['POST', '/api/me/notification-addresses/telegram'],
    ] as const) {
      const response = await app.inject({ method, url });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${url} ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${url} 401 unauthenticated`,
      );
    }
  }, 15_000);

  // M32 S-32.2 (TD-041): the maintainers' feedback list and its handled mark, named positively,
  // each refusing an anonymous caller — the `POST` guarded in `preValidation`, so a body-less probe
  // meets 401 rather than its body's 400.
  it('names the feedback list and its handled mark and refuses an anonymous caller on each (S-32.2)', async () => {
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    for (const path of ['/api/org/feedback', '/api/feedback/{}/handled']) {
      expect(paths).toContain(path);
    }
    for (const [method, url] of [
      ['GET', '/api/org/feedback'],
      ['POST', '/api/feedback/00000000-0000-4000-8000-000000000001/handled'],
    ] as const) {
      const response = await app.inject({ method, url });
      const body = response.json() as ApiErrorBody;
      expect(`${method} ${url} ${response.statusCode} ${body.error?.code ?? ''}`).toBe(
        `${method} ${url} 401 unauthenticated`,
      );
    }
  }, 15_000);

  it('refuses an anonymous caller on every served path that is not deliberately public', async () => {
    const paths = clientPaths(
      coreClientFiles().map((path) => ({
        path,
        source: readSource(path),
      })),
    );
    const probes = (await Promise.all(paths.map(probe))).filter((entry) => entry.served);
    const isPublic = (path: string): boolean =>
      PUBLIC_PREFIXES.some((entry) =>
        entry.exact === true ? path === entry.prefix : path.startsWith(entry.prefix),
      );

    // Every guarded path, per route rather than once — and on the *code*, not only the status, so
    // a 401 produced by something other than the auth guard would still have to be explained.
    expect(
      probes
        .filter((entry) => !isPublic(entry.path))
        .filter((entry) => entry.status !== 401 || entry.code !== 'unauthenticated')
        .map((entry) => `${entry.path} -> ${entry.status} ${entry.code}`),
    ).toEqual([]);

    // And the other direction: a prefix listed as public that is in fact guarded is a stale list.
    expect(
      probes.filter((entry) => isPublic(entry.path) && entry.status === 401).map((e) => e.path),
    ).toEqual([]);
    expect(probes.some((entry) => isPublic(entry.path))).toBe(true);
    expect(probes.some((entry) => !isPublic(entry.path))).toBe(true);
  }, 15_000);
});

describe('the census’s own instruments', () => {
  it('reads a path out of every quote style and normalises the interpolation away', () => {
    const source = [
      "client.get('/api/org/users')",
      'client.get(`/api/runs/${seg(id)}/messages`)',
      'fetch("/api/projects/" )',
    ].join('\n');
    expect(clientPaths([{ path: 'x.ts', source }])).toEqual([
      '/api/org/users',
      '/api/projects',
      '/api/runs/{}/messages',
    ]);
  });

  it('ignores a path that is only written about', () => {
    const source = [
      '/**',
      ' * Calls `/api/org/stats` one day.',
      ' */',
      "// also '/api/nope'",
      "const real = '/api/version';",
    ].join('\n');
    expect(clientPaths([{ path: 'x.ts', source }])).toEqual(['/api/version']);
  });
});

describe('the worker’s local page is not the core’s client (WP-292)', () => {
  it('names only /api/local paths, and this core serves none of them', async () => {
    const files = webSourceFiles().filter((path) => path.startsWith(WORKER_PAGE_SOURCES));
    expect(files).toContain('apps/web/src/worker/read-state.ts');
    const paths = clientPaths(files.map((path) => ({ path, source: readSource(path) })));
    expect(paths).toEqual(['/api/local']);
    for (const path of paths) {
      const response = await app.inject({ method: 'GET', url: `${path}/state` });
      expect(response.statusCode, path).toBe(404);
    }
    // A whole-tree walk: the census floor (WP-249).
  }, 15_000);
});
