/**
 * **A person is told about their own task** (S-31.5, BD-036, TD-039 decision 5, M31) — through a
 * composed instance and the fake Claude.
 *
 * Everything from the event in is production code: the `notify.personal` handler at 220, the
 * `personal_notifications` row, the `notify_personal` duty on `pipeline.outbound`, the channel
 * opened from its `integrations` row with its credentials decrypted from `secrets` under the
 * instance's `APP_SECRET_KEY`, the strict config parse, and the send through
 * `IntegrationActionExecutor`. Only the far side of the channel — the fake notification provider's
 * delivered log — is a double.
 *
 * - **An escalation of A's task reaches A once and B never.** A owns the task because the ticket is
 *   assigned to A's linked tracker account (S-26.1's intake sync); B is another verified user.
 * - **A task of A's that enters QA reaches A as `qa_waiting`, with A's only worker narrowed away
 *   from the project** (BD-035's 2026-11-30 amendment: owning the task is the grant). Ready for
 *   merge, on a project where a person merges, reaches A too; **its completion reaches nobody**.
 *
 * The waits bind the last row the platform writes (standing rule 87): the row's ending, written
 * after the provider answered, and for "nobody", the instance quiet — no dispatch and no outbound
 * duty owed — after the counter was first seen to move.
 */
import { randomUUID } from 'node:crypto';
import { secrets as secretAdapters } from '@platform/infrastructure';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_SECRET_KEY,
  GIT_PROJECT,
  inboundEvent,
  type PipelineE2E,
  startPipeline,
  TICKETS_INTEGRATION_ID,
} from '../support/pipeline.js';
import { featureScenarios, TICKETS } from '../support/scenarios.js';

let harness: PipelineE2E | undefined;

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
});

const TICKET_KEY = 'ACME-1';
const A_EMAIL = 'pipeline@example.test';
const B_EMAIL = 'someone-else@example.test';
/** Obviously fake (BD-002), shaped past any provider's token pattern (standing rule 93). */
const CHANNEL_PASSWORD = 'FAKE-s315-channel-password-0000000000';
const CHANNEL_SIGNING_KEY = 'FAKE-s315-channel-signing-key-000000000';

const ticketMatched = (pipeline: PipelineE2E) =>
  inboundEvent('ticket.matched', {
    project_id: pipeline.projectId,
    ticket: {
      provider: 'fake-task-management',
      key: TICKET_KEY,
      url: `https://tickets.example.test/browse/${TICKET_KEY}`,
    },
    rule: 'label:agentic',
    priority: 'High',
    issue_type: 'Story',
    epic: null,
    links: [],
  });

/**
 * The organisation's personal channel, as S-31.1's door stores one: an `integrations` row of type
 * `notification`, `name` = its provider, each credential sealed under the instance's key.
 */
const seedChannel = async (pipeline: PipelineE2E): Promise<string> => {
  const key = secretAdapters.deriveSecretKey(APP_SECRET_KEY);
  const secretIds: string[] = [];
  for (const [field, value] of Object.entries({
    password: CHANNEL_PASSWORD,
    signing_key: CHANNEL_SIGNING_KEY,
  })) {
    const secretId = randomUUID();
    await pipeline.query('insert into secrets (id, ciphertext, key_id) values ($1, $2, $3)', [
      secretId,
      secretAdapters.sealSecret(key, secretAdapters.secretDocument(field, value), secretId),
      key.keyId,
    ]);
    secretIds.push(secretId);
  }
  const [row] = await pipeline.query<{ id: string }>(
    `insert into integrations (org_id, type, provider, name, config, secret_ids)
     select org_id, 'notification'::integration_type, 'fake-notification', 'fake-notification',
            '{"host":"mail.example.test"}'::jsonb, $2::uuid[]
       from projects where id = $1
     returning id`,
    [pipeline.projectId, secretIds],
  );
  return row?.id as string;
};

/**
 * A owns the task: the ticket is assigned to A's tracker account, linked to A (the seeded operator,
 * a member), whose address is verified. B is another verified user who owns nothing.
 */
const seedPeople = async (pipeline: PipelineE2E): Promise<string> => {
  await pipeline.query(
    `insert into user_identities (provider, external_id, user_id, display_name)
     values ('fake-task-management', 'acct-a', $1, 'A')`,
    [pipeline.userId],
  );
  await pipeline.query('update users set email_verified = true where id = $1', [pipeline.userId]);
  const [other] = await pipeline.query<{ id: string }>(
    `insert into users (email, name, email_verified) values ($1, 'B', true) returning id`,
    [B_EMAIL],
  );
  return other?.id as string;
};

interface PersonalRow extends Record<string, unknown> {
  user_id: string;
  class: string;
  status: string;
  reason: string | null;
}

const personalRows = (pipeline: PipelineE2E) =>
  pipeline.query<PersonalRow>(
    'select user_id, class, status, reason from personal_notifications order by created_at, id',
  );

/** Nothing the pipeline decided is still owed: no dispatch, no outbound duty queued or running. */
const quiet = (pipeline: PipelineE2E) =>
  pipeline.waitFor('no dispatch and no outbound duty owed', async () => {
    const rows = await pipeline.query<{ owed: number }>(
      `select ((select count(*) from event_dispatch where dead_lettered_at is null)
             + (select count(*) from pgboss.job
                 where name = 'pipeline.outbound' and state in ('created', 'retry', 'active'))
             )::int as owed`,
    );
    return rows[0]?.owed === 0;
  });

const nudgeWindow = (pipeline: PipelineE2E) =>
  pipeline.query(
    `update pgboss.job set start_after = now()
      where name = 'mr.comment.debounce' and state = 'created'`,
  );

describe('personal notifications through a composed instance (S-31.5)', () => {
  it('tells the owner of an escalated task once, on the channel, and nobody else', async () => {
    const pipeline = await startPipeline({
      scenarios: featureScenarios,
      label: 'personal-escalation',
      tickets: [{ ...(TICKETS[0] as (typeof TICKETS)[number]), assignee: 'acct-a' }],
      // A red pipeline on a head nobody moves: the second identical failure escalates (TD-040).
      ciStatus: 'failed',
      config: { version: 1 },
    });
    harness = pipeline;
    const someoneElse = await seedPeople(pipeline);
    await seedChannel(pipeline);

    await pipeline.publish([ticketMatched(pipeline)]);
    await pipeline.settle('needs_human', (task) => task.state === 'needs_human');
    await pipeline.waitFor('the escalation’s row ended', async () =>
      (await personalRows(pipeline)).some(
        (row) => row.class === 'escalation' && row.status !== 'pending',
      ),
    );
    await quiet(pipeline);

    const [owner] = await pipeline.query<{ owner_user_id: string | null }>(
      'select owner_user_id from tasks where project_id = $1',
      [pipeline.projectId],
    );
    expect(owner?.owner_user_id).toBe(pipeline.userId);
    const rows = await personalRows(pipeline);
    expect(rows).toEqual([
      { user_id: pipeline.userId, class: 'escalation', status: 'delivered', reason: null },
    ]);
    expect(rows.some((row) => row.user_id === someoneElse)).toBe(false);
    // Once, to A, as the platform's plain text — and never to B.
    expect(pipeline.personalSent.map((message) => message.recipient)).toEqual([A_EMAIL]);
    const [message] = pipeline.personalSent;
    expect(message?.subject).toBe(`${TICKET_KEY} needs you`);
    expect(message?.text).toContain(`/tasks/${(await pipeline.task()).id}`);
    for (const secret of [CHANNEL_PASSWORD, CHANNEL_SIGNING_KEY]) {
      expect(message?.text).not.toContain(secret);
    }
    // Through the executor: one audited send, on the channel's own row.
    const sends = (await pipeline.auditRows()).filter((row) => row.action === 'send_notification');
    expect(sends).toHaveLength(1);
    expect(sends[0]?.status).toBe('ok');
  }, 300_000);

  it('tells the owner their task waits for QA even with their worker narrowed away, and its completion tells nobody', async () => {
    const PICK_UP = 'Ready for the agent';
    const LIFECYCLE = {
      in_progress: 'Doing',
      in_review: 'Waiting for review',
      qa: 'Testing',
      take_assigned_tickets: false,
    } as const;
    const QA_PASSED = 'Accepted';
    const pipeline = await startPipeline({
      scenarios: featureScenarios,
      label: 'personal-qa',
      tickets: [
        { ...(TICKETS[0] as (typeof TICKETS)[number]), status: PICK_UP, assignee: 'acct-a' },
      ],
      ticketStatuses: [
        PICK_UP,
        LIFECYCLE.in_progress,
        LIFECYCLE.in_review,
        LIFECYCLE.qa,
        QA_PASSED,
      ],
      config: { version: 1 },
    });
    harness = pipeline;
    const someoneElse = await seedPeople(pipeline);
    await seedChannel(pipeline);
    await pipeline.query(
      'update bindings set config = $3::jsonb where project_id = $1 and integration_id = $2',
      [
        pipeline.projectId,
        TICKETS_INTEGRATION_ID,
        JSON.stringify({ pickup_status: PICK_UP, lifecycle: LIFECYCLE }),
      ],
    );
    // A's only machine claims another project: BD-035 narrows what A browses to that project.
    const [elsewhere] = await pipeline.query<{ id: string }>(
      `insert into projects (org_id, key, name, repo_url)
       select org_id, 'other', 'Other', 'https://git.example.test/acme/other.git'
         from projects where id = $1
       returning id`,
      [pipeline.projectId],
    );
    await pipeline.query(
      `insert into workers (id, user_id, name, credential_hash, claim_project_ids)
       values (gen_random_uuid(), $1, 'a-laptop', $2, $3::uuid[])`,
      [pipeline.userId, 'e2e'.padEnd(64, '0'), [elsewhere?.id]],
    );

    await pipeline.publish([ticketMatched(pipeline)]);
    await pipeline.settle('the qa stage', (task) => task.current_stage === 'qa');
    await pipeline.waitFor('the qa_waiting row ended', async () =>
      (await personalRows(pipeline)).some(
        (row) => row.class === 'qa_waiting' && row.status !== 'pending',
      ),
    );
    expect(await personalRows(pipeline)).toEqual([
      { user_id: pipeline.userId, class: 'qa_waiting', status: 'delivered', reason: null },
    ]);
    expect(pipeline.personalSent.map((message) => message.subject)).toEqual([
      `${TICKET_KEY} is ready for QA`,
    ]);

    // QA passes: the person moves the ticket on from the qa status; the task reaches Ready, where a
    // person merges (the project's default), so A is told that too.
    await pipeline.waitFor('the qa status reached the ticket', async () =>
      Promise.resolve(pipeline.tickets.peek(TICKET_KEY)?.status === LIFECYCLE.qa),
    );
    const hook = await pipeline.deliver(
      pipeline.tickets.emitStatusChanged({
        ticketKey: TICKET_KEY,
        from: LIFECYCLE.qa,
        to: QA_PASSED,
      }),
    );
    expect(hook.status).toBe(202);
    await pipeline.waitFor('QA passed to ready_for_merge', async () => {
      await nudgeWindow(pipeline);
      return (await pipeline.task()).current_stage === 'ready_for_merge';
    });
    await pipeline.waitFor('the ready_to_merge row ended', async () =>
      (await personalRows(pipeline)).some(
        (row) => row.class === 'ready_to_merge' && row.status !== 'pending',
      ),
    );
    const beforeCompletion = (await personalRows(pipeline)).length;
    expect(beforeCompletion).toBe(2);

    // A person merges; the task completes — and nobody is told about it.
    const merged = await pipeline.deliverGit(
      pipeline.git.emitMergeRequestEvent({
        event: 'mr.merged',
        project: GIT_PROJECT,
        iid: pipeline.world.mr.iid,
      }),
    );
    expect(merged.status).toBe(202);
    await pipeline.settle('done', (task) => task.state === 'done');
    await quiet(pipeline);
    const rows = await personalRows(pipeline);
    expect(rows.map((row) => row.class)).toEqual(['qa_waiting', 'ready_to_merge']);
    expect(rows.every((row) => row.user_id === pipeline.userId)).toBe(true);
    expect(rows.some((row) => row.user_id === someoneElse)).toBe(false);
    expect(pipeline.personalSent.map((message) => message.recipient)).toEqual([A_EMAIL, A_EMAIL]);
    expect((await pipeline.events()).some((event) => event.type === 'task.completed')).toBe(true);
  }, 300_000);
});
