/**
 * The fake backend the Playwright suite runs against (WP-20 acceptance: "Playwright e2e with fake
 * SSE").
 *
 * One Node HTTP server serves three things on **one origin**, because that is what technical/08
 * specifies and what makes the session cookie and the CSRF rule mean anything:
 *
 *  1. `/api/*` — the endpoint table of technical/08, answering the fixtures of `fixtures.ts`;
 *  2. `/events` — the multiplexed SSE stream of TD-014, driven by the test rather than by a
 *     pipeline;
 *  3. everything else — the built SPA from `apps/web/dist`, with an SPA fallback.
 *
 * ### It is stricter than the real server, never kinder (standing rule 1)
 *
 * The CSRF rule of `apps/server/src/auth/plugin.ts` is enforced here in the same shape: a mutating
 * request that carries a session cookie must also carry an `Origin` this server trusts **and** the
 * `X-Requested-With` header. A fake that skipped it would let the client forget the header and
 * every Playwright test would still pass, which is precisely the class of defect the rule exists
 * for. Unknown paths are 404 with the documented problem shape rather than a friendly empty
 * object. The same rule is why the bundle is served under `apps/server/src/web/csp.ts`'s
 * Content-Security-Policy, imported rather than copied: the whole suite therefore drives the
 * application under the policy a browser will really meet, and `csp.spec.ts` asserts it.
 *
 * ### What the test can drive
 *
 * `POST /__test__/publish` writes one frame to every stream subscribed to a topic, and
 * `POST /__test__/control` writes a `reset` or a `shutdown`. `GET /__test__/streams` reports the
 * query string of every `GET /events` this server has seen, which is how the suite proves a
 * reconnect carried `last_event_id` rather than assuming it. `POST /__test__/wizard-open` serves a
 * git binding and a readiness evaluation, so the New project wizard's steps past Connect are open
 * (S-25.10b); `reset` takes both away again. These paths exist only in this file
 * and are the reason it lives under `test/`.
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  IdentityLinkState,
  MyIdentity,
  SseFrame,
  WorkerClaimPolicy,
} from '@platform/contracts';
import {
  cancelRunRequestSchema,
  cancelTaskRequestSchema,
  decideBreakdownRequestSchema,
  handBackRequestSchema,
  lifecycleStatusKey,
  patchOrgSettingsRequestSchema,
  pauseTaskRequestSchema,
  putProjectBindingsRequestSchema,
  resumeTaskRequestSchema,
  retryRunRequestSchema,
  retryStageRequestSchema,
  returnToStageRequestSchema,
  reworkRequestSchema,
  setTaskOwnerRequestSchema,
  steerRunRequestSchema,
  submitFeedbackRequestSchema,
  takeOverRequestSchema,
  workerClaimPolicyRequestSchema,
} from '@platform/contracts';
import { CONTENT_SECURITY_POLICY } from '../../../apps/server/src/web/csp.js';
import * as fixtures from './fixtures.js';

/**
 * The published request schema of every command this server accepts.
 *
 * Parsed rather than waved through, because a fake must be **stricter** than the real adapter and
 * never kinder (standing rule 1): the real server parses the body with exactly these schemas, so a
 * client that sends `{stage}` where `{stage, reason}` is required must fail here too. Waving the
 * body through would let a Playwright test "prove" a command works while the real server 400s it.
 */
const TASK_COMMAND_SCHEMAS = {
  pause: pauseTaskRequestSchema,
  resume: resumeTaskRequestSchema,
  cancel: cancelTaskRequestSchema,
  'retry-stage': retryStageRequestSchema,
  'return-to-stage': returnToStageRequestSchema,
  rework: reworkRequestSchema,
  feedback: submitFeedbackRequestSchema,
  // WP-44: the take-over pair. Their answers are parsed by the client, so they get real ones below.
  'take-over': takeOverRequestSchema,
  'hand-back': handBackRequestSchema,
  // S-26.8b: *Take it*, *Assign…* and *Unassign*. The client parses the answer
  // (`taskCommandResponseSchema`).
  owner: setTaskOwnerRequestSchema,
} as const;

/**
 * What the two WP-44 commands and retry-stage answer — the client parses all three
 * (`takeOverResponseSchema`, `taskCommandResponseSchema`, `retryStageResponseSchema`, backlog 494),
 * so the fake's usual `{}` would be refused as a malformed answer.
 */
const commandAnswer = (path: string, command: string | undefined): unknown => {
  const taskId = /^\/api\/tasks\/([^/]+)\//.exec(path)?.[1] ?? '';
  if (command === 'take-over') {
    return {
      task_id: taskId,
      state: 'paused',
      current_stage: 'implementation',
      performed: true,
      branch: 'agentic/demo-1',
      session_id: null,
      resume_commands: ['git fetch && git checkout agentic/demo-1'],
      workspace_export: 'requested',
    };
  }
  if (command === 'hand-back') {
    return { task_id: taskId, state: 'active', current_stage: 'code_review', performed: true };
  }
  if (command === 'owner') {
    return { task_id: taskId, state: 'active', current_stage: 'implementation', performed: true };
  }
  if (command === 'retry-stage') {
    // Backlog 494: the client parses `retryStageResponseSchema` and shows what the retry did.
    return {
      task_id: taskId,
      state: 'active',
      current_stage: 'refinement',
      performed: true,
      attempt: 2,
      stopped_run: null,
    };
  }
  return {};
};

/** Just enough of zod's surface to parse a body; `zod` itself is not a dependency of `test/`. */
type SafeParse = (
  value: unknown,
) =>
  | { success: true; data: unknown }
  | { success: false; error: { issues: { message: string }[] } };

const RUN_COMMAND_SCHEMAS = {
  steer: steerRunRequestSchema,
  cancel: cancelRunRequestSchema,
  retry: retryRunRequestSchema,
} as const;

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const DIST = resolve(repositoryRoot, 'apps/web/dist');

const SESSION_COOKIE = 'session';
const SESSION_VALUE = 'fake-session-token';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  // `dist/inter-OFL.txt`, the font's licence (S-23.13a).
  '.txt': 'text/plain; charset=utf-8',
};

interface Stream {
  readonly connectionId: string;
  readonly response: ServerResponse;
  /**
   * Mutable, because `POST /events/subscriptions` changes it — which the real hub supports
   * (`SseHub.updateSubscriptions`). A fake that ignored the endpoint would silently stop
   * delivering the moment the SPA navigated between screens, and the suite would "prove" the
   * stream works by never asking it to.
   */
  readonly topics: Set<string>;
  readonly partials: boolean;
}

export interface FakeBackend {
  readonly server: Server;
  readonly url: string;
  readonly close: () => Promise<void>;
}

const json = (response: ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  response.end(payload);
};

const problem = (response: ServerResponse, status: number, code: string, message: string): void => {
  json(response, status, { error: { code, message } });
};

const readBody = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw === '') {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
};

const hasSession = (request: IncomingMessage): boolean =>
  (request.headers.cookie ?? '').includes(`${SESSION_COOKIE}=${SESSION_VALUE}`);

/**
 * `apps/server/src/auth/plugin.ts` § `csrfViolation`, reproduced.
 *
 * Same three clauses in the same order: safe methods pass, a request with no session cookie is not
 * a cross-site *authenticated* request, and everything else needs a trusted `Origin` and the
 * custom header.
 */
export const csrfViolation = (input: {
  readonly method: string;
  readonly origin: string | undefined;
  readonly requestedWith: string | undefined;
  readonly hasSessionCookie: boolean;
  readonly trustedOrigin: string;
}): string | null => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(input.method.toUpperCase())) {
    return null;
  }
  if (!input.hasSessionCookie) {
    return null;
  }
  if (input.origin === undefined || input.origin !== input.trustedOrigin) {
    return `Origin ${input.origin ?? '(absent)'} is not trusted`;
  }
  if (input.requestedWith !== 'XMLHttpRequest') {
    return 'the x-requested-with header is required on mutating requests';
  }
  return null;
};

export const createFakeBackend = async (port = 0): Promise<FakeBackend> => {
  const streams = new Set<Stream>();
  /** Every `GET /events` query string, oldest first — the reconnect evidence. */
  const connects: string[] = [];
  /** Mutated by the answer command so the suite can prove the command reached the server. */
  const answeredQuestions = new Set<string>();
  /** Appended by `POST /__test__/add-task`; see there. */
  const extraTasks: (typeof fixtures.tasksPage)['items'] = [];
  /**
   * Every command this server accepted, oldest first.
   *
   * A command whose only visible effect is a row the fixtures do not serve — retry-stage, rework,
   * feedback — is otherwise unprovable from the browser: the screen would look the same whether
   * the POST arrived or not. `GET /__test__/commands` is what turns "the button was clicked" into
   * "the server received this body".
   */
  const commands: { path: string; body: unknown }[] = [];
  /**
   * What `GET /api/setup-state` answers (WP-291): `false` by default, so every spec that is not
   * about the bootstrap hint sees the page an instance in use shows; `'fails'` answers 500.
   */
  let setupState: boolean | 'fails' = false;
  /** `POST /__test__/wizard-open`: a git binding and a readiness evaluation are served. */
  let wizardOpen = false;
  /**
   * S-26.8a: *Your accounts* — the newest link code's state (`GET /api/me/identity-links`) and the
   * operator's own linked accounts. Issuing a code records the fixture's match at once, as if the
   * operator's comment had arrived; confirming it links the account.
   */
  let linkState: IdentityLinkState = { code: null, matches: [] };
  let myIdentities: MyIdentity[] = [];
  /**
   * `POST /__test__/waiting` (S-26.8b part 2): the board also serves three tasks waiting for a
   * machine and the CI-held one, and the inbox its `ci_held` row — and (S-25.15 part B) AUT-6676,
   * stopped because its ticket is someone else's, with the inbox's `escalated` row.
   */
  let waitingOpen = false;
  /**
   * `POST /__test__/workers-others` (S-26.8a): the workers read carries another person's machine,
   * and the project has no server claimant (`?worker_id=` is answered by {@link executionFor}).
   */
  let workersOthers = false;
  /**
   * What `PUT /api/workers/:id/claim-policy` stored, per worker: the workers read answers it, so
   * the card's sentence — built from the stored setting — says the new one after a save.
   */
  const claimPolicies = new Map<
    string,
    { readonly claim_policy: WorkerClaimPolicy; readonly claim_project_ids: string[] | null }
  >();

  /** `GET /api/workers`: the fixture list (with another person's machine on request), each stored policy applied. */
  const workersRead = () => {
    const base = workersOthers ? fixtures.workersWithOthers : fixtures.workers;
    return {
      ...base,
      items: base.items.map((item) => {
        const stored = claimPolicies.get(item.id);
        return stored === undefined
          ? item
          : {
              ...item,
              claim_policy: stored.claim_policy,
              claim_projects:
                stored.claim_project_ids?.map((projectId) => ({
                  id: projectId,
                  key: projectId === fixtures.IDS.project ? fixtures.PROJECT_KEY : null,
                })) ?? null,
            };
      }),
    };
  };

  /**
   * `GET …/execution?worker_id=` (BACKLOG 1456, the Workers screen's consequence line), as the
   * server asks it (`othersTakeUnassigned`): `others_take_unassigned` is the server claimant
   * running, or **another** listed machine than `worker_id` — the owner's others included — that is
   * active, takes the project and whose policy admits unassigned tasks; a `worker_id` the workers
   * read does not list is `404`.
   */
  const executionFor = (workerId: string): { status: number; body: unknown } => {
    const listed = workersRead().items;
    if (!listed.some((item) => item.id === workerId)) {
      return {
        status: 404,
        body: { error: { code: 'not_found', message: `worker ${workerId}` } },
      };
    }
    const base = workersOthers ? fixtures.projectExecutionNoTaker : fixtures.projectExecution;
    const others =
      base.server_claimant === 'running' ||
      listed.some(
        (item) =>
          item.id !== workerId &&
          item.state === 'active' &&
          (item.claim_policy === 'everything' || item.claim_policy === 'mine_and_unassigned') &&
          (item.claim_projects === null ||
            item.claim_projects.some((project) => project.id === fixtures.IDS.project)),
      );
    return { status: 200, body: { ...base, others_take_unassigned: others } };
  };

  /**
   * `GET /api/workers/:id/claim-scope` (BD-035, S-30.1): what the machine's card may offer — the
   * one project, with its execution setting, and `unassigned_has_taker` computed as
   * {@link executionFor} computes `others_take_unassigned` for that machine. Only the signed-in
   * operator's own machine; anybody else's, and an unknown id, is `404`, as on the server.
   */
  const claimScopeFor = (workerId: string): { status: number; body: unknown } => {
    const listed = workersRead().items.find((item) => item.id === workerId);
    if (listed === undefined || listed.user.id !== fixtures.IDS.user) {
      return {
        status: 404,
        body: { error: { code: 'not_found', message: `worker ${workerId} does not exist` } },
      };
    }
    const execution = executionFor(workerId).body as {
      readonly mode: string;
      readonly notice: string | null;
      readonly others_take_unassigned: boolean;
    };
    return {
      status: 200,
      body: {
        worker_id: workerId,
        claim_policy: listed.claim_policy ?? 'everything',
        claim_project_ids: listed.claim_projects?.map((project) => project.id) ?? null,
        projects: [
          {
            id: fixtures.project.id,
            key: fixtures.project.key,
            name: fixtures.project.name,
            execution: { mode: execution.mode, notice: execution.notice },
          },
        ],
        unassigned_has_taker: { [fixtures.IDS.project]: execution.others_take_unassigned },
      },
    };
  };

  const writeFrame = (stream: Stream, frame: SseFrame, event: string): void => {
    const lines: string[] = [];
    if (frame.frame !== 'control') {
      lines.push(`id: ${frame.topic}:${frame.seq}`);
    }
    lines.push(`event: ${event}`);
    lines.push(`data: ${JSON.stringify(frame)}`);
    stream.response.write(`${lines.join('\n')}\n\n`);
  };

  const publish = (topic: string, frame: SseFrame, event: string): number => {
    let delivered = 0;
    for (const stream of streams) {
      if (!stream.topics.has(topic)) {
        continue;
      }
      writeFrame(stream, frame, event);
      delivered += 1;
    }
    return delivered;
  };

  const serveStatic = (response: ServerResponse, pathname: string): void => {
    const relative = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
    const candidate = join(DIST, relative);
    const file =
      candidate.startsWith(DIST) && existsSync(candidate) && statSync(candidate).isFile()
        ? candidate
        : join(DIST, 'index.html');
    if (!existsSync(file)) {
      problem(
        response,
        500,
        'bundle_missing',
        `${DIST} has no index.html; run \`pnpm --filter @platform/web run build\` first`,
      );
      return;
    }
    response.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
      // The **server's own** policy, imported rather than copied: a fake that served the bundle
      // more permissively than `apps/server/src/web/fallback.ts` does would let the suite prove
      // the application works in a browser it will never meet (standing rule 1). `csp.spec.ts`
      // is what reads it, and it is the only browser-level proof this repository has that the
      // built bundle runs under the policy.
      'content-security-policy': CONTENT_SECURITY_POLICY,
    });
    createReadStream(file).pipe(response);
  };

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      problem(response, 500, 'fake_backend_error', String(error));
    });
  });

  const origin = (): string => `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', origin());
    const path = url.pathname;
    const method = (request.method ?? 'GET').toUpperCase();

    if (path.startsWith('/api/') || path.startsWith('/events') || path.startsWith('/__test__/')) {
      const violation = csrfViolation({
        method,
        origin: request.headers.origin,
        requestedWith: request.headers['x-requested-with'] as string | undefined,
        hasSessionCookie: hasSession(request),
        trustedOrigin: origin(),
      });
      // The test control endpoints are called from Node, not from the page, so they carry no
      // cookie and the rule lets them through by its first two clauses.
      if (violation !== null && !path.startsWith('/__test__/')) {
        problem(
          response,
          403,
          'cross_site_request',
          `cross-site request refused for ${method} ${path}: ${violation}`,
        );
        return;
      }
    }

    // ── Test control ─────────────────────────────────────────────────────────
    if (path === '/__test__/publish' && method === 'POST') {
      const body = (await readBody(request)) as { topic: string; frame: SseFrame; event: string };
      json(response, 200, { delivered: publish(body.topic, body.frame, body.event) });
      return;
    }
    if (path === '/__test__/control' && method === 'POST') {
      const body = (await readBody(request)) as {
        type: 'reset' | 'shutdown';
        topic?: string | null;
      };
      const frame: SseFrame = {
        frame: 'control',
        topic: body.topic ?? null,
        type: body.type,
        detail: null,
      };
      let delivered = 0;
      for (const stream of streams) {
        writeFrame(stream, frame, body.type);
        delivered += 1;
      }
      json(response, 200, { delivered });
      return;
    }
    if (path === '/__test__/add-task' && method === 'POST') {
      // Changes what the next fetch of the board returns, so a `reset` that causes a refetch is
      // provable by a positive assertion (a third card appears) rather than by "nothing broke".
      extraTasks.push({
        ...fixtures.bugListItem,
        id: '00000000-0000-4000-8000-000000000022',
        ticket: {
          provider: 'jira',
          key: 'DEMO-3',
          url: 'https://tickets.example.invalid/browse/DEMO-3',
        },
        state: 'queued',
        current_stage: null,
      });
      json(response, 200, { tasks: fixtures.tasksPage.items.length + extraTasks.length });
      return;
    }
    if (path === '/__test__/reset' && method === 'POST') {
      // One server serves the whole run (`workers: 1`), so state a test wrote — an answered
      // question, an added task — would otherwise decide what the *next* test sees. Every spec
      // resets first, which is what makes each test's precondition its own.
      answeredQuestions.clear();
      extraTasks.length = 0;
      connects.length = 0;
      commands.length = 0;
      setupState = false;
      wizardOpen = false;
      linkState = { code: null, matches: [] };
      myIdentities = [];
      waitingOpen = false;
      workersOthers = false;
      claimPolicies.clear();
      json(response, 200, { reset: true });
      return;
    }
    // S-25.10b: the New project wizard past Connect — a git binding and a readiness evaluation,
    // so its later steps draw rather than their "not open yet" gate.
    if (path === '/__test__/wizard-open' && method === 'POST') {
      wizardOpen = true;
      json(response, 200, { open: true });
      return;
    }
    if (path === '/__test__/waiting' && method === 'POST') {
      if (!waitingOpen) {
        waitingOpen = true;
        extraTasks.push(
          ...fixtures.waitingListItems,
          fixtures.ciHeldListItem,
          fixtures.heldElsewhereListItem,
        );
      }
      json(response, 200, { open: true });
      return;
    }
    if (path === '/__test__/workers-others' && method === 'POST') {
      workersOthers = true;
      json(response, 200, { others: true });
      return;
    }
    if (path === '/__test__/setup-state' && method === 'POST') {
      const body = (await readBody(request)) as { pending?: boolean | 'fails' };
      setupState = body.pending ?? false;
      json(response, 200, { pending: setupState });
      return;
    }
    if (path === '/__test__/streams' && method === 'GET') {
      json(response, 200, { open: streams.size, connects });
      return;
    }
    if (path === '/__test__/commands' && method === 'GET') {
      json(response, 200, { commands });
      return;
    }

    // ── Auth (Better Auth's routes, in the shape the client calls them) ───────
    if (path === '/api/auth/get-session') {
      // The session lives in the **cookie**, not in a flag on this server. A flag would be shared
      // by every browser context Playwright creates, so one test signing in would sign every other
      // test in — and each of them would then be asserting against a state it never established.
      json(
        response,
        200,
        hasSession(request)
          ? { session: { id: fixtures.IDS.session }, user: fixtures.orgUsers.items[0] }
          : null,
      );
      return;
    }
    if (path === '/api/auth/sign-in/email' && method === 'POST') {
      const body = (await readBody(request)) as { email?: string; password?: string };
      if (
        body.email !== fixtures.CREDENTIALS.email ||
        body.password !== fixtures.CREDENTIALS.password
      ) {
        problem(response, 401, 'invalid_credentials', 'Invalid email or password');
        return;
      }
      response.setHeader(
        'set-cookie',
        `${SESSION_COOKIE}=${SESSION_VALUE}; Path=/; HttpOnly; SameSite=Lax`,
      );
      json(response, 200, { redirect: false });
      return;
    }
    if (path === '/api/auth/sign-out' && method === 'POST') {
      response.setHeader('set-cookie', `${SESSION_COOKIE}=; Path=/; Max-Age=0`);
      json(response, 200, { success: true });
      return;
    }

    // WP-291: the platform's one public read, which the sign-in page makes before a session exists.
    if (path === '/api/setup-state' && method === 'GET') {
      if (setupState === 'fails') {
        problem(response, 500, 'internal', 'the fake backend was told to fail this read');
        return;
      }
      json(response, 200, { first_sign_in_pending: setupState });
      return;
    }

    // Everything below `/api/` and the stream itself need a session, exactly as the real server's
    // RBAC middleware and `requireSession` in `sse/routes.ts` do.
    if ((path.startsWith('/api/') || path.startsWith('/events')) && !hasSession(request)) {
      problem(response, 401, 'unauthorized', 'a session is required');
      return;
    }

    // ── SSE ──────────────────────────────────────────────────────────────────
    if (path === '/events' && method === 'GET') {
      connects.push(url.search);
      const topics = new Set((url.searchParams.get('topics') ?? '').split(',').filter(Boolean));
      const connectionId = url.searchParams.get('connection_id') ?? '';
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      response.write('retry: 200\n\n');
      // The real hub writes a synthetic `ping` frame when a connection has nothing to replay
      // (`sse/hub.ts`, obligation 16), which is how a client learns the stream is alive before
      // anything happens on it. A fake that stayed silent would be kinder than the server.
      response.write(
        `event: ping\ndata: ${JSON.stringify({ frame: 'control', topic: null, type: 'ping', detail: null })}\n\n`,
      );
      const stream: Stream = {
        connectionId,
        response,
        topics,
        partials: url.searchParams.get('partials') !== '0',
      };
      streams.add(stream);
      request.on('close', () => {
        streams.delete(stream);
      });
      return;
    }
    if (path === '/events/subscriptions' && method === 'POST') {
      const body = (await readBody(request)) as {
        connection_id: string;
        add?: string[];
        remove?: string[];
      };
      const stream = [...streams].find((item) => item.connectionId === body.connection_id);
      if (stream === undefined) {
        problem(response, 404, 'not_found', `no open stream with id ${body.connection_id}`);
        return;
      }
      for (const topic of body.remove ?? []) {
        stream.topics.delete(topic);
      }
      for (const topic of body.add ?? []) {
        stream.topics.add(topic);
      }
      json(response, 200, { connection_id: body.connection_id, topics: [...stream.topics] });
      return;
    }

    // ── REST ─────────────────────────────────────────────────────────────────
    // WP-94: the re-evaluate command. Its body is empty; the key is what the log records, since a
    // command without one is refused by the real server (`requireIdempotencyKey`).
    if (path === `/api/projects/${fixtures.IDS.project}/rediscovery` && method === 'POST') {
      const key = request.headers['idempotency-key'];
      if (typeof key !== 'string' || key.length === 0) {
        problem(response, 400, 'idempotency_key_required', 'this command needs an Idempotency-Key');
        return;
      }
      await readBody(request);
      commands.push({ path, body: {} });
      json(response, 202, {
        task_id: fixtures.IDS.taskBug,
        started: true,
        detail: 'the Discovery agent is queued again',
      });
      return;
    }
    // WP-155 (backlog 451): the connection probe, answered as a refused credential. Logged like
    // every command, so a test can tell the press reached the server from the answer it rendered.
    if (path === `/api/integrations/${fixtures.IDS.integration}/test` && method === 'POST') {
      await readBody(request);
      commands.push({ path, body: {} });
      json(response, 200, fixtures.failedConnectionTest);
      return;
    }
    // WP-182: the bindings write, parsed with the published schema and logged like every command.
    // It makes the server's own membership check (`lifecycle-check.ts`) over this corpus's statuses,
    // so a name the tracker does not list answers `422 lifecycle_status_unknown` naming its path.
    if (path === `/api/projects/${fixtures.IDS.project}/bindings` && method === 'PUT') {
      const parsed = putProjectBindingsRequestSchema.safeParse(await readBody(request));
      if (!parsed.success) {
        problem(response, 400, 'invalid_request', parsed.error.issues[0]?.message ?? 'invalid');
        return;
      }
      const known = new Set(
        fixtures.ticketStatuses.items.map((status) => lifecycleStatusKey(status.name)),
      );
      const named = parsed.data.items.flatMap((item) => {
        const lifecycle = (item.config?.lifecycle ?? {}) as Record<string, unknown>;
        return [
          ...(typeof item.config?.pickup_status === 'string'
            ? [{ path: 'pickup_status', name: item.config.pickup_status }]
            : []),
          ...Object.entries(lifecycle).flatMap(([slot, value]) =>
            typeof value === 'string'
              ? [{ path: `lifecycle.${slot}`, name: value }]
              : Array.isArray(value)
                ? value.map((name, index) => ({
                    path: `lifecycle.${slot}[${index}]`,
                    name: String(name),
                  }))
                : [],
          ),
        ];
      });
      const unknown = named.filter((entry) => !known.has(lifecycleStatusKey(entry.name)));
      if (unknown.length > 0) {
        json(response, 422, {
          error: {
            code: 'lifecycle_status_unknown',
            message: 'a slot names a status the tracker does not list; nothing was saved',
            details: unknown.map((entry) => ({
              path: entry.path,
              message: `"${entry.name}" is not among the tracker's statuses`,
            })),
          },
        });
        return;
      }
      commands.push({ path, body: parsed.data });
      json(response, 200, {
        items: parsed.data.items.map((item) => ({
          ...(fixtures.projectBindings.items.find(
            (bound) => bound.integration_id === item.integration_id,
          ) ?? fixtures.projectBindings.items[0]),
          config: item.config ?? {},
        })),
      });
      return;
    }
    // S-26.8a: Your accounts — issue, state, confirm (an `Idempotency-Key`, as the real route
    // requires), the own list and its unlink, and the administrator's unlink. Each write is logged.
    if (path === '/api/me/identity-links' && method === 'POST') {
      await readBody(request);
      commands.push({ path, body: {} });
      linkState = {
        code: {
          id: fixtures.identityLinkIssued.id,
          created_at: new Date().toISOString(),
          expires_at: fixtures.identityLinkIssued.expires_at,
          status: 'live',
          void_reason: null,
        },
        matches: [fixtures.identityLinkMatch],
      };
      json(response, 201, fixtures.identityLinkIssued);
      return;
    }
    if (path === '/api/me/identity-links' && method === 'GET') {
      json(response, 200, linkState);
      return;
    }
    const confirmLink = /^\/api\/me\/identity-links\/matches\/([^/]+)\/confirm$/.exec(path);
    if (confirmLink !== null && method === 'POST') {
      const key = request.headers['idempotency-key'];
      if (typeof key !== 'string' || key.length === 0) {
        problem(response, 400, 'idempotency_key_required', 'this command needs an Idempotency-Key');
        return;
      }
      await readBody(request);
      const match = linkState.matches.find((item) => item.id === confirmLink[1]);
      if (linkState.code?.status !== 'live' || match === undefined) {
        problem(response, 404, 'link_match_not_found', 'no match of your link code has this id');
        return;
      }
      commands.push({ path, body: {} });
      const at = new Date().toISOString();
      linkState = {
        code: { ...linkState.code, status: 'consumed' },
        matches: linkState.matches.map((item) =>
          item.id === match.id ? { ...item, confirmed_at: at } : item,
        ),
      };
      myIdentities = [
        {
          provider: match.provider,
          external_id: match.external_id,
          display_name: match.display_name,
          created_at: at,
        },
      ];
      json(response, 200, fixtures.identityLinkConfirmed);
      return;
    }
    if (path === '/api/me/identities' && method === 'GET') {
      json(response, 200, { items: myIdentities });
      return;
    }
    // S-31.3: *Connect Telegram* — the fake organisation has no Telegram channel, so the card is absent.
    if (path === '/api/me/notification-addresses' && method === 'GET') {
      json(response, 200, { items: [] });
      return;
    }
    const unlinkAccount = /^\/api\/(me|org)\/identities\/([^/]+)\/([^/]+)$/.exec(path);
    if (unlinkAccount !== null && method === 'DELETE') {
      await readBody(request);
      const provider = decodeURIComponent(unlinkAccount[2] ?? '');
      const externalId = decodeURIComponent(unlinkAccount[3] ?? '');
      commands.push({ path, body: {} });
      if (unlinkAccount[1] === 'me') {
        myIdentities = myIdentities.filter(
          (item) => !(item.provider === provider && item.external_id === externalId),
        );
      }
      json(response, 200, { provider, external_id: externalId });
      return;
    }
    // S-26.8a: what a machine takes, parsed with the published schema and logged like every
    // command. Only the machine's own user may write it, as on the server: the signed-in operator's
    // machines are theirs, and another person's answers `403 claim_policy_owner_only` (the operator
    // is an administrator); `[]` is `422 claim_scope_empty`.
    const claimPolicyMatch = /^\/api\/workers\/([^/]+)\/claim-policy$/.exec(path);
    if (claimPolicyMatch !== null && method === 'PUT') {
      const parsed = workerClaimPolicyRequestSchema.safeParse(await readBody(request));
      if (!parsed.success) {
        problem(response, 400, 'invalid_request', parsed.error.issues[0]?.message ?? 'invalid');
        return;
      }
      const workerId = claimPolicyMatch[1] ?? '';
      const target = fixtures.workersWithOthers.items.find((item) => item.id === workerId);
      if (target === undefined) {
        problem(response, 404, 'not_found', `worker ${workerId}`);
        return;
      }
      if (target.user.id !== fixtures.IDS.user) {
        problem(response, 403, 'claim_policy_owner_only', 'only the machine’s person');
        return;
      }
      if (parsed.data.claim_project_ids?.length === 0) {
        problem(response, 422, 'claim_scope_empty', 'choose at least one project');
        return;
      }
      commands.push({ path, body: parsed.data });
      const ids =
        parsed.data.claim_project_ids === null ? null : [...parsed.data.claim_project_ids].sort();
      claimPolicies.set(workerId, {
        claim_policy: parsed.data.claim_policy,
        claim_project_ids: ids,
      });
      json(response, 200, {
        worker_id: workerId,
        claim_policy: parsed.data.claim_policy,
        claim_project_ids: ids,
        performed: true,
      });
      return;
    }
    // WP-93: `PATCH /api/org`, parsed with the published schema and logged like every command.
    if (path === '/api/org' && method === 'PATCH') {
      const parsed = patchOrgSettingsRequestSchema.safeParse(await readBody(request));
      if (!parsed.success) {
        problem(response, 400, 'invalid_request', parsed.error.issues[0]?.message ?? 'invalid');
        return;
      }
      commands.push({ path, body: parsed.data });
      json(response, 200, {
        settings: fixtures.orgSettings.settings,
        changed: Object.keys(parsed.data),
        performed: true,
        // WP-113 (backlog 318): the fake caps nobody — it holds no project dial to lower.
        capped_projects: [],
      });
      return;
    }
    const answerMatch = /^\/api\/tasks\/([^/]+)\/questions\/([^/]+)\/answer$/.exec(path);
    if (answerMatch !== null && method === 'POST') {
      answeredQuestions.add(answerMatch[2] ?? '');
      json(response, 200, {});
      return;
    }
    const taskCommand = /^\/api\/tasks\/[^/]+\/([a-z-]+)$/.exec(path);
    const runCommand = /^\/api\/runs\/[^/]+\/([a-z-]+)$/.exec(path);
    const schema =
      method === 'POST'
        ? ((TASK_COMMAND_SCHEMAS as Record<string, { safeParse: SafeParse } | undefined>)[
            taskCommand?.[1] ?? ''
          ] ??
          (RUN_COMMAND_SCHEMAS as Record<string, { safeParse: SafeParse } | undefined>)[
            runCommand?.[1] ?? ''
          ])
        : undefined;
    if (schema !== undefined) {
      const body = await readBody(request);
      const parsed = schema.safeParse(body);
      if (!parsed.success) {
        problem(response, 400, 'invalid_request', parsed.error.issues[0]?.message ?? 'invalid');
        return;
      }
      commands.push({ path, body: parsed.data });
      if (runCommand?.[1] === 'steer') {
        // WP-85: a steer is **accepted** (202) and names the recorded command, which the client
        // parses (`steerRunResponseSchema`); whether it was applied is the command log's to say.
        json(response, 202, {
          run_id: fixtures.IDS.run,
          task_id: fixtures.IDS.taskFeature,
          status: 'running',
          task_state: 'active',
          performed: true,
          command_id: '00000000-0000-4000-8000-0000000000c9',
        });
        return;
      }
      if (runCommand?.[1] === 'cancel') {
        // WP-101 (TD-028 decision 11): a cancel of a run whose lease is live is **accepted** (202)
        // and names the stop recorded for the process holding it; the client parses the answer
        // (`cancelRunResponseSchema`). The in-place branch is `200` with `command_id: null`.
        json(response, 202, {
          run_id: fixtures.IDS.run,
          task_id: fixtures.IDS.taskFeature,
          status: 'running',
          task_state: 'paused',
          performed: true,
          command_id: '00000000-0000-4000-8000-0000000000ca',
        });
        return;
      }
      json(response, 200, commandAnswer(path, taskCommand?.[1]));
      return;
    }
    // WP-44: the breakdown decision — its own path shape, and an answer the client parses.
    if (path === `/api/tasks/${fixtures.IDS.taskEpic}/breakdown/decide` && method === 'POST') {
      const parsed = decideBreakdownRequestSchema.safeParse(await readBody(request));
      if (!parsed.success) {
        problem(response, 400, 'invalid_request', parsed.error.issues[0]?.message ?? 'invalid');
        return;
      }
      commands.push({ path, body: parsed.data });
      json(response, 200, {
        task_id: fixtures.IDS.taskEpic,
        performed: true,
        accepted: parsed.data.decision === 'accept' ? parsed.data.item_ids.length : 0,
        rejected: parsed.data.decision === 'reject' ? parsed.data.item_ids.length : 0,
        remaining: 2 - parsed.data.item_ids.length,
      });
      return;
    }
    if (/^\/api\/projects\/[^/]+\/kb\/proposals\/[^/]+\/(approve|reject|edit)$/.test(path)) {
      json(response, 200, {});
      return;
    }

    const claimScopeMatch = /^\/api\/workers\/([^/]+)\/claim-scope$/.exec(path);
    if (method === 'GET' && claimScopeMatch !== null) {
      const answer = claimScopeFor(claimScopeMatch[1] ?? '');
      json(response, answer.status, answer.body);
      return;
    }
    const executionWorker = url.searchParams.get('worker_id');
    if (
      method === 'GET' &&
      path === `/api/projects/${fixtures.IDS.project}/execution` &&
      executionWorker !== null
    ) {
      const answer = executionFor(executionWorker);
      json(response, answer.status, answer.body);
      return;
    }
    if (method === 'GET') {
      const withAnswers = {
        ...fixtures.taskDetail,
        questions: fixtures.taskDetail.questions.map((item) =>
          answeredQuestions.has(item.id)
            ? { ...item, status: 'answered' as const, answer: 'three' }
            : item,
        ),
      };
      const routes: Record<string, unknown> = {
        '/api/version': fixtures.version,
        '/api/org/users': fixtures.orgUsers,
        // TD-022's 2026-11-26 amendment: Settings → Users asks an administrator's invite links.
        '/api/org/users/invites': { items: [] },
        // S-31.1: one notification provider with a saved channel — never a credential value.
        '/api/org/notification-channels': {
          items: [
            {
              id: 'fake-notification',
              display_name: 'Fake notification channel',
              secret_fields: ['password'],
              config_fields: [
                { name: 'host', required: true, account_only: false, kind: 'string', choices: [] },
              ],
              channel: {
                id: fixtures.IDS.integration,
                provider: 'fake-notification',
                config: { host: 'mail.example.invalid' },
                secrets: { password: { set: true, updated_at: '2026-11-30T09:00:00.000Z' } },
                health: { status: 'unknown', checked_at: null, detail: null },
                created_at: '2026-11-30T09:00:00.000Z',
                updated_at: '2026-11-30T09:00:00.000Z',
                retired_at: null,
              },
            },
          ],
        },
        // S-31.5: the caller's own matrix over the one channel — ready, every class on.
        '/api/me/notification-preferences': {
          classes: [
            'escalation',
            'question',
            'approval',
            'reminder',
            'qa_waiting',
            'ready_to_merge',
          ],
          channels: [
            {
              channel_id: fixtures.IDS.integration,
              provider: 'fake-notification',
              display_name: 'Fake notification channel',
              state: 'ready',
            },
          ],
          preferences: [
            'escalation',
            'question',
            'approval',
            'reminder',
            'qa_waiting',
            'ready_to_merge',
          ].map((notificationClass) => ({
            class: notificationClass,
            provider: 'fake-notification',
            enabled: true,
          })),
        },
        // S-31.6: no quiet window, nothing held.
        '/api/me/notification-quiet-hours': {
          quiet_hours: null,
          organisation_time_zone: 'UTC',
          held: [],
        },
        '/api/org/audit': fixtures.audit,
        // S-23.6: each newest entry is stamped "now", so the fleet reads as working in a browser
        // whose clock is not the fixtures' (a stale one reads as stuck, which is a different test).
        '/api/org/agents': {
          items: fixtures.agents.items.map((item) =>
            item.activity === null
              ? item
              : { ...item, activity: { ...item.activity, at: new Date().toISOString() } },
          ),
        },
        // S-26.8a: with another person's machine on request, and each stored claim policy applied.
        '/api/workers': workersRead(),
        [`/api/runs/${fixtures.IDS.runWorker}/messages`]: fixtures.emptyRunMessages,
        [`/api/runs/${fixtures.IDS.runQueued}/messages`]: fixtures.emptyRunMessages,
        '/api/org/models': fixtures.orgModels,
        // S-32.2: the operator maintains no project with feedback — no *Feedback* filter, nothing added
        // to the Inbox badge.
        '/api/org/feedback': {
          items: [],
          next_cursor: null,
          unhandled_total: 0,
          covers_projects: false,
        },
        '/api/org/inbox': {
          questions: fixtures.inbox.questions.filter((item) => !answeredQuestions.has(item.id)),
          approvals: fixtures.inbox.approvals,
          ci_held: waitingOpen ? fixtures.inboxCiHeld : fixtures.inbox.ci_held,
          escalated: waitingOpen ? fixtures.inboxEscalated : fixtures.inbox.escalated,
        },
        '/api/integrations': fixtures.integrations,
        '/api/integrations/providers': fixtures.integrationProviders,
        '/api/projects': fixtures.projectsPage,
        // S-26.8b: the board's owner filter is the server's (`?owner=me|none`), so the fake applies
        // it: `me` is the signed-in operator, `none` a task nobody owns.
        [`/api/projects/${fixtures.IDS.project}/tasks`]: {
          ...fixtures.tasksPage,
          items: [...fixtures.tasksPage.items, ...extraTasks].filter((item) => {
            const owner = url.searchParams.get('owner');
            return owner === 'me'
              ? item.owner?.user_id === fixtures.IDS.user
              : owner === 'none'
                ? (item.owner ?? null) === null
                : true;
          }),
        },
        [`/api/projects/${fixtures.IDS.project}/config`]: fixtures.effectiveConfig,
        [`/api/projects/${fixtures.IDS.project}/budgets`]: fixtures.budgets,
        [`/api/projects/${fixtures.IDS.project}/spend`]: fixtures.projectSpend,
        // WP-182: the tracker binding and its statuses, which the lifecycle pick lists read.
        [`/api/projects/${fixtures.IDS.project}/bindings`]: fixtures.projectBindings,
        [`/api/projects/${fixtures.IDS.project}/ticket-statuses`]: fixtures.ticketStatuses,
        // S-28.5: the tickets intake skipped (none here), read beside the lifecycle form.
        [`/api/projects/${fixtures.IDS.project}/skipped-tickets`]: { items: [] },
        // S-28.7: the manual CI jobs seen in recent task pipelines, for the Rules & limits card.
        [`/api/projects/${fixtures.IDS.project}/ci/manual-jobs`]: fixtures.manualJobsSeen,
        // S-26.8b's follow-up: the people *Assign…* offers (the fake ignores `?task_id=`).
        [`/api/projects/${fixtures.IDS.project}/owner-candidates`]: fixtures.ownerCandidates,
        '/api/org/budgets': fixtures.orgBudgets,
        '/api/org': fixtures.orgSettings,
        '/api/org/identities': fixtures.orgIdentities,
        // S-26.8a: the candidates, with an unlinked assignee of live tasks (S-26.6).
        '/api/org/identities/candidates': fixtures.identityCandidates,
        // WP-41. The CSV twin is **not** served here: it is a download the browser tier does not
        // click, and the screen's link is asserted by its `href` (`apps/web/src/features/
        // statistics.test.tsx` drives the JSON half against this same shape).
        '/api/org/stats': fixtures.orgStats,
        [`/api/projects/${fixtures.IDS.project}/autonomy`]: fixtures.autonomy,
        // S-23.20: the execution read Home, the Agents page and the worker wizard ask.
        [`/api/projects/${fixtures.IDS.project}/execution`]: workersOthers
          ? fixtures.projectExecutionNoTaker
          : fixtures.projectExecution,
        [`/api/projects/${fixtures.IDS.project}/rediscovery`]: fixtures.rediscoveryGate,
        [`/api/projects/${fixtures.IDS.project}/audit`]: fixtures.projectAudit,
        [`/api/projects/${fixtures.IDS.project}/kb/tree`]: fixtures.kbTree,
        [`/api/projects/${fixtures.IDS.project}/kb/doc`]: fixtures.kbDoc,
        [`/api/projects/${fixtures.IDS.project}/kb/proposals`]: fixtures.kbProposals,
        // WP-96 (backlog 326): the two reads WP-95 gave a screen.
        [`/api/projects/${fixtures.IDS.project}/kb/health`]: fixtures.kbHealth,
        '/api/org/dead-letters': fixtures.deadLetters,
        // WP-108 (backlog 325): the failed-jobs read beside it.
        '/api/org/failed-jobs': fixtures.failedJobs,
        [`/api/integrations/${fixtures.IDS.integration}/setup-guide`]: fixtures.setupGuide,
        [`/api/tasks/${fixtures.IDS.taskFeature}`]: withAnswers,
        [`/api/tasks/${fixtures.IDS.taskBug}`]: fixtures.bugTaskDetail,
        [`/api/tasks/${fixtures.IDS.taskTaken}`]: fixtures.takenOverTaskDetail,
        [`/api/tasks/${fixtures.IDS.taskEpic}`]: fixtures.epicTaskDetail,
        // S-25.11: a task CI sent back, and one whose CI check timed out.
        [`/api/tasks/${fixtures.IDS.taskCiFixing}`]: fixtures.ciFixingTaskDetail,
        [`/api/tasks/${fixtures.IDS.taskCiTimedOut}`]: fixtures.ciTimedOutTaskDetail,
        // S-25.12: AUT-6655 — a CI check waiting on a held manual job, and the same wait timed out.
        [`/api/tasks/${fixtures.IDS.taskCiHeld}`]: fixtures.ciHeldTaskDetail,
        [`/api/tasks/${fixtures.IDS.taskWaitingOffline}`]: fixtures.waitingOfflineTaskDetail,
        [`/api/tasks/${fixtures.IDS.taskCiHeldTimedOut}`]: fixtures.ciHeldTimedOutTaskDetail,
        // S-25.14: AUT-6676 — its Jira ticket is assigned to somebody the platform cannot link.
        [`/api/tasks/${fixtures.IDS.taskHeldElsewhere}`]: fixtures.heldElsewhereTaskDetail,
        [`/api/tasks/${fixtures.IDS.taskFleetWorker}`]: fixtures.fleetWorkerTaskDetail,
        [`/api/tasks/${fixtures.IDS.taskFleetQueued}`]: fixtures.fleetQueuedTaskDetail,
        [`/api/tasks/${fixtures.IDS.taskEpic}/breakdown`]: fixtures.epicBreakdown,
        [`/api/runs/${fixtures.IDS.run}`]: fixtures.runRead,
        [`/api/runs/${fixtures.IDS.run}/messages`]: fixtures.runMessages,
        [`/api/runs/${fixtures.IDS.run}/prompt`]: fixtures.runPrompt,
        [`/api/runs/${fixtures.IDS.run}/context-pack`]: fixtures.runContextPack,
        [`/api/runs/${fixtures.IDS.run}/commands`]: fixtures.runCommandLog,
      };
      // S-23.5: each task's frozen graph, and the project's enabled templates.
      for (const [taskId, graph] of Object.entries(fixtures.taskPipelines)) {
        routes[`/api/tasks/${taskId}/pipeline`] = graph;
        // S-25.4: what the server answers a task with no ask and no audit row — an empty page,
        // never a 404 (`apps/server/src/routes/asks.ts`). The fake answered 404, and the task
        // page's *Ask the task* showed "The thread could not be loaded — not found" for it.
        routes[`/api/tasks/${taskId}/asks`] = { items: [] };
        routes[`/api/tasks/${taskId}/audit`] = { items: [] };
      }
      routes[`/api/projects/${fixtures.IDS.project}/pipeline`] = fixtures.projectPipelines;
      routes[`/api/projects/${fixtures.IDS.project}/shadow-batches`] = fixtures.shadowBatches;
      routes[`/api/projects/${fixtures.IDS.project}/repository`] = fixtures.projectRepository;
      routes[`/api/projects/${fixtures.IDS.project}/history-bootstraps`] =
        fixtures.historyBootstraps;
      if (wizardOpen) {
        routes[`/api/projects/${fixtures.IDS.project}/bindings`] = fixtures.openWizardBindings;
        routes[`/api/projects/${fixtures.IDS.project}/readiness`] = fixtures.readiness;
      }
      const body = routes[path];
      if (body !== undefined) {
        json(response, 200, body);
        return;
      }
    }

    if (path.startsWith('/api/')) {
      problem(response, 404, 'not_found', `${method} ${path} is not part of the fake backend`);
      return;
    }

    serveStatic(response, path);
  };

  await new Promise<void>((resolveListen) => {
    server.listen(port, '127.0.0.1', resolveListen);
  });

  return {
    server,
    url: origin(),
    close: async () => {
      for (const stream of streams) {
        stream.response.end();
      }
      streams.clear();
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
    },
  };
};
