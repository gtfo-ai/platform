/**
 * Personal notifications against a real PostgreSQL 18 (S-31.5, TD-039 decision 5) — the
 * `PostgresPersonalNotificationStore` over migration 0125's tables, the decision over the production
 * task store's ownership read, and the recovery row's whole life.
 *
 * - **The decision is idempotent on the table's unique key**: a second decision of one cause inserts
 *   nothing and answers no id; a retired channel and a class turned off write no row; a task nobody
 *   owns writes none.
 * - **An ending is conditional on `pending`** and writes `finished_at` (the table's shape check).
 * - **A process that dies between the commit and the enqueue loses no row**: the decision commits
 *   with no wake-up enqueued, the recovery row re-enqueues it once ten minutes later and stamps
 *   `recovery_attempted_at`, does nothing while the attempt is younger than ten minutes, then ends
 *   the row `failed: stranded`, and finds it no more.
 * - **The recipient rule** the duty asks: a verified email, a linked or unreachable address.
 */
import type { Jobs, Transaction, UnitOfWork } from '@platform/application';
import { decidePersonalNotifications, recoverPersonalNotifications } from '@platform/application';
import type { Id, IsoDateTime } from '@platform/contracts';
import { SHIPPED_TEMPLATES } from '@platform/domain';
import { notify, pipeline as pipelineAdapters } from '@platform/infrastructure';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, type MigratedDatabase } from '../support/migrated.js';
import { createTestClient, type TestClient } from '../support/postgres.js';

let database: MigratedDatabase;
let client: TestClient;
let taskId: Id;
let ownedTaskId: Id;
let owner: Id;
let unverified: Id;
let channel: Id;
let retired: Id;

const store = notify.createPostgresPersonalNotificationStore();
const tasks = pipelineAdapters.createPostgresPipelineStore({ templates: SHIPPED_TEMPLATES }).tasks;
const NOW = '2026-06-05T16:00:00.000Z';
const at = (minutes: number): IsoDateTime =>
  new Date(Date.parse(NOW) + minutes * 60_000).toISOString() as IsoDateTime;

const tx = (): Transaction => ({ adapter: 'postgres', client }) as unknown as Transaction;
/** Every write commits at once on the one connection: a process that dies right after loses nothing. */
const unitOfWork = {
  transaction: async <T>(work: (scope: { tx: Transaction }) => Promise<T>): Promise<T> =>
    work({ tx: tx() }),
} as unknown as UnitOfWork;
let sequence = 0;
const ids = { next: () => crypto.randomUUID() as Id };

const decide = (input: { taskId: Id; causeKey: string; createdAt: IsoDateTime }) =>
  decidePersonalNotifications(
    { personal: { store }, store: { tasks }, ids, clock: { now: () => input.createdAt } },
    tx(),
    {
      taskId: input.taskId,
      notificationClass: 'escalation',
      causeKey: input.causeKey,
      actorUserId: null,
    },
  );

beforeAll(async () => {
  database = await createMigratedDatabase('personal_notifications');
  client = createTestClient(database.connectionString);
  await client.connect();
  const org = await client.query<{ id: string }>(
    "insert into organizations (name) values ('personal') returning id",
  );
  const orgId = org.rows[0]?.id;
  const project = await client.query<{ id: string }>(
    `insert into projects (org_id, key, name, repo_url)
     values ($1, 'api', 'API', 'https://git.example.test/acme/api.git') returning id`,
    [orgId],
  );
  const users = await client.query<{ id: string }>(
    `insert into users (email, name, email_verified) values
       ('owner@example.invalid', 'Fake Owner', true),
       ('unverified@example.invalid', 'Fake Unverified', false)
     returning id`,
  );
  owner = users.rows[0]?.id as Id;
  unverified = users.rows[1]?.id as Id;
  const insertTask = async (key: string, ownerId: Id | null) => {
    const row = await client.query<{ id: string }>(
      `insert into tasks (project_id, ticket_provider, ticket_key, ticket_url, template, mode, state,
                          owner_user_id, owner_source)
       values ($1, 'fake-jira', $2, 'https://tickets.example.test/browse/' || $2, 'feature',
               'normal', 'needs_human', $3, $4) returning id`,
      [project.rows[0]?.id, key, ownerId, ownerId === null ? null : 'platform'],
    );
    return row.rows[0]?.id as Id;
  };
  taskId = await insertTask('ACME-1', null);
  ownedTaskId = await insertTask('ACME-2', owner);
  const channels = await client.query<{ id: string }>(
    `insert into integrations (org_id, type, provider, name, config, retired_at) values
       ($1, 'notification'::integration_type, 'fake-notification', 'fake-notification',
        '{"host":"mail.example.test"}'::jsonb, null),
       ($1, 'notification'::integration_type, 'other-channel', 'other-channel', '{}'::jsonb, now())
     returning id`,
    [orgId],
  );
  channel = channels.rows[0]?.id as Id;
  retired = channels.rows[1]?.id as Id;
}, 120_000);

afterAll(async () => {
  await client?.end();
  await database?.drop();
});

describe('PostgresPersonalNotificationStore and the decision (S-31.5)', () => {
  it('lists the live channels only', async () => {
    expect(await store.liveChannels(tx())).toEqual([
      { id: channel, provider: 'fake-notification' },
    ]);
    expect(await store.channelProvider(tx(), retired)).toBeNull();
    expect(await store.channelProvider(tx(), channel)).toBe('fake-notification');
  });

  it('writes nothing for a task nobody owns', async () => {
    expect(await decide({ taskId, causeKey: 'event:1', createdAt: at(0) })).toEqual([]);
  });

  it('decides one row per live channel, once per cause, and none for a class turned off', async () => {
    const first = await decide({ taskId: ownedTaskId, causeKey: 'event:2', createdAt: at(0) });
    expect(first).toHaveLength(1);
    // The redelivery: the unique key answers no id, so nothing would be enqueued twice.
    expect(await decide({ taskId: ownedTaskId, causeKey: 'event:2', createdAt: at(0) })).toEqual(
      [],
    );
    const row = await store.load(tx(), first[0] as Id);
    expect(row).toMatchObject({
      userId: owner,
      channelId: channel,
      taskId: ownedTaskId,
      notificationClass: 'escalation',
      causeKey: 'event:2',
      status: 'pending',
      reason: null,
      heldUntil: null,
      recoveryAttemptedAt: null,
    });
    await client.query(
      `insert into notification_preferences (user_id, class, provider, enabled)
       values ($1, 'escalation', 'fake-notification', false)`,
      [owner],
    );
    expect(await decide({ taskId: ownedTaskId, causeKey: 'event:3', createdAt: at(0) })).toEqual(
      [],
    );
    await client.query('delete from notification_preferences where user_id = $1', [owner]);
    // The ending is conditional on `pending`, and writes `finished_at`.
    expect(
      await store.finish(tx(), {
        id: first[0] as Id,
        status: 'delivered',
        reason: null,
        at: at(1),
      }),
    ).toBe(true);
    expect(
      await store.finish(tx(), {
        id: first[0] as Id,
        status: 'failed',
        reason: 'stranded',
        at: at(2),
      }),
    ).toBe(false);
    const ended = await client.query<{ status: string; finished_at: Date }>(
      'select status, finished_at from personal_notifications where id = $1',
      [first[0]],
    );
    expect(ended.rows[0]?.status).toBe('delivered');
    expect(ended.rows[0]?.finished_at.toISOString()).toBe(at(1));
  });

  it('answers where a person is reached, by kind', async () => {
    expect(
      await store.recipient(tx(), { userId: owner, channelId: channel, kind: 'email' }),
    ).toEqual({
      kind: 'address',
      address: 'owner@example.invalid',
    });
    expect(
      await store.recipient(tx(), { userId: unverified, channelId: channel, kind: 'email' }),
    ).toEqual({ kind: 'skip', reason: 'email_unverified' });
    expect(
      await store.recipient(tx(), { userId: owner, channelId: channel, kind: 'chat_id' }),
    ).toEqual({ kind: 'skip', reason: 'no_address' });
    await client.query(
      "insert into notification_addresses (user_id, channel_id, address) values ($1, $2, '4242')",
      [owner, channel],
    );
    expect(
      await store.recipient(tx(), { userId: owner, channelId: channel, kind: 'chat_id' }),
    ).toEqual({ kind: 'address', address: '4242' });
    await store.markUnreachable(tx(), { userId: owner, channelId: channel, at: at(0) });
    expect(
      await store.recipient(tx(), { userId: owner, channelId: channel, kind: 'chat_id' }),
    ).toEqual({ kind: 'skip', reason: 'unreachable' });
    expect(
      await store.recipient(tx(), { userId: owner, channelId: channel, kind: 'user_id' }),
    ).toEqual({ kind: 'skip', reason: 'no_address' });
  });

  it('recovers a row whose process died between the commit and the enqueue: once, then stranded', async () => {
    // The decision commits; the process dies before its enqueue — nothing is enqueued.
    const [id] = await decide({ taskId: ownedTaskId, causeKey: 'event:99', createdAt: at(100) });
    expect(id).toBeDefined();
    const enqueued: unknown[] = [];
    const jobs = {
      enqueue: async (request: unknown) => {
        enqueued.push(request);
        sequence += 1;
        return `job-${String(sequence)}`;
      },
    } as unknown as Jobs;
    const recover = (minutes: number) =>
      recoverPersonalNotifications(
        { unitOfWork, jobs },
        { store },
        { now: at(minutes), limit: 50 },
      );

    expect(await recover(109)).toEqual({ found: 0, reEnqueued: 0, ended: 0 });
    expect(await recover(111)).toEqual({ found: 1, reEnqueued: 1, ended: 0 });
    expect(enqueued).toEqual([
      {
        queue: 'pipeline.outbound',
        data: { duty: 'notify_personal', notification_id: id, task_id: ownedTaskId },
      },
    ]);
    expect((await store.load(tx(), id as Id))?.recoveryAttemptedAt).toBe(at(111));
    // The re-enqueued wake-up is lost too. Inside its own ten minutes it is left alone…
    expect(await recover(120)).toEqual({ found: 0, reEnqueued: 0, ended: 0 });
    // …and past them the row ends `failed: stranded`, once.
    expect(await recover(122)).toEqual({ found: 1, reEnqueued: 0, ended: 1 });
    const row = await client.query<{ status: string; reason: string; finished_at: Date | null }>(
      'select status, reason, finished_at from personal_notifications where id = $1',
      [id],
    );
    expect(row.rows[0]).toMatchObject({ status: 'failed', reason: 'stranded' });
    expect(row.rows[0]?.finished_at?.toISOString()).toBe(at(122));
    expect(await recover(140)).toEqual({ found: 0, reEnqueued: 0, ended: 0 });
    expect(enqueued).toHaveLength(1);
  });

  it('measures a held row from its held_until, not its creation', async () => {
    const [id] = await decide({ taskId: ownedTaskId, causeKey: 'event:100', createdAt: at(200) });
    await client.query('update personal_notifications set held_until = $2 where id = $1', [
      id,
      at(300),
    ]);
    expect(await store.stranded(tx(), { dueBefore: at(250), limit: 50 })).toEqual([]);
    expect(await store.stranded(tx(), { dueBefore: at(301), limit: 50 })).toEqual([
      { id, taskId: ownedTaskId, heldUntil: at(300), recoveryAttemptedAt: null },
    ]);
    expect(await store.markRecoveryAttempt(tx(), { id: id as Id, at: at(311) })).toBe(true);
    expect(await store.markRecoveryAttempt(tx(), { id: id as Id, at: at(312) })).toBe(false);
  });
});
