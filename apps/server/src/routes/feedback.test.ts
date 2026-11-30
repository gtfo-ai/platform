/**
 * The feedback list and its handled mark, driven end to end through Fastify against plain functions
 * (M32 S-32.2, TD-041 items 3–4).
 *
 * What this tier asserts: the guard order (401, the identical 404s, 403), the reader the route hands
 * the statement — the organisation role's answer, the membership roles read off `can()`, the visible
 * set — the cursor round trip, the key policy, a replay that records nothing, and the two 409s.
 *
 * What it cannot see, stated: whether the statement really filters by visibility × effective role.
 * That is `test/integration/server/feedback-queries.integration.test.ts`, with a member, a project
 * maintainer, an organisation maintainer narrowed by BD-035 and an admin on a real database.
 */
import type { JsonObject, OrgFeedbackItem, UserRole } from '@platform/contracts';
import { type FastifyInstance, fastify } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { describe, expect, it } from 'vitest';
import type { VisibleProjectsReader } from '../auth/visibility.js';
import { everyProjectVisible, onlyProjectsVisible } from '../auth/visibility.test-fixture.js';
import { toApiError } from '../errors.js';
import type { FeedbackReader, SetFeedbackHandledOutcome } from '../queries/feedback-queries.js';
import {
  decodeFeedbackCursor,
  encodeFeedbackCursor,
  FEEDBACK_HANDLED_ACTION,
  MEMBER_ROLES_THAT_MAY_READ_FEEDBACK,
  registerFeedbackRoutes,
} from './feedback.js';
import { memoryAttemptRecords } from './idempotency-memory.js';

const PROJECT = '00000000-0000-4000-8000-0000000000b1';
const HIDDEN_PROJECT = '00000000-0000-4000-8000-0000000000b2';
const MISSING_PROJECT = '00000000-0000-4000-8000-0000000000b3';
const FEEDBACK = '00000000-0000-4000-8000-0000000000f1';
const HIDDEN_FEEDBACK = '00000000-0000-4000-8000-0000000000f2';
const MISSING_FEEDBACK = '00000000-0000-4000-8000-0000000000f3';
const TASK = '00000000-0000-4000-8000-0000000000c1';
const USER = '00000000-0000-4000-8000-0000000000e9';

const ITEM: OrgFeedbackItem = {
  id: FEEDBACK,
  project_id: PROJECT,
  task_id: TASK,
  author_user_id: USER,
  author_identity: null,
  scope: 'task',
  stage: null,
  artifact_id: null,
  text: 'The plan ignored the retry budget.',
  rating: 1,
  source_channel: 'ui',
  created_at: '2026-11-30T09:00:00.000Z',
  handled_at: null,
  handled_by_user_id: null,
  project_key: 'acme',
  ticket_key: 'ACME-7',
  author_name: 'Fake Member',
} as OrgFeedbackItem;

interface World {
  readonly app: FastifyInstance;
  readonly readers: FeedbackReader[];
  readonly listed: { state: string; projectId: string | null; cursor: unknown }[];
  readonly marks: { feedbackId: string; undo: boolean; params: JsonObject }[];
  role: UserRole;
  /** The caller's `project_members` role in `PROJECT`, or `null`. */
  membership: UserRole | null;
  signedIn: boolean;
  /** Whether the stored row is marked. */
  handled: boolean;
}

const build = async (visibleProjects: VisibleProjectsReader = everyProjectVisible) => {
  const attempts = new Map<string, { bodyDigest: string | null; params: JsonObject }>();
  const world = {
    readers: [],
    listed: [],
    marks: [],
    role: 'admin',
    membership: null,
    signedIn: true,
    handled: false,
  } as unknown as World;

  const app = fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(async (error, _request, reply) => {
    const mapped = toApiError(error, 'test-request');
    return reply.status(mapped.statusCode).send(mapped.body);
  });
  app.addHook('onRequest', async (request) => {
    if (world.signedIn) {
      request.actor = {
        userId: USER,
        email: 'someone@example.test',
        name: 'Someone',
        role: world.role,
        sessionId: 'session-1',
      };
    }
  });

  await registerFeedbackRoutes(app, {
    queries: {
      projectRole: async (projectId) => (projectId === PROJECT ? world.membership : null),
      visibleProjects,
      feedbackProjectId: async (id) =>
        id === FEEDBACK ? PROJECT : id === HIDDEN_FEEDBACK ? HIDDEN_PROJECT : null,
      projectExists: async (id) => id === PROJECT || id === HIDDEN_PROJECT,
      list: async (input) => {
        world.readers.push(input.reader);
        world.listed.push({
          state: input.state,
          projectId: input.projectId,
          cursor: input.cursor,
        });
        return {
          items: [ITEM],
          nextCursor: { createdAt: '2026-11-30T09:00:00.123456Z', id: FEEDBACK },
          unhandledTotal: 3,
          coversProjects: true,
        };
      },
      setHandled: async (input): Promise<SetFeedbackHandledOutcome> => {
        if (input.undo !== world.handled) {
          return { status: 'unchanged' };
        }
        world.handled = !input.undo;
        world.marks.push({
          feedbackId: input.feedbackId,
          undo: input.undo,
          params: input.audit.params,
        });
        // What `insertHumanAction` does in the same transaction: the key is performed.
        const key = input.audit.params.idempotency_key;
        const digest = input.audit.params.body_digest;
        if (typeof key === 'string') {
          attempts.set(`${input.userId}|${input.audit.action}|${key}`, {
            bodyDigest: typeof digest === 'string' ? digest : null,
            params: input.audit.params,
          });
        }
        return { status: 'changed', taskId: TASK, projectId: PROJECT };
      },
      ...memoryAttemptRecords(attempts),
    },
  });
  return Object.assign(world, { app });
};

const mark = (world: World, id: string, key: string | null, body: unknown = {}) =>
  world.app.inject({
    method: 'POST',
    url: `/api/feedback/${id}/handled`,
    headers: key === null ? {} : { 'idempotency-key': key },
    payload: body as Record<string, unknown>,
  });

describe('GET /api/org/feedback', () => {
  it('refuses an anonymous caller', async () => {
    const world = await build();
    world.signedIn = false;
    const response = await world.app.inject({ method: 'GET', url: '/api/org/feedback' });
    expect(response.statusCode).toBe(401);
    expect(world.readers).toEqual([]);
  });

  it('hands the statement the organisation role’s answer and the membership roles can() admits', async () => {
    expect([...MEMBER_ROLES_THAT_MAY_READ_FEEDBACK]).toEqual(['maintainer', 'admin']);
    const cases: [UserRole, boolean][] = [
      ['viewer', false],
      ['member', false],
      ['maintainer', true],
      ['admin', true],
    ];
    for (const [role, orgRoleMayRead] of cases) {
      const world = await build();
      world.role = role;
      const response = await world.app.inject({ method: 'GET', url: '/api/org/feedback' });
      // Every role is answered 200: a member who maintains one project must reach the statement.
      expect(response.statusCode, role).toBe(200);
      expect(world.readers[0], role).toEqual({
        userId: USER,
        orgRoleMayRead,
        memberRolesThatMayRead: ['maintainer', 'admin'],
        visible: null,
      });
    }
  });

  it('passes the narrowed visible set (BD-035) and answers the page, the count and the coverage', async () => {
    const world = await build(onlyProjectsVisible(PROJECT));
    world.role = 'maintainer';
    const response = await world.app.inject({
      method: 'GET',
      url: '/api/org/feedback?state=all',
    });
    expect(response.statusCode).toBe(200);
    expect(world.readers[0]?.visible).toEqual([PROJECT]);
    expect(world.listed[0]).toEqual({ state: 'all', projectId: null, cursor: null });
    expect(response.json()).toEqual({
      items: [ITEM],
      next_cursor: `2026-11-30T09:00:00.123456Z|${FEEDBACK}`,
      unhandled_total: 3,
      covers_projects: true,
    });
  });

  it('reads unhandled by default and follows its own cursor back, at the microsecond', async () => {
    const world = await build();
    const cursor = encodeFeedbackCursor({ createdAt: '2026-11-30T09:00:00.123456Z', id: FEEDBACK });
    const response = await world.app.inject({
      method: 'GET',
      url: `/api/org/feedback?cursor=${encodeURIComponent(cursor)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(world.listed[0]).toEqual({
      state: 'unhandled',
      projectId: null,
      cursor: { createdAt: '2026-11-30T09:00:00.123456Z', id: FEEDBACK },
    });
    expect(decodeFeedbackCursor(cursor)).toEqual({
      createdAt: '2026-11-30T09:00:00.123456Z',
      id: FEEDBACK,
    });
  });

  it('refuses a cursor it did not issue with 400 invalid_cursor', async () => {
    const world = await build();
    const response = await world.app.inject({
      method: 'GET',
      url: '/api/org/feedback?cursor=not-a-cursor',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_cursor');
    expect(world.listed).toEqual([]);
  });

  it('answers a hidden project_id and a missing one with byte-identical 404 bodies, reading nothing', async () => {
    const world = await build(onlyProjectsVisible(PROJECT));
    const hidden = await world.app.inject({
      method: 'GET',
      url: `/api/org/feedback?project_id=${HIDDEN_PROJECT}`,
    });
    const missing = await world.app.inject({
      method: 'GET',
      url: `/api/org/feedback?project_id=${MISSING_PROJECT}`,
    });
    expect(hidden.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    const strip = (body: string, id: string) => body.replaceAll(id, '<id>');
    expect(strip(hidden.body, HIDDEN_PROJECT)).toBe(strip(missing.body, MISSING_PROJECT));
    expect(hidden.json().error.message).toBe(`project ${HIDDEN_PROJECT} does not exist`);
    expect(world.listed).toEqual([]);
  });

  it('answers a missing project_id 404 for a caller who sees every project too', async () => {
    const world = await build();
    const missing = await world.app.inject({
      method: 'GET',
      url: `/api/org/feedback?project_id=${MISSING_PROJECT}`,
    });
    expect(missing.statusCode).toBe(404);
    expect(world.listed).toEqual([]);
  });

  it('narrows to a visible project_id', async () => {
    const world = await build(onlyProjectsVisible(PROJECT));
    const response = await world.app.inject({
      method: 'GET',
      url: `/api/org/feedback?project_id=${PROJECT}`,
    });
    expect(response.statusCode).toBe(200);
    expect(world.listed[0]?.projectId).toBe(PROJECT);
  });

  it('refuses an unknown query key (strict boundary)', async () => {
    const world = await build();
    const response = await world.app.inject({ method: 'GET', url: '/api/org/feedback?limit=5' });
    expect(response.statusCode).toBe(400);
  });
});

describe('POST /api/feedback/:feedback_id/handled', () => {
  it('refuses an anonymous caller before anything is read', async () => {
    const world = await build();
    world.signedIn = false;
    const response = await mark(world, FEEDBACK, 'key-1');
    expect(response.statusCode).toBe(401);
    expect(world.marks).toEqual([]);
  });

  it('answers a hidden row and a missing row with byte-identical 404 bodies', async () => {
    const world = await build(onlyProjectsVisible(PROJECT));
    const hidden = await mark(world, HIDDEN_FEEDBACK, 'key-1');
    const missing = await mark(world, MISSING_FEEDBACK, 'key-2');
    expect(hidden.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    const strip = (body: string, id: string) => body.replaceAll(id, '<id>');
    expect(strip(hidden.body, HIDDEN_FEEDBACK)).toBe(strip(missing.body, MISSING_FEEDBACK));
    expect(missing.json().error.message).toBe(`feedback ${MISSING_FEEDBACK} does not exist`);
    expect(world.marks).toEqual([]);
  });

  it('refuses a caller below maintainer in a visible project with 403', async () => {
    const world = await build();
    world.role = 'member';
    const response = await mark(world, FEEDBACK, 'key-1');
    expect(response.statusCode).toBe(403);
    expect(world.marks).toEqual([]);
  });

  it('lets a member who maintains the project mark it (the effective role)', async () => {
    const world = await build();
    world.role = 'member';
    world.membership = 'maintainer';
    const response = await mark(world, FEEDBACK, 'key-1');
    expect(response.statusCode).toBe(200);
    expect(world.marks).toHaveLength(1);
  });

  it('requires an Idempotency-Key', async () => {
    const world = await build();
    const response = await mark(world, FEEDBACK, null);
    expect(response.statusCode).toBe(400);
    expect(world.marks).toEqual([]);
  });

  it('marks once, records the shape of the request, and a replay is not a second action', async () => {
    const world = await build();
    const first = await mark(world, FEEDBACK, 'key-1');
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ feedback_id: FEEDBACK, handled: true, performed: true });
    expect(world.marks).toHaveLength(1);
    expect(world.marks[0]?.params).toMatchObject({
      feedback_id: FEEDBACK,
      undo: false,
      idempotency_key: 'key-1',
    });
    expect(JSON.stringify(world.marks[0]?.params)).not.toContain(ITEM.text);

    const replay = await mark(world, FEEDBACK, 'key-1');
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ feedback_id: FEEDBACK, handled: true, performed: false });
    expect(world.marks).toHaveLength(1);
    expect(FEEDBACK_HANDLED_ACTION).toBe('feedback.handled');
  });

  it('refuses a second mark with 409 feedback_already_handled and records nothing', async () => {
    const world = await build();
    await mark(world, FEEDBACK, 'key-1');
    const second = await mark(world, FEEDBACK, 'key-2');
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('feedback_already_handled');
    expect(world.marks).toHaveLength(1);
  });

  it('clears the mark on undo, and refuses an undo of an unmarked row', async () => {
    const world = await build();
    const refused = await mark(world, FEEDBACK, 'key-0', { undo: true });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('feedback_not_handled');

    await mark(world, FEEDBACK, 'key-1');
    const undone = await mark(world, FEEDBACK, 'key-2', { undo: true });
    expect(undone.statusCode).toBe(200);
    expect(undone.json()).toEqual({ feedback_id: FEEDBACK, handled: false, performed: true });
    expect(world.handled).toBe(false);
    expect(world.marks.map((entry) => entry.undo)).toEqual([false, true]);

    // A refused request released its key: the same request again is judged again, never answered
    // as a replay of something that was performed.
    const again = await mark(world, FEEDBACK, 'key-0', { undo: true });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('feedback_not_handled');
  });

  it('refuses an unknown body key (strict boundary)', async () => {
    const world = await build();
    const response = await mark(world, FEEDBACK, 'key-1', { undo: true, note: 'x' });
    expect(response.statusCode).toBe(400);
    expect(world.marks).toEqual([]);
  });
});
