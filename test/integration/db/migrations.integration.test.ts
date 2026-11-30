/**
 * WP-03 acceptance: the Testcontainers migration test.
 *
 * Proves the properties `migrate` promises (TD-019): it applies the schema on an empty database,
 * it is idempotent, it refuses to run when an applied file has been edited, and two of them
 * starting at once serialise on the advisory lock instead of racing.
 */
import {
  JOB_QUEUE_DEFINITIONS,
  JOB_QUEUE_MIGRATIONS,
  PROVIDER_JOB_RETRY,
} from '@platform/application';
import { db } from '@platform/infrastructure';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMigratedDatabase, type MigratedDatabase } from '../support/migrated.js';
import { createTestDatabase, withClient } from '../support/postgres.js';

/** Every table technical/03 specifies, plus the migrator's own two. */
const EXPECTED_TABLES = [
  // WP-06: the two tables Better Auth needs that technical/03 does not name (TD-022,
  // migration 0011). `users` and `sessions` existed already and gained columns.
  'accounts',
  'approvals',
  'artifacts',
  'bindings',
  'blobs',
  'budget_windows',
  'budgets',
  // WP-88, migration 0062: which task a chat thread belongs to — held only in an adapter's
  // per-call memory before, so a threaded reply reached nothing (PROGRESS backlog 195).
  'chat_threads',
  'code_files',
  'code_maps',
  // WP-67 (migration 0053): the `Idempotency-Key` record a command claims before it performs.
  // `human_actions` could not be it: a claim is released when the command is refused, and that
  // table is append-only and already held the duplicates a unique index would refuse.
  'command_idempotency',
  'config_audit',
  'cost_entries',
  'cost_rollup_daily',
  // WP-124, migration 0075: the discovery recorder's recovery mark and ending (backlog 366).
  'discovery_record_recoveries',
  // WP-04: the dispatch queue TD-005's outbox needs (migration 0010).
  'event_dispatch',
  'event_streams',
  'events',
  // WP-156, migration 0087: the expired-last-try recovery's once-per-job-id mark (backlog 421).
  'expired_job_escalations',
  // M32, migration 0126 (TD-041): the projection of `feedback.received` the maintainers' Inbox reads.
  'feedback',
  'handler_executions',
  'human_actions',
  // WP-72, migration 0054: whether any process holds an account's inbound connection now — the
  // question PROGRESS backlog 200 says a binding's configuration cannot answer.
  'held_connection_liveness',
  // WP-35, migration 0030: what an operator asked the history bootstrap for, and one row per
  // mining run of it. product/19 §18's *"batches of ~20 MRs per Sonnet 5 run"* is a set of runs,
  // and nothing in this schema described one.
  'history_bootstrap_batches',
  'history_bootstrap_chunks',
  'human_time_entries',
  // S-26.6, migration 0105: a person's self-service link code (hashed) and what a comment carrying
  // it proved — a link was only ever an admin's statement before.
  'identity_link_codes',
  'identity_link_matches',
  'inbox',
  'integration_actions',
  'integration_idempotency',
  'integrations',
  'job_queue_migrations',
  'kb_chunks',
  'kb_documents',
  'kb_health_reports',
  // WP-57, migration 0041: what the parser refused at the last index run. A refused document is
  // never indexed, so it was in no table and in no health report (PROGRESS backlog 37).
  'kb_index_refusals',
  'kb_index_state',
  'kb_links',
  'kb_proposals',
  // WP-58, migration 0042: Q58's per-project document frequencies, counted at index time so a
  // query term significantly more than half the pages contain can be dropped before the store is asked.
  'kb_term_statistics',
  // WP-48, migration 0036: that a curation of one artifact happened. Without it *"it ran and
  // proposed nothing"* and *"it never ran"* are the same query result (standing rule 18), which is
  // what kept the curation out of the lost-wake-up recovery table.
  'knowledge_curations',
  // WP-80, migration 0057: the non-secret shape of every minted run credential, from which every
  // process compiles a redaction rule for a value only its minter held (TD-012's M5 amendment).
  'minted_credential_shapes',
  // M31, migration 0125 (TD-039): a person's address on a channel with none of its own, the
  // Connect-Telegram tokens (hashed), the class x provider choice and the quiet window.
  'notification_addresses',
  'notification_link_tokens',
  'notification_preferences',
  'notification_quiet_hours',
  'notifications',
  'organizations',
  // M31, migration 0125: one decided personal notification per (user, channel, cause, class).
  'personal_notifications',
  'platform_migrations',
  'platform_table_policy',
  'price_list',
  // WP-278, migration 0097: where a project's agent runs execute (TD-031 decision 8).
  'project_execution_settings',
  'project_members',
  // WP-63 (migration 0050): the last reading of a project's own `.agentic/config.yml` on its
  // default branch — the `repo` layer technical/12's merge names and nothing produced (backlog 44).
  'project_repository_config',
  'projects',
  'questions',
  'readiness_evaluations',
  'redaction_log',
  // WP-85, migration 0060: a human command for a live run on its way to the process holding the
  // run's lease (TD-028 decision 9) — the live-run register it lands in is per process.
  'run_commands',
  'run_context_pack',
  'run_messages',
  'run_model_usage',
  // WP-274, migration 0094: one offer per agent run, claimed by one SQL claim under an epoch
  // (TD-031 decisions 1–2); its per-task index replaces the job singleton for a run's duration.
  'run_offers',
  // WP-275a, migration 0095: the run's planned spec, sealed, cleared at its terminal write.
  'run_plans',
  // WP-282, migration 0098: what a remote run's calls to the core leave behind (TD-031 §§9–10).
  'run_session_lines',
  'run_tool_approvals',
  'run_tool_calls',
  'runs',
  'secrets',
  // WP-278, migration 0097: the processes running the server claimant, renewed on its poll.
  'server_claimants',
  'sessions',
  // WP-34, migration 0029: the set of tickets somebody selected on one day, and what each was
  // compared against. `shadow_reports` is a row per **task** and cannot express a batch, which is
  // what product/19 §13's *"aggregate report per shadow batch"* is about.
  'shadow_batch_tickets',
  'shadow_batches',
  'shadow_reports',
  // WP-41, migration 0034: the two facts whose only record was an event — when a task's merge
  // request merged, and the daily counters of the four metric events nothing read. Everything else
  // the statistics endpoint publishes is read where it already lives.
  'stats_event_daily',
  'stats_task_delivery',
  // WP-59 review round 1 (migration 0043): the merge request a rework let go of, until a duty
  // settles it. After the rework's commit no other row names it (PROGRESS backlog 178).
  'superseded_merge_requests',
  // WP-31 (migration 0024): the ask-the-task thread product/10:57 asks for. `questions` is a
  // *stage's* request for human input (technical/02:24), the opposite direction, so a human's
  // question to the platform had no home anywhere in this schema.
  'task_asks',
  // S-28.2 (migration 0111, M28 ruling R2): the handled ledger — what the platform answered,
  // resolved, or read as not a change request.
  'task_conversation_handled',
  // WP-184 (migration 0091): who performs a group of one task's outbound duties right now — the
  // executor's idempotency record is written after the call, so it cannot make two performers wait.
  'task_duty_leases',
  // S-28.13 (migration 0118): whether the provider would merge a task's merge request now.
  'task_merge_checks',
  // S-28.15 (migration 0119): the platform's merge attempt per task and reviewed head.
  'task_merges',
  // S-28.10 (migration 0116): a task's ticket status or merge request out of sync, while it is.
  'task_provider_sync',
  'task_stages',
  'tasks',
  // WP-40 (migration 0033): the epic split's queue, one row per proposed child ticket. `approvals`
  // cannot express it — a breakdown is N independent decisions and an approval is one (Q85).
  'ticket_breakdown_items',
  // S-28.5, migration 0115: the one-off ticket-status sweep's record, and the status a reverse-sync
  // stop acted on (M28 rulings 4–5).
  'ticket_status_stops',
  'ticket_status_sweeps',
  'user_identities',
  // TD-022's 2026-11-26 amendment, migration 0122: one-time invite links, the token's SHA-256 only.
  'user_invites',
  'users',
  'verifications',
  // WP-280, migration 0096: the device flow's codes (both hashed) and the registered workers
  // (TD-031 decisions 7 and 10c).
  'worker_device_codes',
  'workers',
  'workspaces',
];

const PARTITIONED_TABLES = [
  'config_audit',
  'cost_entries',
  'events',
  'integration_actions',
  'redaction_log',
  'run_messages',
];

describe('migrate on an empty PostgreSQL 18', () => {
  let database: MigratedDatabase;

  beforeAll(async () => {
    database = await createMigratedDatabase('migrations');
  });

  afterAll(async () => {
    await database?.drop();
  });

  it('applies every migration file exactly once and reports what it did', () => {
    const names = db.loadMigrations().map((migration) => migration.name);
    expect(names.length).toBeGreaterThan(0);
    expect(database.report.applied).toEqual(names);
    expect(database.report.skipped).toEqual([]);
    expect(database.report.grantsAppliedTo).toBe('platform_app');
  });

  it('creates every table technical/03 specifies and nothing else', async () => {
    const tables = await withClient(database.connectionString, async (client) => {
      const { rows } = await client.query<{ relname: string }>(
        `select c.relname
           from pg_class c
          where c.relnamespace = 'public'::regnamespace
            and c.relkind in ('r', 'p')
            and not c.relispartition`,
      );
      // Sorted here rather than in SQL: the database's collation decides where `event_streams`
      // falls relative to `events`, and that differs between locales.
      return rows.map((row) => row.relname).sort();
    });

    expect(tables).toEqual([...EXPECTED_TABLES].sort());
  });

  it('partitions the six append-only tables by month', async () => {
    const partitioned = await withClient(database.connectionString, async (client) => {
      const { rows } = await client.query<{ relname: string; strategy: string }>(
        `select c.relname, p.partstrat as strategy
           from pg_class c
           join pg_partitioned_table p on p.partrelid = c.oid
          where c.relnamespace = 'public'::regnamespace
          order by c.relname`,
      );
      return rows;
    });

    expect(partitioned.map((row) => row.relname)).toEqual(PARTITIONED_TABLES);
    // 'r' = range partitioning.
    expect(partitioned.every((row) => row.strategy === 'r')).toBe(true);
  });

  it('records the storage policy of every table that declares one', async () => {
    const policy = await withClient(database.connectionString, async (client) => {
      const { rows } = await client.query<{
        table_name: string;
        app_access: string;
        partition_column: string | null;
        retention_scope: string | null;
        retention_days: number | null;
      }>('select * from platform_table_policy');
      // Sorted here, not in SQL: the collation decides where `event_streams` falls.
      return rows.sort((a, b) => (a.table_name < b.table_name ? -1 : 1));
    });

    const row = (
      table_name: string,
      app_access: string,
      partition_column: string | null,
      retention_scope: string | null = null,
    ) => ({ table_name, app_access, partition_column, retention_scope, retention_days: null });

    expect(policy).toEqual([
      // WP-06 (migration 0011): read_write is the default for an unregistered table, so these four
      // change no privilege — they are here because "the registry lists every table" is only
      // useful as an invariant if it is actually true.
      row('accounts', 'read_write', null),
      // WP-88 (migration 0062): a thread is recorded once and never moves.
      row('chat_threads', 'append_only', null),
      // WP-67 (migration 0053): read_write because a claim is completed in place and released
      // (deleted) when the command it guarded was refused.
      row('command_idempotency', 'read_write', null),
      row('config_audit', 'append_only', 'created_at'),
      row('cost_entries', 'append_only', 'created_at'),
      // WP-124 (migration 0075): written with its mark, updated once by its ending.
      row('discovery_record_recoveries', 'read_write', null),
      // Registered read_write on purpose: the dispatcher claims, defers and deletes its own queue
      // rows. `handler_executions` is unregistered and therefore read_write too — technical/03
      // does not list it among the append-only tables, because the dispatcher updates a row's
      // status and attempt count in place as it works.
      row('event_dispatch', 'read_write', null),
      row('event_streams', 'read_only', null),
      row('events', 'append_only', 'occurred_at'),
      // WP-156 (migration 0087): a mark is written once, before its escalation, and never changed.
      row('expired_job_escalations', 'append_only', null),
      // M32 (migration 0126, TD-041): the handled mark is set and cleared in place.
      row('feedback', 'read_write', null),
      // WP-72 (migration 0054): renewed in place and deleted by the holder that stops.
      row('held_connection_liveness', 'read_write', null),
      // WP-35 (migration 0030): a batch moves through three statuses and a chunk is stamped once by
      // the recorder, so both are read_write.
      row('history_bootstrap_batches', 'read_write', null),
      row('history_bootstrap_chunks', 'read_write', null),
      row('human_actions', 'append_only', null),
      // WP-29 (migration 0025): the human-time projection. `read_write` because a **review** entry
      // is a window that grows — the first comment opens it and every later activity moves its
      // ending — and registered rather than defaulted so the "registry lists every table"
      // invariant above stays true. It is the first row this table has ever had a writer for.
      row('human_time_entries', 'read_write', null),
      // S-26.6 (migration 0105): a code is issued, voided and consumed in place; a match confirmed.
      row('identity_link_codes', 'read_write', null),
      row('identity_link_matches', 'read_write', null),
      // WP-15c (migration 0014): `inbox` was the one table 0005 created without registering it, and
      // the access it needs is the default — so the row changes no privilege and closes the gap in
      // the registry that made the omission invisible.
      row('inbox', 'read_write', null),
      row('integration_actions', 'append_only', 'created_at'),
      // WP-15b (migration 0013): read_write, because nothing expires an idempotency key today and
      // whatever eventually does will delete rows. Registered rather than defaulted, so the
      // "registry lists every table" invariant above stays true.
      row('integration_idempotency', 'read_write', null),
      // BD-034 (migration 0123): the queue migrations migrate applied, written once each.
      row('job_queue_migrations', 'append_only', null),
      // WP-48 (migration 0036): the mark that a curation happened, and the recovery's own columns
      // beside it. `read_write` because a row is written once by the curation, or written by the
      // recovery pass and then updated at most twice — its attempt, then its curation or its
      // ending — and registered rather than defaulted so the "registry lists every table"
      // invariant above stays true.
      // WP-57 (migration 0041): the parser's refusals. `read_write` because an index run deletes
      // the project's rows and writes the new set in the transaction that writes its documents.
      row('kb_index_refusals', 'read_write', null),
      // WP-58 (migration 0042): Q58's statistics, replaced per index run like the refusals.
      row('kb_term_statistics', 'read_write', null),
      row('knowledge_curations', 'read_write', null),
      // WP-80 (migration 0057): an upsert moves a shape's `expires_at` forward.
      row('minted_credential_shapes', 'read_write', null),
      // M31 (migration 0125, TD-039): an address turns unreachable, a token is used, a choice and a
      // window are replaced in place.
      row('notification_addresses', 'read_write', null),
      row('notification_link_tokens', 'read_write', null),
      row('notification_preferences', 'read_write', null),
      row('notification_quiet_hours', 'read_write', null),
      // WP-32 (migration 0023): the notification outbox. `read_write` because a row is updated
      // twice at most — claimed by a digest, then delivered — and registered rather than defaulted
      // so the "registry lists every table" invariant above stays true.
      row('notifications', 'read_write', null),
      // M31 (migration 0125): a decided notification's status and `held_until` move in place.
      row('personal_notifications', 'read_write', null),
      // WP-278 (migration 0097): an administrator's row replaced in place.
      row('project_execution_settings', 'read_write', null),
      // WP-63 (migration 0050): `read_write` because a project's row is replaced on every reading
      // of the repository's file — derived state, rebuilt by the next reading (BD-012).
      row('project_repository_config', 'read_write', null),
      row('redaction_log', 'append_only', 'created_at'),
      // WP-85 (migration 0060): `read_write` because the holder stamps a row applied, or the run's
      // ending or the holder's heartbeat stamps it refused — once, after it was written pending.
      row('run_commands', 'read_write', null),
      row('run_messages', 'append_only', 'created_at', 'transcripts'),
      // WP-274 (migration 0094): `read_write` — written open, moved by the claim, closed by the
      // run's terminal writer.
      row('run_offers', 'read_write', null),
      // WP-275a (migration 0095): `read_write` — written once at the run's creation, its seal
      // cleared by the run's terminal writer.
      row('run_plans', 'read_write', null),
      // WP-282 (migration 0098): a tool call's claim completed in place, an approval decided and
      // delivered in place; the session mirror cascades with its run.
      row('run_session_lines', 'read_write', null),
      row('run_tool_approvals', 'read_write', null),
      row('run_tool_calls', 'read_write', null),
      // WP-278 (migration 0097): a claimant's row renewed in place and deleted by its holder.
      row('server_claimants', 'read_write', null),
      row('sessions', 'read_write', null),
      // WP-41 (migration 0034): the statistics projections. `read_write` for both — a counter is
      // an upsert that adds, and a projection that could never be corrected could not be rebuilt
      // after a defect in the fold — and registered rather than defaulted so the "registry lists
      // every table" invariant above stays true.
      row('stats_event_daily', 'read_write', null),
      row('stats_task_delivery', 'read_write', null),
      // WP-59 review round 1 (migration 0043): `read_write` because a row is written by the rework,
      // then settled once by its duty or marked once and ended once by the recovery pass.
      row('superseded_merge_requests', 'read_write', null),
      // WP-31 (migration 0024): the ask-the-task thread. `read_write` because a row is updated at
      // most three times — the run is attached, the answer is stored, the ticket mirror is stamped.
      row('task_asks', 'read_write', null),
      // S-28.2 (migration 0111): inserted only, but a task's deletion cascades to its rows.
      row('task_conversation_handled', 'read_write', null),
      // WP-184 (migration 0091): claimed, renewed in place and deleted by its holder.
      row('task_duty_leases', 'read_write', null),
      // S-28.13 (migration 0118): upserted by the duty, claimed by the recovery pass.
      row('task_merge_checks', 'read_write', null),
      // S-28.15 (migration 0119): inserted once per head, its signal passes counted by recovery.
      row('task_merges', 'read_write', null),
      // S-28.10 (migration 0116): upserted on a failure, deleted when the subject is in sync again.
      row('task_provider_sync', 'read_write', null),
      // WP-40 (migration 0033): the epic-split queue. `read_write` because a row is written once by
      // the stage's handler, moved once by a human's decision and stamped once by the duty.
      row('ticket_breakdown_items', 'read_write', null),
      // S-28.5 (migration 0115): a sweep record inserted once, a stop's status upserted; both removed
      // with their task.
      row('ticket_status_stops', 'read_write', null),
      row('ticket_status_sweeps', 'read_write', null),
      // TD-022's 2026-11-26 amendment (migration 0122): a link is claimed, released, accepted and
      // revoked in place.
      row('user_invites', 'read_write', null),
      row('users', 'read_write', null),
      row('verifications', 'read_write', null),
      // WP-280 (migration 0096): a code is polled, decided and consumed in place; a worker is
      // revoked (and, from WP-281, seen and paused) in place.
      row('worker_device_codes', 'read_write', null),
      row('workers', 'read_write', null),
    ]);
  });

  it('records the retention window the operator configured, not a caller argument', async () => {
    // Null here means keep forever (Q13); the drop function reads this row, never a parameter.
    expect(database.report.transcriptRetentionDays).toBeNull();

    const configured = await createTestDatabase('retention');
    try {
      const report = await db.runMigrations({
        connectionString: configured.connectionString,
        transcriptRetentionDays: 45,
      });
      expect(report.transcriptRetentionDays).toBe(45);

      const stored = await withClient(configured.connectionString, async (client) => {
        const { rows } = await client.query<{ retention_days: number | null }>(
          "select retention_days from platform_table_policy where retention_scope = 'transcripts'",
        );
        return rows.map((r) => r.retention_days);
      });
      expect(stored).toEqual([45]);
    } finally {
      await configured.drop();
    }
  });

  it('installs the pg-boss schema in the same database (TD-004)', async () => {
    expect(database.report.pgBossSchemaVersion).toBeGreaterThan(0);

    const jobTables = await withClient(database.connectionString, async (client) => {
      const { rows } = await client.query<{ count: string }>(
        "select count(*)::text as count from pg_class where relnamespace = 'pgboss'::regnamespace and relkind in ('r','p')",
      );
      return Number(rows[0]?.count ?? '0');
    });

    expect(jobTables).toBeGreaterThan(0);
  });

  /**
   * WP-86 (backlog 262): every queue of the one table exists after `migrate`, with the table's own
   * options — so a `ROLE=api` process can enqueue before any worker has started, and the options do
   * not depend on which process booted first.
   */
  it('declares every queue of JOB_QUEUE_DEFINITIONS with its own options (WP-86)', async () => {
    expect(database.report.queuesDeclared).toEqual(
      JOB_QUEUE_DEFINITIONS.map((definition) => definition.name),
    );
    const rows = await withClient(database.connectionString, async (client) => {
      const { rows: queues } = await client.query<{
        name: string;
        policy: string;
        retry_limit: number;
        retry_delay: number;
        retry_backoff: boolean;
        retry_delay_max: number | null;
        expire_seconds: number;
      }>(
        'select name, policy, retry_limit, retry_delay, retry_backoff, retry_delay_max, expire_seconds from pgboss.queue',
      );
      return new Map(queues.map((queue) => [queue.name, queue]));
    });
    for (const definition of JOB_QUEUE_DEFINITIONS) {
      const row = rows.get(definition.name);
      expect(row, definition.name).toBeDefined();
      expect(row, definition.name).toMatchObject({
        policy: definition.policy ?? 'standard',
        retry_limit: definition.retryLimit ?? 2,
        retry_delay: definition.retryDelaySeconds ?? 0,
        retry_backoff: definition.retryBackoff ?? false,
        // BD-034: the backoff's cap, stated on the provider-calling queues and absent elsewhere.
        retry_delay_max: definition.retryDelayMaxSeconds ?? null,
        expire_seconds: definition.expireInSeconds ?? 900,
      });
    }
  });

  it('seeds the price list from the verified table (BD-011)', async () => {
    const prices = await withClient(database.connectionString, async (client) => {
      const { rows } = await client.query<{
        model_id: string;
        input: string;
        output: string;
        cache_write_5m: string;
        cache_write_1h: string;
        cache_read: string;
        batch_multiplier: string;
      }>(
        'select model_id, input, output, cache_write_5m, cache_write_1h, cache_read, batch_multiplier from price_list order by model_id',
      );
      return rows;
    });

    expect(prices.map((row) => row.model_id)).toEqual([
      'claude-fable-5-1',
      'claude-haiku-4-5',
      'claude-opus-5',
      'claude-sonnet-5',
    ]);

    const opus = prices.find((row) => row.model_id === 'claude-opus-5');
    expect(Number(opus?.input)).toBe(5);
    expect(Number(opus?.output)).toBe(25);
    // 1.25x / 2x / 0.1x of base input (research/04).
    expect(Number(opus?.cache_write_5m)).toBe(6.25);
    expect(Number(opus?.cache_write_1h)).toBe(10);
    expect(Number(opus?.cache_read)).toBe(0.5);
    expect(Number(opus?.batch_multiplier)).toBe(0.5);

    // Fable 5.1 is the exception: cache reads are 0.025x, not 0.1x.
    const fable = prices.find((row) => row.model_id === 'claude-fable-5-1');
    expect(Number(fable?.cache_read)).toBe(0.25);
  });

  it('gives every entity table a uuidv7 default and a working generated tsvector', async () => {
    await withClient(database.connectionString, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        "insert into organizations (name) values ('acme') returning id",
      );
      // uuidv7 is version 7 (the 13th hex digit of the canonical form).
      expect(rows[0]?.id.charAt(14)).toBe('7');

      const run = await seedRun(client);
      await client.query(
        "insert into run_messages (run_id, seq, kind, payload, search_text) values ($1, 1, 'assistant', '{}'::jsonb, 'hello partition world')",
        [run],
      );
      const { rows: found } = await client.query<{ count: string }>(
        "select count(*)::text as count from run_messages where search @@ to_tsquery('simple', 'partition')",
        [],
      );
      expect(Number(found[0]?.count)).toBe(1);
    });
  });

  it('is idempotent: a second run applies nothing', async () => {
    const report = await db.runMigrations({ connectionString: database.connectionString });
    expect(report.applied).toEqual([]);
    expect(report.skipped).toEqual(db.loadMigrations().map((migration) => migration.name));
    expect(report.partitionsCreated).toEqual([]);
  });

  it('refuses to run when an applied migration file has been edited (TD-019)', async () => {
    await withClient(database.connectionString, async (client) => {
      await client.query("update platform_migrations set checksum = 'tampered' where name = $1", [
        '0001_bootstrap',
      ]);
    });

    await expect(db.runMigrations({ connectionString: database.connectionString })).rejects.toThrow(
      /forward-only/,
    );

    // Leave the database usable for whatever runs after this file.
    await withClient(database.connectionString, async (client) => {
      const [first] = db.loadMigrations();
      await client.query('update platform_migrations set checksum = $2 where name = $1', [
        first?.name,
        first?.checksum,
      ]);
    });
  });

  /**
   * Migration 0038's `NOT VALID` check, measured rather than assumed (WP-52, standing rule 3).
   *
   * The whole shape of `artifacts.redaction_count` rests on a claim about PostgreSQL: that a check
   * constraint added `NOT VALID` exempts the **existing** rows and is still enforced on every
   * subsequent insert. That is what lets a pre-WP-52 artifact keep `null` — "no redactor ran" —
   * while a writer that omits the column is refused rather than recorded as a null. It is a claim
   * about the database, so it is asked of the database.
   */
  it('lets a pre-0038 artifact keep a null redaction count and refuses a new row without one', async () => {
    await withClient(database.connectionString, async (client) => {
      const runId = await seedRun(client);
      const { rows } = await client.query<{ task_id: string }>(
        'select task_id from runs where id = $1',
        [runId],
      );
      const taskId = rows[0]?.task_id;

      // The pre-migration row, planted the only way it can be: by disabling the constraint the way
      // `NOT VALID` already does for the rows that were there first.
      await client.query(
        'alter table artifacts drop constraint artifacts_redaction_count_recorded',
      );
      await client.query(
        `insert into artifacts (task_id, type, version, data, schema_version)
         values ($1, 'RefinedSpec', 1, '{}'::jsonb, '1')`,
        [taskId],
      );
      await client.query(
        `alter table artifacts add constraint artifacts_redaction_count_recorded
         check (redaction_count is not null and redaction_count >= 0) not valid`,
      );

      // It survives, with its null: the constraint is not validated against it.
      const legacy = await client.query<{ redaction_count: number | null }>(
        'select redaction_count from artifacts where task_id = $1',
        [taskId],
      );
      expect(legacy.rows[0]?.redaction_count).toBeNull();

      // …and a new row that does not name the column is refused rather than stored as a null.
      await expect(
        client.query(
          `insert into artifacts (task_id, type, version, data, schema_version)
           values ($1, 'RefinedSpec', 2, '{}'::jsonb, '1')`,
          [taskId],
        ),
      ).rejects.toThrow(/artifacts_redaction_count_recorded/);

      // The other direction: naming it works, and 0 is a value.
      await client.query(
        `insert into artifacts (task_id, type, version, data, schema_version, redaction_count)
         values ($1, 'RefinedSpec', 2, '{}'::jsonb, '1', 0)`,
        [taskId],
      );
      const written = await client.query<{ redaction_count: number | null }>(
        'select redaction_count from artifacts where task_id = $1 and version = 2',
        [taskId],
      );
      expect(written.rows[0]?.redaction_count).toBe(0);
    });
  });

  it('reports a migration this build does not know about (TD-019 downgrade guard)', async () => {
    await withClient(database.connectionString, async (client) => {
      await client.query(
        "insert into platform_migrations (name, checksum, duration_ms) values ('9999_from_the_future', 'x', 0)",
      );
      await expect(db.findUnknownMigrations(client)).resolves.toEqual(['9999_from_the_future']);
      await client.query("delete from platform_migrations where name = '9999_from_the_future'");
    });
  });
});

/**
 * TD-004's 2026-11-26 amendment (BD-034, BACKLOG 1656): a queue that already exists keeps its row
 * through `create_queue`, so the long provider retry reaches an existing database only through a
 * queue migration — applied once, recorded, and refused when its options are edited.
 */
describe('queue migrations', () => {
  const queueRow = async (connectionString: string, name: string) =>
    withClient(connectionString, async (client) => {
      const { rows } = await client.query<{
        retry_limit: number;
        retry_delay: number;
        retry_backoff: boolean;
        retry_delay_max: number | null;
      }>(
        'select retry_limit, retry_delay, retry_backoff, retry_delay_max from pgboss.queue where name = $1',
        [name],
      );
      return rows[0];
    });

  it('moves a queue declared with the old three tries onto the long retry, once, and records it', async () => {
    const database = await createTestDatabase('queuemig');
    try {
      const fresh = await db.runMigrations({ connectionString: database.connectionString });
      // A fresh database: the queues are created with the table's options, and the migrations are
      // applied over them (the same values) and recorded.
      expect(fresh.queueMigrationsApplied).toEqual(
        JOB_QUEUE_MIGRATIONS.map((migration) => migration.name),
      );
      // A database from before BD-034: the two queues carry the old policy, nothing is recorded.
      await withClient(database.connectionString, async (client) => {
        await client.query(
          `update pgboss.queue set retry_limit = 2, retry_delay = 30, retry_backoff = true, retry_delay_max = null
            where name in ('pipeline.outbound', 'mr.comment.debounce')`,
        );
        await client.query('delete from job_queue_migrations');
      });
      expect(await queueRow(database.connectionString, 'pipeline.outbound')).toMatchObject({
        retry_limit: 2,
        retry_delay_max: null,
      });

      const upgraded = await db.runMigrations({ connectionString: database.connectionString });
      expect(upgraded.queueMigrationsApplied).toEqual([
        '0001_pipeline_outbound_retry_hours',
        '0002_mr_comment_debounce_retry_hours',
      ]);
      for (const name of ['pipeline.outbound', 'mr.comment.debounce']) {
        expect(await queueRow(database.connectionString, name), name).toEqual({
          retry_limit: PROVIDER_JOB_RETRY.retryLimit,
          retry_delay: PROVIDER_JOB_RETRY.retryDelaySeconds,
          retry_backoff: true,
          retry_delay_max: PROVIDER_JOB_RETRY.retryDelayMaxSeconds,
        });
      }
      // stage.execute is not migrated: its row keeps the table's options.
      expect(await queueRow(database.connectionString, 'stage.execute')).toMatchObject({
        retry_limit: 2,
        retry_delay_max: null,
      });

      // Applied once: the next migrate finds both recorded.
      const again = await db.runMigrations({ connectionString: database.connectionString });
      expect(again.queueMigrationsApplied).toEqual([]);

      // Forward-only: a recorded row whose options this build does not carry refuses the migrate.
      await withClient(database.connectionString, async (client) => {
        await client.query(
          `update job_queue_migrations set options = '{"retryLimit": 2}'::jsonb
            where name = '0001_pipeline_outbound_retry_hours'`,
        );
      });
      await expect(
        db.runMigrations({ connectionString: database.connectionString }),
      ).rejects.toThrow(/0001_pipeline_outbound_retry_hours was applied with options/);
    } finally {
      await database.drop();
    }
  });
});

describe('concurrent migrate containers', () => {
  it('serialise on the advisory lock: each migration is applied exactly once', async () => {
    const database = await createTestDatabase('lockrace');
    try {
      const [first, second] = await Promise.all([
        db.runMigrations({ connectionString: database.connectionString }),
        db.runMigrations({ connectionString: database.connectionString }),
      ]);

      const names = db.loadMigrations().map((migration) => migration.name);
      // Whoever got the lock first did all the work; the other found everything applied.
      const applied = [...first.applied, ...second.applied].sort();
      expect(applied).toEqual([...names].sort());
      expect(first.applied.length === 0 || second.applied.length === 0).toBe(true);

      const rows = await withClient(database.connectionString, async (client) => {
        const { rows: counted } = await client.query<{ count: string }>(
          'select count(*)::text as count from platform_migrations',
        );
        return Number(counted[0]?.count ?? '0');
      });
      expect(rows).toBe(names.length);
      // WP-86: both declared the whole queue table and neither failed; each queue exists once.
      expect(first.queuesDeclared).toEqual(second.queuesDeclared);
      const queues = await withClient(database.connectionString, async (client) => {
        const { rows: counted } = await client.query<{ name: string; count: string }>(
          'select name, count(*)::text as count from pgboss.queue group by name',
        );
        return counted;
      });
      for (const definition of JOB_QUEUE_DEFINITIONS) {
        expect(queues.find((row) => row.name === definition.name)?.count, definition.name).toBe(
          '1',
        );
      }
    } finally {
      await database.drop();
    }
  });
});

/** Inserts the org → project → task → run chain and returns the run id. */
const seedRun = async (client: {
  query: <R extends Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ) => Promise<{ rows: R[] }>;
}): Promise<string> => {
  const org = await client.query<{ id: string }>(
    "insert into organizations (name) values ('seed') returning id",
  );
  const orgId = org.rows[0]?.id;
  const project = await client.query<{ id: string }>(
    `insert into projects (org_id, key, name, repo_url)
     values ($1, 'seed_' || substr(md5(random()::text), 1, 8), 'seed', 'https://example.invalid/seed')
     returning id`,
    [orgId],
  );
  const projectId = project.rows[0]?.id;
  const task = await client.query<{ id: string }>(
    `insert into tasks (project_id, ticket_provider, ticket_key, ticket_url, template)
     values ($1, 'fake', 'SEED-' || substr(md5(random()::text), 1, 8), 'https://example.invalid/t', 'feature')
     returning id`,
    [projectId],
  );
  const taskId = task.rows[0]?.id;
  const run = await client.query<{ id: string }>(
    `insert into runs (task_id, project_id, role, model, prompt_version)
     values ($1, $2, 'developer', 'claude-opus-5', 'developer@1')
     returning id`,
    [taskId, projectId],
  );
  return run.rows[0]?.id as string;
};
