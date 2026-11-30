/**
 * **S-32.2 acceptance 2 on a real PostgreSQL** (TD-041 item 2): the projector writes one `feedback`
 * row per `feedback.received`, a redelivery writes nothing, and the start-up backfill writes the
 * events no build read — two pre-existing events at a worker start, then nothing at a second start.
 *
 * Also held here, because only a database has foreign keys: an old event whose project is gone
 * writes nothing (rather than stopping the pass on every start), and a second write of a record
 * never resets the handled mark a person set.
 */
import { backfillFeedback, EventBus, feedbackHandlers } from '@platform/application';
import type { DomainEvent } from '@platform/contracts';
import { domainEventSchemasByType } from '@platform/contracts';
import { eventing, feedback } from '@platform/infrastructure';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, type MigratedDatabase } from '../support/migrated.js';
import { createTestPool } from '../support/postgres.js';

const APP_ROLE = 'platform_app';

describe('the feedback projection (PostgreSQL)', () => {
  let database: MigratedDatabase;
  let pool: pg.Pool;
  let unitOfWork: eventing.PostgresUnitOfWork;
  let store: eventing.PostgresEventStore;
  let orgId: string;
  let authorId: string;

  beforeAll(async () => {
    database = await createMigratedDatabase('feedback-projection');
    pool = createTestPool(database.connectionString, {
      options: `-c role=${APP_ROLE}`,
      max: 8,
      connectionTimeoutMillis: 5_000,
    });
    unitOfWork = new eventing.PostgresUnitOfWork({ pool });
    store = new eventing.PostgresEventStore(pool);
    const org = await pool.query<{ id: string }>(
      "insert into organizations (name) values ('feedback') returning id",
    );
    orgId = org.rows[0]?.id as string;
    const author = await pool.query<{ id: string }>(
      "insert into users (email, name, role) values ('author@example.test', 'Author', 'member') returning id",
    );
    authorId = author.rows[0]?.id as string;
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await database?.drop();
  });

  const seedTask = async (): Promise<{ projectId: string; taskId: string }> => {
    const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const project = await pool.query<{ id: string }>(
      `insert into projects (org_id, key, name, repo_url)
       values ($1, $2, 'API', 'https://git.example.test/acme/api.git') returning id`,
      [orgId, `fb-${suffix}`],
    );
    const projectId = project.rows[0]?.id as string;
    const task = await pool.query<{ id: string }>(
      `insert into tasks (project_id, ticket_provider, ticket_key, ticket_url, template)
       values ($1, 'fake-jira', $2, 'https://jira.example.test/x', 'feature') returning id`,
      [projectId, `FB-${suffix}`],
    );
    return { projectId, taskId: task.rows[0]?.id as string };
  };

  const received = (
    subject: { projectId: string; taskId: string },
    text: string,
    seq: number,
  ): DomainEvent => {
    const occurredAt = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
    return domainEventSchemasByType['feedback.received'].parse({
      id: crypto.randomUUID(),
      stream_type: 'task',
      stream_id: subject.taskId,
      stream_seq: seq,
      correlation_id: subject.taskId,
      cause_event_id: null,
      actor: { kind: 'user', user_id: authorId },
      occurred_at: occurredAt,
      type: 'feedback.received',
      payload: {
        project_id: subject.projectId,
        task_id: subject.taskId,
        feedback: {
          id: crypto.randomUUID(),
          project_id: subject.projectId,
          task_id: subject.taskId,
          author_user_id: authorId,
          author_identity: null,
          scope: 'task',
          stage: null,
          artifact_id: null,
          text,
          rating: 5,
          source_channel: 'ui',
          created_at: occurredAt,
        },
      },
    }) as DomainEvent;
  };

  const append = async (events: readonly DomainEvent[]) =>
    unitOfWork.transaction(async (scope) => scope.events.append(events));

  const rowsOf = async (projectId: string) =>
    (
      await pool.query<{
        text: string;
        event_position: string;
        author_user_id: string | null;
        handled_at: Date | null;
      }>(
        `select text, event_position::text, author_user_id, handled_at
           from feedback where project_id = $1 order by event_position`,
        [projectId],
      )
    ).rows;

  it('writes one row per event at its log position, and a redelivery writes nothing', async () => {
    const subject = await seedTask();
    const bus = new EventBus({ unitOfWork, retryDelayMs: 0, maxRetryDelayMs: 0 });
    for (const handler of feedbackHandlers({ store: feedback.createPostgresFeedbackStore() })) {
      bus.register(handler);
    }
    const [appended] = await append([received(subject, 'The plan missed a file.', 1)]);
    const stored = appended as NonNullable<typeof appended>;
    expect((await bus.dispatch(stored)).status).toBe('dispatched');

    const rows = await rowsOf(subject.projectId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toBe('The plan missed a file.');
    expect(rows[0]?.event_position).toBe(String(stored.position));
    expect(rows[0]?.author_user_id).toBe(authorId);

    // A redelivery through the projector itself, past the dispatcher's claim: the statement's own
    // `on conflict (id) do nothing` — and a mark a person set survives it.
    await pool.query(
      'update feedback set handled_at = now(), handled_by_user_id = $2 where project_id = $1',
      [subject.projectId, authorId],
    );
    const projector = feedbackHandlers({ store: feedback.createPostgresFeedbackStore() })[0];
    await unitOfWork.transaction(async (scope) =>
      projector?.handle({
        scope,
        event: stored,
        emit: async () => [],
        stop: () => {},
        afterCommit: () => {},
      }),
    );
    const again = await rowsOf(subject.projectId);
    expect(again).toHaveLength(1);
    expect(again[0]?.handled_at).not.toBeNull();
  });

  it('back-fills two pre-existing events at a worker start, and a second start writes nothing', async () => {
    const subject = await seedTask();
    // The build before S-32.2: a bus with nothing for `feedback.received` sweeps the events, so a
    // re-dispatch can never serve a handler registered afterwards.
    const before = new EventBus({ unitOfWork, retryDelayMs: 0, maxRetryDelayMs: 0 });
    for (const stored of await append([
      received(subject, 'First, from before the projection.', 1),
      received(subject, 'Second, from before the projection.', 2),
    ])) {
      expect((await before.dispatch(stored)).status).toBe('dispatched');
    }
    expect(await rowsOf(subject.projectId)).toEqual([]);

    const start = async () =>
      backfillFeedback({
        handlers: feedbackHandlers({ store: feedback.createPostgresFeedbackStore() }),
        eventStore: store,
        unitOfWork,
      });
    const first = await start();
    expect(first?.failures).toEqual([]);
    expect((await rowsOf(subject.projectId)).map((row) => row.text)).toEqual([
      'First, from before the projection.',
      'Second, from before the projection.',
    ]);

    const second = await start();
    expect(second?.failures).toEqual([]);
    expect(second?.applied).toBe(0);
    expect(await rowsOf(subject.projectId)).toHaveLength(2);
  });

  it('writes nothing for an event whose project is gone, and the pass goes on', async () => {
    // A project deleted since its event was appended: no row has these ids (the delete itself is
    // an operator's, and the application role is not who performs it).
    const gone = { projectId: crypto.randomUUID(), taskId: crypto.randomUUID() };
    const kept = await seedTask();
    await append([received(gone, 'About a project since deleted.', 1)]);
    await append([received(kept, 'About a project that remains.', 1)]);

    const report = await backfillFeedback({
      handlers: feedbackHandlers({ store: feedback.createPostgresFeedbackStore() }),
      eventStore: store,
      unitOfWork,
    });
    expect(report?.failures).toEqual([]);
    expect(await rowsOf(gone.projectId)).toEqual([]);
    expect((await rowsOf(kept.projectId)).map((row) => row.text)).toEqual([
      'About a project that remains.',
    ]);
  });
});
