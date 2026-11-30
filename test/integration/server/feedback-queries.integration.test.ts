/**
 * **S-32.2 acceptance 3–4 on a real PostgreSQL** (TD-041 item 4): the maintainers' feedback list and
 * its handled mark, through the **real** route module over the **real** statements and the real
 * `visibleProjects` — so what is asserted is the SQL's filter, not a fake's.
 *
 * The people, one per row of the rule:
 *
 * | who | organisation role | narrowed by (BD-035) | reads |
 * |---|---|---|---|
 * | a member | `member` | nothing | nothing — every project visible, maintainer of none |
 * | a project maintainer | `member` | a `maintainer` membership in B | B |
 * | a narrowed organisation maintainer | `maintainer` | a worker scoped to A | A |
 * | an admin | `admin` | — | A and B |
 *
 * `unhandled_total` is asserted beside every list, so the count is shown to use the same filter.
 * A hidden and a missing `?project_id=` — and a hidden and a missing feedback id on the mark — are
 * compared byte for byte.
 */
import { createRequire } from 'node:module';
import type { UserRole } from '@platform/contracts';
import { db } from '@platform/infrastructure';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createVisibleProjects } from '../../../apps/server/src/auth/visibility.js';
import { toApiError } from '../../../apps/server/src/errors.js';
import {
  findFeedbackProjectId,
  listOrgFeedback,
  setFeedbackHandled,
} from '../../../apps/server/src/queries/feedback-queries.js';
import {
  claimCommandAttempt,
  releaseCommandAttempt,
} from '../../../apps/server/src/queries/idempotency-queries.js';
import {
  findProjectRole,
  projectExists,
} from '../../../apps/server/src/queries/identity-queries.js';
import { readVisibilitySources } from '../../../apps/server/src/queries/project-visibility-queries.js';
import { registerFeedbackRoutes } from '../../../apps/server/src/routes/feedback.js';
import { createMigratedDatabase, type MigratedDatabase } from '../support/migrated.js';
import { createTestPool } from '../support/postgres.js';

const MISSING = '00000000-0000-4000-8000-00000000dead';

// `fastify` is a dependency of `apps/server`, not of the test tree: resolved from there, as
// `notification-channels.integration.test.ts` does.
const fromServer = createRequire(new URL('../../../apps/server/package.json', import.meta.url));
type FastifyInstance = Parameters<typeof registerFeedbackRoutes>[0];
const fastify = fromServer('fastify') as () => FastifyInstance;
const { serializerCompiler, validatorCompiler } = fromServer('fastify-type-provider-zod') as {
  // biome-ignore lint/suspicious/noExplicitAny: the compilers' own types live in apps/server's graph.
  readonly serializerCompiler: any;
  // biome-ignore lint/suspicious/noExplicitAny: as above.
  readonly validatorCompiler: any;
};

let database: MigratedDatabase;
let pool: pg.Pool;
let app: FastifyInstance;
let drizzled: ReturnType<typeof drizzle<typeof db.schema>>;
/** Who the next request is made as. */
let caller: { userId: string; role: UserRole } | null = null;
const projects = { a: '', b: '', c: '' };
const feedbackIds = { a1: '', a2: '', b1: '', c1: '' };
const people = {
  member: '',
  projectMaintainer: '',
  projectMember: '',
  narrowedMaintainer: '',
  admin: '',
};
let counter = 0;

const one = async <R extends Record<string, unknown>>(text: string, values: unknown[]) =>
  (await pool.query<R>(text, values)).rows[0] as R;

const user = async (role: UserRole): Promise<string> => {
  counter += 1;
  return (
    await one<{ id: string }>(
      'insert into users (email, name, role) values ($1, $2, $3) returning id',
      [`fb${counter}@example.test`, `Person ${counter}`, role],
    )
  ).id;
};

const seedFeedback = async (projectId: string, text: string, minutesAgo: number) => {
  counter += 1;
  const task = await one<{ id: string }>(
    `insert into tasks (project_id, ticket_provider, ticket_key, ticket_url, template)
     values ($1, 'fake-jira', $2, 'https://jira.example.test/x', 'feature') returning id`,
    [projectId, `FB-${counter}`],
  );
  return (
    await one<{ id: string }>(
      `insert into feedback (id, project_id, task_id, event_position, scope, text, author_user_id,
                             source_channel, created_at, rating)
       values (gen_random_uuid(), $1, $2, $3, 'task', $4, $5, 'ui',
               now() - make_interval(mins => $6::int), 1)
       returning id`,
      [projectId, task.id, counter, text, people.member, minutesAgo],
    )
  ).id;
};

beforeAll(async () => {
  database = await createMigratedDatabase('feedback-queries');
  pool = createTestPool(database.connectionString, { max: 4 });
  drizzled = drizzle(pool, { schema: db.schema });
  const org = await one<{ id: string }>(
    "insert into organizations (name) values ('feedback') returning id",
    [],
  );
  for (const key of ['a', 'b', 'c'] as const) {
    projects[key] = (
      await one<{ id: string }>(
        `insert into projects (org_id, key, name, repo_url)
         values ($1, $2, $2, 'https://git.example.test/acme/' || $2 || '.git') returning id`,
        [org.id, `fb_${key}`],
      )
    ).id;
  }
  people.member = await user('member');
  people.projectMaintainer = await user('member');
  await pool.query(
    "insert into project_members (project_id, user_id, role) values ($1, $2, 'maintainer')",
    [projects.b, people.projectMaintainer],
  );
  people.narrowedMaintainer = await user('maintainer');
  await pool.query(
    `insert into workers (id, user_id, name, credential_hash, claim_project_ids)
     values (gen_random_uuid(), $1, 'laptop', $2, $3::uuid[])`,
    [people.narrowedMaintainer, 'f'.repeat(64), [projects.a]],
  );
  people.admin = await user('admin');
  // An org `member` whose membership in B is `member`: B is visible, the role there is not enough.
  people.projectMember = await user('member');
  await pool.query(
    "insert into project_members (project_id, user_id, role) values ($1, $2, 'member')",
    [projects.b, people.projectMember],
  );

  feedbackIds.a1 = await seedFeedback(projects.a, 'A, the older one.', 30);
  feedbackIds.a2 = await seedFeedback(projects.a, 'A, the newer one.', 10);
  feedbackIds.b1 = await seedFeedback(projects.b, 'B, the only one.', 20);
  feedbackIds.c1 = await seedFeedback(projects.c, 'C, handled already.', 5);
  await pool.query(
    'update feedback set handled_at = now(), handled_by_user_id = $2 where id = $1',
    [feedbackIds.c1, people.admin],
  );

  app = fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(async (error: unknown, _request, reply) => {
    const mapped = toApiError(error, 'test-request');
    return reply.status(mapped.statusCode).send(mapped.body);
  });
  app.addHook('onRequest', async (request) => {
    if (caller !== null) {
      request.actor = {
        userId: caller.userId,
        email: 'someone@example.test',
        name: 'Someone',
        role: caller.role,
        sessionId: 'session-1',
      };
    }
  });
  await registerFeedbackRoutes(app, {
    queries: {
      projectRole: async (projectId, userId) => findProjectRole(drizzled, projectId, userId),
      visibleProjects: createVisibleProjects(async (userId) =>
        readVisibilitySources(drizzled, userId),
      ),
      feedbackProjectId: async (id) => findFeedbackProjectId(drizzled, id),
      projectExists: async (id) => projectExists(drizzled, id),
      list: async (input) => listOrgFeedback(drizzled, input),
      setHandled: async (input) => setFeedbackHandled(drizzled, input),
      claimAttempt: async (query) => claimCommandAttempt(drizzled, query),
      releaseAttempt: async (query) => releaseCommandAttempt(drizzled, query),
    },
  });
}, 120_000);

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await database?.drop();
});

const as = (userId: string, role: UserRole) => {
  caller = { userId, role };
};

const list = async (query = '') => {
  const response = await app.inject({ method: 'GET', url: `/api/org/feedback${query}` });
  expect(response.statusCode, response.body).toBe(200);
  const body = response.json() as {
    items: { id: string; text: string; project_key: string; author_name: string | null }[];
    unhandled_total: number;
    covers_projects: boolean;
    next_cursor: string | null;
  };
  return body;
};

describe('GET /api/org/feedback — visibility × the effective role, in SQL', () => {
  it('a member who maintains nothing reads nothing, counts nothing and is told so', async () => {
    as(people.member, 'member');
    const page = await list('?state=all');
    expect(page.items).toEqual([]);
    expect(page.unhandled_total).toBe(0);
    expect(page.covers_projects).toBe(false);
  });

  it('a project maintainer reads that project alone, and its count alone', async () => {
    as(people.projectMaintainer, 'member');
    const page = await list();
    expect(page.items.map((item) => item.id)).toEqual([feedbackIds.b1]);
    expect(page.items[0]?.project_key).toBe('fb_b');
    expect(page.items[0]?.author_name).toBe('Person 1');
    expect(page.unhandled_total).toBe(1);
    expect(page.covers_projects).toBe(true);
  });

  it('a member whose membership in a project is `member` reads nothing of it', async () => {
    as(people.projectMember, 'member');
    const page = await list('?state=all');
    expect(page.items).toEqual([]);
    expect(page.unhandled_total).toBe(0);
    expect(page.covers_projects).toBe(false);
  });

  it('a visible project_id where the caller is below maintainer answers 200 with no rows', async () => {
    as(people.projectMember, 'member');
    const page = await list(`?state=all&project_id=${projects.b}`);
    expect(page.items).toEqual([]);
    expect(page.unhandled_total).toBe(0);
  });

  it('an organisation maintainer narrowed by BD-035 reads only the visible project', async () => {
    as(people.narrowedMaintainer, 'maintainer');
    const page = await list();
    expect(page.items.map((item) => item.id)).toEqual([feedbackIds.a2, feedbackIds.a1]);
    expect(page.unhandled_total).toBe(2);
  });

  it('an admin reads every project, newest first; `unhandled` leaves the handled row out', async () => {
    as(people.admin, 'admin');
    const unhandled = await list();
    expect(unhandled.items.map((item) => item.id)).toEqual([
      feedbackIds.a2,
      feedbackIds.b1,
      feedbackIds.a1,
    ]);
    expect(unhandled.unhandled_total).toBe(3);
    const all = await list('?state=all');
    expect(all.items.map((item) => item.id)).toEqual([
      feedbackIds.c1,
      feedbackIds.a2,
      feedbackIds.b1,
      feedbackIds.a1,
    ]);
    expect(all.unhandled_total).toBe(3);
  });

  it('pages with its own cursor, at the microsecond, without skipping or repeating a row', async () => {
    const reader = {
      userId: people.admin,
      orgRoleMayRead: true,
      memberRolesThatMayRead: ['maintainer', 'admin'],
      visible: null,
    };
    const seen: string[] = [];
    let cursor: { createdAt: string; id: string } | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await listOrgFeedback(drizzled, {
        reader,
        state: 'all',
        projectId: null,
        cursor,
        limit: 1,
      });
      seen.push(...page.items.map((item) => item.id));
      expect(page.unhandledTotal).toBe(3);
      cursor = page.nextCursor;
      if (cursor === null) {
        break;
      }
      // The database's own rendering, six fractional digits — never a parsed `Date`.
      expect(cursor.createdAt).toMatch(/\.\d{6}Z$/);
    }
    expect(seen).toEqual([feedbackIds.c1, feedbackIds.a2, feedbackIds.b1, feedbackIds.a1]);
  });

  it('answers a hidden and a missing project_id with byte-identical 404 bodies', async () => {
    as(people.narrowedMaintainer, 'maintainer');
    const hidden = await app.inject({
      method: 'GET',
      url: `/api/org/feedback?project_id=${projects.b}`,
    });
    const missing = await app.inject({
      method: 'GET',
      url: `/api/org/feedback?project_id=${MISSING}`,
    });
    expect(hidden.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(hidden.body.replaceAll(projects.b, '<id>')).toBe(
      missing.body.replaceAll(MISSING, '<id>'),
    );
  });
});

describe('POST /api/feedback/:feedback_id/handled — the mark and its audit row, together', () => {
  const mark = (id: string, key: string, body: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: `/api/feedback/${id}/handled`,
      headers: { 'idempotency-key': key },
      payload: body,
    });

  const auditRows = async (id: string) =>
    (
      await pool.query<{ action: string; params: Record<string, unknown>; task_id: string }>(
        "select action, params, task_id from human_actions where params->>'feedback_id' = $1 order by created_at",
        [id],
      )
    ).rows;

  it('answers a hidden and a missing feedback id with byte-identical 404 bodies', async () => {
    as(people.narrowedMaintainer, 'maintainer');
    const hidden = await mark(feedbackIds.b1, 'hidden-1');
    const missing = await mark(MISSING, 'missing-1');
    expect(hidden.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(hidden.body.replaceAll(feedbackIds.b1, '<id>')).toBe(
      missing.body.replaceAll(MISSING, '<id>'),
    );
    expect(await auditRows(feedbackIds.b1)).toEqual([]);
  });

  it('refuses a `member` membership in the row’s project with 403', async () => {
    as(people.projectMember, 'member');
    const response = await mark(feedbackIds.b1, 'project-member-1');
    expect(response.statusCode).toBe(403);
    expect(await auditRows(feedbackIds.b1)).toEqual([]);
  });

  it('refuses a visible project below maintainer with 403', async () => {
    as(people.member, 'member');
    const response = await mark(feedbackIds.b1, 'member-1');
    expect(response.statusCode).toBe(403);
  });

  it('marks once with one human_actions row; a replay adds none; a second mark is 409; undo clears', async () => {
    as(people.projectMaintainer, 'member');
    const first = await mark(feedbackIds.b1, 'mark-1');
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({ feedback_id: feedbackIds.b1, handled: true, performed: true });
    const row = await one<{ handled_at: Date | null; handled_by_user_id: string | null }>(
      'select handled_at, handled_by_user_id from feedback where id = $1',
      [feedbackIds.b1],
    );
    expect(row.handled_at).not.toBeNull();
    expect(row.handled_by_user_id).toBe(people.projectMaintainer);
    const audit = await auditRows(feedbackIds.b1);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.action).toBe('feedback.handled');
    expect(audit[0]?.params).toMatchObject({ project_id: projects.b, undo: false });

    const replay = await mark(feedbackIds.b1, 'mark-1');
    expect(replay.json()).toEqual({ feedback_id: feedbackIds.b1, handled: true, performed: false });
    expect(await auditRows(feedbackIds.b1)).toHaveLength(1);

    const second = await mark(feedbackIds.b1, 'mark-2');
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('feedback_already_handled');
    expect(await auditRows(feedbackIds.b1)).toHaveLength(1);

    // The count follows the mark: B has nothing unhandled now.
    expect((await list()).unhandled_total).toBe(0);

    const undo = await mark(feedbackIds.b1, 'undo-1', { undo: true });
    expect(undo.json()).toEqual({ feedback_id: feedbackIds.b1, handled: false, performed: true });
    const cleared = await one<{ handled_at: Date | null; handled_by_user_id: string | null }>(
      'select handled_at, handled_by_user_id from feedback where id = $1',
      [feedbackIds.b1],
    );
    expect(cleared).toEqual({ handled_at: null, handled_by_user_id: null });
    expect(await auditRows(feedbackIds.b1)).toHaveLength(2);
    expect((await list()).unhandled_total).toBe(1);
  });
});
