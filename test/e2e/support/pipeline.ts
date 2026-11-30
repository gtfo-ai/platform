/**
 * A whole pipeline inside a whole **`apps/server` instance**, on a real PostgreSQL — WP-15a.
 *
 * Until WP-15a this file composed its own `createPipelineRuntime`, which is what WP-15's own
 * acceptance criterion allowed and what made "M1 complete" a claim about a test harness rather than
 * about the product. It no longer does. `startInstance` starts the real composition root
 * (`apps/server/src/runtime.ts`), and everything the pipeline runs on is what a container runs on:
 *
 *  - the real event store, dispatch queue and outbox **worker** on its own timer — nothing here
 *    calls `drain()`, so ordering, chaining and idempotency are the dispatcher's;
 *  - the real **pg-boss** jobs runtime, so `stage.execute`'s queue policy, `stately` and
 *    `startAfter` are pg-boss's and not an in-memory double's;
 *  - the real **binding loader**, reading `bindings` joined to `integrations` and decrypting
 *    `secrets` with `APP_SECRET_KEY`, which is the whole point of the work package: the test seeds
 *    *rows*, not objects.
 *
 * Two ends are still fakes, and they are the two technical/10 names for this tier: the model
 * (`FakeClaudeRunner`) and the providers. The providers arrive through the **registry**, so the
 * loader, the decryption, the config validation and the redactor composition in front of them are
 * all production code — only the thing on the far side of the HTTP call is a double.
 *
 * ## Time is real here, and that is the trade
 *
 * The old harness moved a virtual clock and played the worker by hand, which made it deterministic
 * and made it a harness. A real instance owns its own timers, so this waits: {@link PipelineE2E
 * .settle} polls the database for the state a test is waiting for and fails with the dispatcher's
 * own recorded error if a handler died on the way. The poll intervals are turned down
 * (`APP_JOBS_POLL_INTERVAL_SECONDS`, `APP_DISPATCH_POLL_INTERVAL_MS`) rather than the assertions
 * being given generous sleeps — standing rule 2: a wall-clock assertion is a hardware assertion, so
 * nothing below asserts *how long* anything took, only that it arrived.
 *
 * ## `pg` in an e2e file: take it from the harness, as a type (WP-69, PROGRESS backlog 21)
 *
 * WP-15d once saw `createEventing` throw `EventBus is not a constructor` in a throwaway e2e file
 * whose first import was a value `import pg from 'pg'`, and filed it as a module-graph cycle that
 * bites at one import order. **The graph says there is no such cycle.** A pass with madge 8.0.0
 * over this file, `instance.ts`, `apps/server/src/runtime.ts` and the package entry points, with
 * type-only imports skipped (they are erased before anything runs), finds **none** — on today's
 * tree and on WP-15d's own commit (`8ae121c`). Counted *with* type imports it finds six today, all
 * inside `@platform/application` and none through `EventBus` or the eventing adapter (`pipeline/
 * rebase ↔ saga ↔ jobs`, `stage-executor → task-conflict → transitions`, `config/repository-config
 * ↔ repository-grades`, `maintenance/scheduler ↔ notify/maintenance-report`, `recovery/stranded ↔
 * superseded-mr`), and every one has a type-only edge. The symptom did not reproduce either: `pg`
 * imported first, before this harness, `instance.ts`, the server runtime or the infrastructure
 * package alone, then `createEventing` over an unconnected pool — five orders, green at both
 * commits. So the report stands as an unexplained observation, not a diagnosed cycle.
 *
 * The rule that removes the occasion rather than the symptom: an e2e file needs no `pg` **value**.
 * A pool comes from `createTestPool` and a client from `createTestClient` (the census in
 * `packages/infrastructure/src/db/pool-errors.test.ts` refuses any other construction), and `pg` is
 * imported as a type, as this file does. If a value import is ever needed and the `TypeError`
 * comes back, start from the measurement above — it is not a cycle in the static graph.
 */

import { randomUUID } from 'node:crypto';
import type {
  ClaudeRunner,
  GitProviderPort,
  Jobs,
  NotificationMessage,
  PlatformToolPort,
  RunSpec,
} from '@platform/application';
import { exactSecretRedactor } from '@platform/application';
import type {
  DomainEvent,
  Id,
  JsonObject,
  JsonValue,
  TicketSnapshot,
  TranscriptEvent,
} from '@platform/contracts';
import { domainEventSchemasByType } from '@platform/contracts';
import { SHIPPED_TEMPLATES, taskBranchName } from '@platform/domain';
import {
  eventing as eventingAdapters,
  type launcher as launcherAdapters,
  pipeline as pipelineAdapters,
  runner as runnerAdapters,
  secrets as secretAdapters,
} from '@platform/infrastructure';
import type {
  FakeIssueSeed,
  FakeLogStreamSeed,
  IntegrationRegistry,
  PipelineProviderRegistryOptions,
  SentryFetch,
  TelegramRequestInit,
} from '@platform/integrations';
import {
  createFakeCommunication,
  createFakeGitProvider,
  createFakeObservabilityErrors,
  createFakeObservabilityLogs,
  createFakeTaskManagement,
  createIntegrationRegistry,
  createSentryRegistration,
  createSlackRegistration,
  createTelegramRegistration,
  FAKE_ERRORS_PROVIDER_ID,
  FAKE_GIT_PROVIDER_ID,
  FAKE_LOGS_PROVIDER_ID,
  FAKE_TASK_MANAGEMENT_PROVIDER_ID,
  fakeCommunicationRegistration,
  fakeErrorsRegistration,
  fakeGitRegistration,
  fakeLogsRegistration,
  fakeNotificationRegistration,
  fakeTaskManagementRegistration,
} from '@platform/integrations';
import type pg from 'pg';
import type { MigratedDatabase } from '../../integration/support/migrated.js';
import { createTestPool } from '../../integration/support/postgres.js';
import {
  type AgentRunCapture,
  mintingProvisioner,
  PLANTED_MODEL_KEY,
  type ScenarioBash,
  type ScenarioWrites,
  scriptedWorkspaces,
  type WorkspaceRelease,
} from './agent-workspace.js';
import {
  type Instance,
  ROLE_ALL_POOL_FLOOR,
  type StartInstanceOptions,
  startInstance,
} from './instance.js';
import { type FakeSlack, SLACK_E2E_CONFIG, SLACK_E2E_HOST, SLACK_E2E_SECRETS } from './slack.js';

export const GIT_INTEGRATION_ID = '00000000-0000-4000-8000-00000000a001' as Id;
export const TICKETS_INTEGRATION_ID = '00000000-0000-4000-8000-00000000a002' as Id;
/** The chat account the notification band posts through (WP-32). */
export const CHAT_INTEGRATION_ID = '00000000-0000-4000-8000-00000000a003' as Id;
export const CHAT_CHANNEL = '#agentic';
/** The bug pre-fetch's two accounts (WP-89), seeded only when a test asks for them. */
export const ERRORS_INTEGRATION_ID = '00000000-0000-4000-8000-00000000a004' as Id;
export const LOGS_INTEGRATION_ID = '00000000-0000-4000-8000-00000000a005' as Id;
export const ERRORS_BINDING_TOKEN = 'FAKE-errors-binding-token-not-a-real-secret';
export const LOGS_BINDING_TOKEN = 'FAKE-logs-binding-token-not-a-real-secret';
export const GIT_PROJECT = 'acme/api';

/** Obviously fake, and the value the redaction assertions look for. */
export const GIT_BINDING_TOKEN = 'FAKE-git-binding-token-not-a-real-secret';
export const TICKET_BINDING_TOKEN = 'FAKE-ticket-binding-token-not-a-real-secret';
export const CHAT_BINDING_TOKEN = 'FAKE-chat-binding-token-not-a-real-secret';

/** The instance's own `APP_SECRET_KEY`; the seeded `secrets` rows are sealed under it. */
export const APP_SECRET_KEY = 'e2e-test-secret-key-not-a-real-secret-0000';

/** How long a test waits for the instance's own timers before calling it a failure. */
const SETTLE_TIMEOUT_MS = 90_000;
const SETTLE_POLL_MS = 50;

export interface ScenarioSpec {
  readonly structuredOutput: unknown;
  readonly costUsd?: number;
  /**
   * Extra user turns this stage's CLI waits for before it finishes — `agent-workspace.ts` (WP-27).
   *
   * Only meaningful in `real-over-fake-cli` mode, and it is what holds a run open long enough to be
   * steered: the scripted CLI stops after its assistant message and waits for the platform to push
   * the turn. `FakeClaudeRunner` ignores it, because a fake runner has no input queue at all.
   */
  readonly awaitSteers?: number;
  /**
   * Bash tool calls the scripted CLI makes, and the fixture repository they run in (WP-54). Only
   * meaningful in `real-over-fake-cli` mode: the fake runner runs nothing, which is how PROGRESS
   * backlog 49 survived every tier.
   */
  readonly bash?: ScenarioBash;
  /**
   * Write/Edit calls the scripted CLI makes, and the git fixture repository they land in (WP-99).
   * Only meaningful in `real-over-fake-cli` mode, for the same reason as `bash`.
   */
  readonly writes?: ScenarioWrites;
  /**
   * The scripted CLI ends `error_max_turns` instead of succeeding (backlog 467) — `agent-workspace.ts`.
   * Only meaningful in `real-over-fake-cli` mode.
   */
  readonly endsWith?: 'error_max_turns' | 'usage_limit';
}

const transcriptFor = (runId: Id, at: string, text: string): TranscriptEvent[] => [
  {
    run_id: runId,
    seq: 1,
    created_at: at,
    redaction_count: 0,
    kind: 'assistant',
    model: 'claude-opus-5',
    content: [{ type: 'text', text }],
  },
];

export interface TaskSnapshot {
  readonly id: string;
  readonly state: string;
  readonly current_stage: string | null;
  readonly cost_actual: string;
  /** `tasks.size` and `tasks.estimate_usd` — written by the cost estimate at refinement (WP-19). */
  readonly size: string | null;
  readonly estimate_usd: string | null;
  readonly iteration_counters: Record<string, number>;
  readonly stage_attempts: Record<string, number>;
  readonly template: string;
  /** `tasks.ticket_snapshot` — the ticket's own words, or null when the platform never read it. */
  readonly ticket_snapshot: TicketSnapshot | null;
  readonly ticket_snapshot_at: Date | null;
}

/** What the harness seeded before the scenarios are built. */
export interface SeededWorld {
  /** The merge request the developer stage will claim in its `ImplementationNotes`. */
  readonly mr: { readonly iid: number; readonly url: string; readonly headSha: string };
  readonly branch: string;
}

/** One `integration_actions` row, as the e2e reads it back. */
export interface IntegrationActionRow {
  readonly action: string;
  readonly status: string;
  readonly project_id: string | null;
  readonly task_id: string | null;
  readonly redaction_count: number;
  readonly attempts: number;
  readonly payload: JsonObject;
}

/** One `kb_search` a run made through the production `PlatformToolPort`. */
export interface KbSearchCall {
  readonly stage: string;
  readonly result: unknown;
}

/**
 * One provider call a process made through the fake git provider — WP-72's attribution.
 *
 * The fakes are **one** object shared by every process a test starts, which is right: the provider
 * is somebody else's server and both containers talk to the same one. What a two-process assertion
 * needs besides is *which* process made a call, so each process's registry hands out its own
 * recording view of the shared fake, and the view names the process.
 */
export interface GitCall {
  readonly process: string;
  readonly method: string;
  /**
   * The merge request the call named — its first argument's `iid` and `head_sha`, when it has them
   * — so a count that came out wrong names what each call asked for (BACKLOG 440: two diff reads
   * in one process, cause not established).
   */
  readonly ref: { readonly iid: unknown; readonly head_sha: unknown } | null;
  /** When the call was made, in milliseconds since the epoch. */
  readonly atMs: number;
  /**
   * How the fake's call ended, read when the record is: an executor retry or a coalescer eviction
   * after a failure shows here as a `threw` before the second call (BACKLOG 440).
   */
  readonly outcome: 'pending' | 'answered' | 'threw';
}

/** A second `apps/server` process on the harness's database (WP-72, PROGRESS backlog 38). */
export interface AddProcessOptions {
  /** Names the process in {@link PipelineE2E.gitCalls}. */
  readonly name: string;
  readonly role: string;
  /**
   * Which runner this process composes — {@link StartPipelineOptions.agent}'s three modes. `none`
   * is what the shipped `app` container is: no launcher, so it subscribes neither `stage.execute`
   * nor `task.ask` (TD-028 decision 5).
   */
  readonly agent?: 'fake-runner' | 'real-over-fake-cli' | 'none';
  /** `null` starts the process with no pipeline — the `sweepReadiness` seam, for `/readyz`. */
  readonly pipeline?: null;
  /**
   * Merged over the harness's own environment **and the primary's `env`**, which every process
   * shares — so a primary started with `APP_DB_POOL_MAX` at its own role's floor hands that number
   * to this one too unless it is set again here.
   */
  readonly env?: Readonly<Record<string, string>>;
  readonly logDestination?: StartInstanceOptions['logDestination'];
  /**
   * WP-80: in `real-over-fake-cli` mode, mint each run's git credential through this process's
   * **production** minter before the scripted CLI plays (`PipelineComposition.mintingWorkspaces`),
   * and revoke it after the release — so the mint's audit row and its shape row are written by
   * this process. Off by default: no other case mints.
   */
  readonly mintsRunCredentials?: boolean;
}

export interface PipelineE2E {
  readonly instance: Instance;
  /**
   * Starts another whole `apps/server` process against this harness's database, with the same
   * provider doubles and the same scenarios, and stops it before the primary on {@link stop}.
   *
   * WP-72: no tier had ever started two processes with different `ROLE`s, and TD-028 makes that
   * the shipped topology. The primary keeps serving whatever it was started as; this is the other
   * container.
   */
  addProcess(options: AddProcessOptions): Promise<Instance>;
  /** Every call a process made through the fake git provider, in order (WP-72). */
  gitCalls(): readonly GitCall[];
  readonly world: SeededWorld;
  readonly database: MigratedDatabase;
  readonly git: ReturnType<typeof createFakeGitProvider>;
  readonly tickets: ReturnType<typeof createFakeTaskManagement>;
  /** The chat provider the notification band posts through (WP-32). */
  readonly chat: ReturnType<typeof createFakeCommunication>;
  /**
   * Every personal notification the fake notification channel delivered (S-31.5), in order — one
   * log across every adapter the loader builds. A case seeds the channel's row itself
   * (`fake-notification`, sealed under {@link APP_SECRET_KEY}); the registration is always there.
   */
  readonly personalSent: readonly (NotificationMessage & { readonly message_id: string })[];
  /** The error tracker's double (WP-89), empty unless `observability.errors` seeded it. */
  readonly errors: ReturnType<typeof createFakeObservabilityErrors>;
  readonly projectId: Id;
  readonly userId: Id;
  readonly specs: readonly RunSpec[];
  /**
   * Every `kb_search` the runs made, awaited — see {@link StartPipelineOptions.kbSearchQuery}.
   *
   * A promise per call rather than a mutable array: the tool answer arrives after `start` returns,
   * so an array read at assertion time is a race, and a race in a harness is a flake in every test
   * that uses it (standing rule 76).
   */
  kbSearches(): Promise<readonly KbSearchCall[]>;
  /** Every `open_mr` answer a Developer run got through the production port (WP-138). */
  openMrAnswers(): readonly { readonly stage: string; readonly answer: JsonValue }[];
  /**
   * The `integration_actions` rows the **production** audit-log adapter wrote (WP-15b).
   *
   * Read from the database rather than from a recorder the harness supplied, which is the whole
   * point: nothing in this tier passes an `IntegrationAuditLog` any more, so an assertion on these
   * rows is an assertion about the adapter `apps/server` composes for itself (standing rules 31/35).
   */
  auditRows(): Promise<readonly IntegrationActionRow[]>;
  /** Appends the events exactly as an inbound webhook adapter would, and returns. */
  publish(events: readonly DomainEvent[]): Promise<void>;
  /** Waits for the instance's own workers to reach a task state, or fails naming what it saw. */
  settle(what: string, predicate: (task: TaskSnapshot) => boolean): Promise<TaskSnapshot>;
  /**
   * Waits for anything else the pipeline causes — a provider side effect, a row in another table.
   *
   * Separate from {@link settle} because **a task state is not its own consequences**. The status
   * mapping and the workpad are handlers in TD-005's integrations band (priority 100–199), so they
   * run *after* the core handler that wrote `tasks.state` has committed: a test that settles on
   * `ready_for_merge` and then reads the ticket is asserting one transaction's effect against
   * another's timing, and it fails a few runs in a hundred with the previous status still in place.
   *
   * **And the wait must be on exactly what the test then asserts** — not on a nearer consequence.
   * That is the second half of the same lesson and it cost a second round: the workpad assertion
   * waited on the *ticket status*, which is handler **110**, and then read the *workpad body*, which
   * is handler **120**. Priority order guarantees 110 commits first, so the wait could never be
   * sufficient; it passed most of the time only because the two handlers finish inside one 50 ms
   * poll. Not a rare interleaving — a structurally short wait with a high pass rate, which is the
   * worse kind. Standing rule 50's frame: bound the **silence** you care about, not something that
   * happens to precede it. So: whatever line the test asserts, wait for *that* line.
   *
   * **WP-15d moved what that ordering rests on, and the wait has to move with it.** Neither handler
   * calls the provider any more: each enqueues a `pipeline.outbound` job after its own commit, and
   * one worker serves that queue, so the status still normally reaches the ticket before the render
   * — in the order the handlers decided, which is the useful half of the old guarantee. What is
   * gone is the *guarantee*: two jobs enqueued microseconds apart are ordered by pg-boss, not by
   * TD-005's bands. A test that asserts both must therefore wait for **both**, which is what
   * `pipeline.e2e.test.ts` now does, and no test may infer one from the other.
   */
  waitFor(what: string, check: () => Promise<boolean>): Promise<void>;
  /** Every event of the log, in position order. */
  events(): Promise<readonly DomainEvent[]>;
  task(): Promise<TaskSnapshot>;
  /**
   * Is this event still on TD-005's dispatch queue?
   *
   * The queue row is deleted when every handler of the event has committed, so `false` is "the
   * dispatcher got to it" — the one question the WP-15d measurement asks of an event that has
   * nothing to do with the provider call holding the pipeline up.
   */
  awaitingDispatch(eventId: string): Promise<boolean>;
  /** How many task rows exist, for a measurement that publishes more than one ticket. */
  taskCount(): Promise<number>;
  /** The two fake-provider integrations, without their bindings — WP-21's onboarding e2e. */
  seedIntegrations(projectId: Id): Promise<void>;
  /** One arbitrary query, for an assertion the harness has no accessor for. */
  query<T extends Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<readonly T[]>;
  /**
   * Posts a provider delivery to the instance's own `/webhooks/:provider/:integrationId` (WP-15c).
   *
   * The one path in this harness that is **not** a shortcut: `publish` appends events the way an
   * adapter would, and this makes the instance do it — through the real route, the real content-type
   * parser, the real loader, the real signature check and the real `inbox`.
   */
  deliver(delivery: {
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  }): Promise<{ readonly status: number; readonly body: unknown }>;
  /**
   * The same door, for the **git** integration (WP-24).
   *
   * {@link deliver} is hard-wired to the task-management binding because it was written for the one
   * delivery WP-15c had. Review-only mode starts from a merge request, so its e2e has to post a
   * signed *git* delivery — through the same unauthenticated route, the same raw-body parser and
   * the same registry lookup; only the `:provider/:integrationId` pair differs.
   */
  deliverGit(delivery: {
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  }): Promise<{ readonly status: number; readonly body: unknown }>;
  /**
   * The same door, for the **chat** integration (WP-43) — `POST /webhooks/slack/<id>` when the
   * harness was started with {@link StartPipelineOptions.slack}: the HTTP half of the one assertion
   * `slack-socket.e2e.test.ts` drives through both transports.
   */
  deliverChat(delivery: {
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  }): Promise<{ readonly status: number; readonly body: unknown }>;
  /** Every `inbox` row, for the dedup assertions. */
  inbox(): Promise<readonly { provider: string; delivery_id: string; verified: boolean }[]>;
  /**
   * One entry per run the instance actually started, with the scripted CLI it drove — empty unless
   * {@link StartPipelineOptions.agent} is `real-over-fake-cli`.
   *
   * `cli.stdin` is "every frame the SDK wrote to stdin, parsed" and `cli.spawnOptions` is what the
   * SDK passed the spawn: between them they are the **bytes the CLI received**, which is the only
   * place a claim about the prompt can be falsified.
   */
  readonly agentRuns: readonly AgentRunCapture[];
  /** How each run's workspace was released, in order. Empty in `fake-runner` mode. */
  readonly workspaceReleases: readonly WorkspaceRelease[];
  /** Every `run_messages` row the production sink wrote, in order. */
  transcript(): Promise<readonly TranscriptRow[]>;
  /**
   * Every `kb_proposals` row, oldest first — what the Librarian's curation wrote (WP-18b).
   *
   * Read from the table rather than from a recorder, for the reason `auditRows` is: nothing in this
   * tier supplies a `KnowledgeProposalStore`, so an assertion on these rows is an assertion about
   * the adapter `apps/server` composed for itself.
   */
  proposals(): Promise<readonly ProposalRow[]>;
  /** The `data` of a task's newest artifact of one type — the bytes the model actually produced. */
  artifactData(artifactType: string): Promise<unknown>;
  /**
   * `artifacts.redaction_count` for the newest artifact of one type (WP-52, migration 0038).
   *
   * `null` means *"no redactor ran"* — a row written before that migration — and is a different
   * fact from `0`, so this returns the column rather than coalescing it.
   */
  artifactRedactionCount(artifactType: string): Promise<number | null>;
  /**
   * `runs.system_prompt` / `user_prompt` / `redaction_count` for one stage's newest run (Q64,
   * WP-52). `null` for a run created before migration 0038 gave those columns a writer.
   */
  runPromptRow(stage: string): Promise<{
    readonly systemPrompt: string | null;
    readonly userPrompt: string | null;
    readonly redactionCount: number;
  } | null>;
  /**
   * What the cost ledger wrote (WP-19), read back out of the database.
   *
   * Read from the tables rather than from a recorder, for the same reason `auditRows` is: nothing
   * in this tier supplies a `CostStore`, so an assertion on these rows is an assertion about the
   * adapter `apps/server` composed for itself.
   */
  costRows(): Promise<CostRows>;
  /**
   * Inserts a `budgets` row (WP-19), so a test can watch BD-010's "no new runs" take effect.
   *
   * A row rather than a setting: the org and project scopes are enforced from the `budget_windows`
   * projection the ledger writes, and the point of the assertion is that the *projection* stops a
   * run — which a configured cap could not demonstrate.
   */
  seedBudget(input: {
    readonly scope: 'org' | 'project';
    readonly window: 'day' | 'month';
    readonly limitUsd: number;
    readonly spentUsd?: number;
    readonly windowStart?: string;
  }): Promise<string>;
  /**
   * A `budget_windows` row for a budget that already exists — a **past** window, so a reader can be
   * held to picking the right one rather than any row of that budget.
   */
  seedBudgetWindow(input: {
    readonly budgetId: string;
    readonly windowStart: string;
    readonly spentUsd: number;
  }): Promise<void>;
  /** `organizations.timezone`, for the reads that have to survive one this runtime cannot use. */
  setOrganisationTimezone(timezone: string): Promise<void>;
  stop(): Promise<void>;
}

/** The ledger's four tables, as the e2e reads them back. */
export interface CostRows {
  readonly entries: readonly {
    run_id: string;
    task_id: string;
    stage: string;
    model: string;
    usd: number;
    is_estimate: boolean;
  }[];
  readonly rollups: readonly {
    template: string;
    stage: string;
    model: string;
    day: string;
    mode: string;
    runs: number;
    usd: number;
    wall_ms: number;
    turns: number;
  }[];
  readonly modelUsage: readonly {
    run_id: string;
    model: string;
    input_tokens: number;
    usd_reported: number | null;
    usd_estimated: number | null;
  }[];
  readonly windows: readonly {
    budget_id: string;
    window_start: string;
    spent_usd: number;
    notified_pct: number[];
  }[];
}

/** One `kb_proposals` row, as the e2e reads it back (WP-18b). */
export interface ProposalRow {
  readonly id: string;
  readonly target_path: string;
  readonly delta: string;
  readonly significance: number;
  readonly status: string;
  readonly task_id: string | null;
  readonly run_id: string | null;
  readonly evidence: unknown;
  readonly applied_commit_sha: string | null;
  readonly decided_by: string | null;
}

/** One `run_messages` row, as the e2e reads it back. */
export interface TranscriptRow {
  readonly run_id: string;
  readonly seq: number;
  readonly kind: string;
  readonly payload: JsonObject;
  readonly search_text: string | null;
  readonly redaction_count: number;
  readonly size_bytes: number;
}

export interface StartPipelineOptions {
  /**
   * One scenario per stage id; a stage with no scenario is an error the fake raises.
   *
   * A function of the seeded world, because the `ImplementationNotes` a developer produces name the
   * merge request it opened — and in production the agent opens it through the platform tool, so
   * the iid is the provider's to choose, not the fixture's.
   */
  readonly scenarios: (world: SeededWorld) => Readonly<Record<string, ScenarioSpec>>;
  /**
   * A scenario picked from the **whole `RunSpec`**, consulted before {@link scenarios} (WP-28).
   *
   * Standing rule 82 in its narrow form. `scenarios` is a `Record<stageId, …>`, so every task the
   * instance runs gets the same output and the same cost for a given stage — which is exactly what
   * a budget-gate case cannot live with: it needs a *finished* task whose spend becomes the
   * project's history, and then a *second* task whose recorded cost differs from the estimate made
   * from it. A stage-keyed map can express neither, because both tasks call with
   * `stage: 'refinement'`.
   *
   * Returning `undefined` falls through to the stage map, so the fourteen files that use `scenarios`
   * alone are untouched. It is wired into **both** halves: the fake runner's `select` and, since
   * WP-69 (backlog 184), `real-over-fake-cli`'s scripted CLI, which is handed the spec the
   * production planner built — before that it was addressed by stage id alone, so the command-api
   * case could not report a new merge request from the reworked branch.
   */
  readonly scenarioFor?: (spec: RunSpec, world: SeededWorld) => ScenarioSpec | undefined;
  readonly label?: string;
  /** CI status for the merge request's head commit. `null` seeds none (a project with no CI). */
  readonly ciStatus?: 'success' | 'failed' | null;
  /**
   * The failing job's log when `ciStatus` is `failed` (WP-81: the CI gate hands it back). Defaults
   * to one line of test output.
   */
  readonly ciJobLog?: string;
  /**
   * The failing jobs when `ciStatus` is `failed`, replacing the one `test:unit` job `ciJobLog`
   * describes (backlog 485: the CI gate hands back every failing job's log). A `null` log is a job
   * the provider names no log for.
   */
  readonly ciFailedJobs?: readonly { readonly name: string; readonly log: string | null }[];
  /** Tickets the fake task-management provider knows; the workpad is written on one of them. */
  readonly tickets?: readonly {
    readonly key: string;
    readonly title: string;
    readonly issueType?: string;
    /** WP-25: the linter skips a ticket that already carries the project's agent label. */
    readonly labels?: readonly string[];
    readonly description?: string;
    /** WP-110: the ticket's workflow status, for a binding whose pick-up rule is a status. */
    readonly status?: string;
    /** S-26.2: the provider account the ticket is assigned to at intake; absent is unassigned. */
    readonly assignee?: string;
  }[];
  /**
   * WP-177: the fake tracker's workflow — the statuses a lifecycle slot may name and `transition`
   * accepts. Absent is the fake's own default workflow.
   */
  readonly ticketStatuses?: readonly string[];
  /** `projects.config` — technical/12's effective configuration, as the settings port reads it. */
  readonly config?: JsonObject;
  /**
   * Delay every `upsertWorkpad` by this many milliseconds, to force the interleaving that used to
   * make the workpad assertion flaky roughly one run in five (backlog 1b, standing rule 76).
   *
   * It is **not** load and it is not a sleep in an assertion: it widens one already-existing window
   * so that a test waiting on the wrong line fails **every** time instead of rarely. A flake you
   * can only wait for is one you cannot prove fixed.
   *
   * **Which window, since WP-15d.** It used to be the gap between the status handler (TD-005
   * priority 110) and the workpad handler (120) *inside one dispatch*. Neither handler calls the
   * provider now: each enqueues a `pipeline.outbound` job after its own commit, and one worker runs
   * that queue in the order they were enqueued — so the delay lands on the render **after** the
   * status transition has already reached the ticket, which is the same window with the same sign.
   * A test that waits for the status and then reads the workpad body still fails deterministically;
   * a test that asserts both must wait for both, because the ordering is now the queue's rather
   * than TD-005's.
   */
  readonly workpadDelayMs?: number;
  /**
   * Awaited before **every git read the intake makes** — the default-branch head and the branch
   * protection — so a test can hold one open and ask what the rest of the instance can still do.
   *
   * It is the knob WP-15d's measurement needs and nothing else: a provider call is the one thing
   * on the pipeline's path whose latency is somebody else's, so the question "what does the
   * platform stop doing while a provider is slow?" cannot be asked without being able to make one
   * slow. A promise the test resolves is used rather than a sleep, so the assertion is about what
   * happened *while the call was in flight* rather than about a duration (standing rule 2).
   */
  readonly gitReadLatency?: () => Promise<void>;
  /**
   * When set, every run whose role may call `kb_search` calls it once with this query, through the
   * production `PlatformToolPort` the instance composed.
   *
   * The fake Claude runner does not call platform tools (divergence 6 of its register), so there is
   * no other way to ask "is `kb_search` callable from a run?" of a **composed** instance — which is
   * one of WP-17's acceptance criteria and the reason `PipelineComposition.runner` is a factory
   * over the tools rather than a runner.
   */
  readonly kbSearchQuery?: string;
  /**
   * Whether the Developer stage's runs call `open_mr` through the production `PlatformToolPort`
   * before they report (WP-138). @default true — since WP-138 the merge request a task has is the
   * one the tool recorded, never the one an artifact names, so a walk through Implementation needs
   * the call. The harness's seeded merge request is on the task's own branch, so the tool **adopts**
   * it (the provider refuses a duplicate, and it is the binding's own, targeting the default
   * branch); a test that seeds none (`seedMergeRequest: false`) has the tool open one.
   */
  readonly openMergeRequests?: boolean;
  /**
   * Whether the harness opens the merge request {@link SeededWorld.mr} names before the ticket
   * arrives (WP-138). @default true. `false` leaves the provider with no merge request, so the
   * Developer stage's `open_mr` opens the first one; `world.mr` then names nothing.
   */
  readonly seedMergeRequest?: boolean;
  /**
   * The ticket key whose task branch the seeded merge request is on (WP-138). @default `ACME-1`.
   * The seeded merge request is adopted only by the task of this ticket.
   */
  readonly seedTicketKey?: string;
  /** The project's `default_branch` (WP-138), and the fake git project's. @default `main`. */
  readonly defaultBranch?: string;
  /**
   * The `projects.default_branch` row value when it should **differ** from the provider's (WP-139):
   * the world before WP-139, where every project was `main` whatever its repository's default was.
   * @default {@link defaultBranch}.
   */
  readonly storedDefaultBranch?: string;
  /**
   * **Kinder than production, and why the case needs it** (WP-138). A shadow run's `open_mr`
   * records `would_have` and no merge request, so a shadow task never has `mr_ref`; a case about
   * what follows a shadow task's merge request (WP-34's comparison) states here why the harness
   * records {@link SeededWorld.mr} for each shadow Developer run anyway — the record the tool
   * writes, through the production store. Unset, a shadow task records nothing, as in production.
   */
  readonly shadowMergeRequests?: string;
  /** Extra environment for the instance — `APP_DB_POOL_MAX` at the shipped default, say. */
  readonly env?: Readonly<Record<string, string>>;
  /** The primary's `ROLE` (WP-72). Absent is `all`, which is what every file before it ran. */
  readonly role?: string;
  /** Names the primary in {@link PipelineE2E.gitCalls}. @default 'primary' */
  readonly processName?: string;
  /**
   * Wraps the `Jobs` the pipeline enqueues through — the labelled seam of
   * {@link PipelineComposition.jobs} (WP-15c).
   *
   * Its one user is `intake-recovery.e2e.test.ts`, which drops the intake wake-up to reproduce the
   * loss PROGRESS backlog 20 is about: `afterCommit` is at-most-once, so a process that dies
   * between the intake handler's commit and its enqueue leaves a matched ticket with no task row.
   * Dropping the enqueue is the same loss and is deterministic, where killing a process at a
   * microsecond boundary is not.
   */
  readonly jobs?: (jobs: Jobs) => Jobs;
  /**
   * Which runner the instance composes (WP-15g).
   *
   * `fake-runner` (the default, and what six e2e files use) passes `PipelineComposition.runner` and
   * drives `FakeClaudeRunner`, which picks its scenario from `spec.stage` and never reads the prompt.
   * `real-over-fake-cli` passes a **workspace provisioner** instead, so the instance composes the
   * *production* `createClaudeRunner` — the real SDK `query()`, the real control protocol, the real
   * `run_messages` sink, the real per-run redactor — and the only double is the scripted CLI process
   * (`./agent-workspace.ts`). It is the only mode in which an assertion about the prompt can fail
   * (standing rule 82), and it is also the mode that needs a model credential, which the harness
   * plants.
   *
   * `none` passes **neither** seam and no credential, which is the state every production process is
   * in today (Q52): the instance composes `unavailableClaudeRunner`, logs which piece is missing, and
   * still runs intake, the gates, the status mapping, the workpad and every outbound provider call.
   * It is Q59(b)'s acceptance case.
   */
  readonly agent?: 'fake-runner' | 'real-over-fake-cli' | 'none';
  /**
   * Awaited inside `provision`, before the scripted CLI plays a single frame (WP-15h).
   *
   * The knob one test needs, and it is the same shape as {@link StartPipelineOptions.gitReadLatency}:
   * a live transcript can only be observed while a run is running, and a run driven by a scripted
   * CLI finishes in milliseconds. Holding the run at its workspace lets a test learn `spec.runId`,
   * open an SSE stream on `run:<id>`, and only then let the CLI speak — so the assertion is about
   * frames that arrive, not about winning a race. A promise the test resolves rather than a sleep
   * (standing rule 2).
   */
  readonly onAgentSpec?: (spec: RunSpec) => void | Promise<void>;
  /**
   * In `fake-runner` mode, work the fake model does **before it reports** (WP-183): the scenario is
   * picked, and the run's outcome settles, only once the promise does. `undefined` reports at once,
   * as before.
   *
   * A fake run ends in milliseconds and a real one takes minutes, and two things a real run does in
   * those minutes have no other seam in this mode. It may **call a platform tool** — the production
   * `PlatformToolPort` is passed here, as the harness already calls `open_mr` and `kb_search` through
   * it (the fake runner calls none, its divergence 6) — so a scenario can answer from what
   * `get_conversation` said. And a case can act **while a stage runs** — a person's comment written
   * during `code_review` — by holding that one run until its effect has landed. Both are effects
   * the case waits for, never a sleep (standing rule 2). {@link onAgentSpec} is the other mode's
   * knob.
   */
  readonly beforeReport?: (spec: RunSpec, tools: PlatformToolPort) => Promise<void> | undefined;
  /**
   * Start against a database another instance already used, and do not seed it again.
   *
   * One test needs this: the handover that shows an uncomposed instance **queued** a
   * `ticket.matched` instead of consuming it. See `uncomposed.e2e.test.ts`.
   */
  readonly reuse?: { readonly database: MigratedDatabase; readonly projectId: Id };
  /**
   * Seed the organisation, the project and the two fake integrations before the test runs.
   *
   * `false` is WP-21's onboarding e2e and nothing else: that file's whole point is that the
   * **wizard** creates the project, so a seeded one would be the harness standing where the
   * command should be (the argument `webhook-ingress.e2e.test.ts` makes about the door). In that
   * mode {@link PipelineE2E.projectId} is the empty string — the test is expected to use the id the
   * wizard answered with — and {@link PipelineE2E.seedIntegrations} is how it gets the two fake
   * provider rows the pipeline needs.
   */
  readonly seedProject?: boolean;
  /**
   * The project's raw `CODEOWNERS` file, or absent for a repository that has none (WP-37).
   *
   * The default is **absent**, which is what most repositories are and what reviewer routing has to
   * survive: with no owners and no `policies.reviewers`, a merge request is assigned to nobody and
   * the platform says so rather than guessing.
   */
  readonly codeowners?: string;
  /** Handle → the provider account id `resolveUserId` answers with (WP-37, fake divergence 11). */
  readonly gitUsers?: Readonly<Record<string, string>>;
  /**
   * Extra repository paths the fake git provider knows about, beside {@link GIT_PROJECT}.
   *
   * The provider is addressed by the path `repositoryPathOf(projects.repo_url)` derives, so a test
   * whose project is **not** the seeded one — WP-21's wizard creates its own, pointing at a fixture
   * repository on disk — has to tell the fake which path to answer for, or every git read the
   * pipeline makes finds no such project. It is a seam for the *double*, not for production: the
   * derivation itself is `apps/server/src/pipeline.ts`'s and is untouched.
   */
  readonly gitProjects?: readonly string[];
  /**
   * The prefix of every credential the fake git provider mints (WP-80, the fake's
   * `credentialPrefix`). Absent keeps `fake_credential_<n>`. The two-process case sets one no
   * gitleaks rule knows, which is backlog 259's trigger. Setting it also starts the fake's clock at
   * the wall clock, so what it mints expires in the future and its shape is live.
   */
  readonly gitCredentialPrefix?: string;
  /**
   * WP-43: the chat binding is the **real** Slack registration, over this fake Web API and Socket
   * Mode connection, instead of `fake-communication`. The seeded account is `provider: 'slack'`
   * with Socket Mode on (its default) and three sealed credentials, and the instance's
   * `APP_INTEGRATION_HOSTS` declares the fake's host so the executor lets the calls through.
   */
  readonly slack?: FakeSlack;
  /**
   * S-31.3: the **real** `telegram` notification registration over this transport, so the
   * *Connect Telegram* link loop runs end to end without a bot. The process's name is handed beside
   * each request, so a test can say which process polled. Registered beside the fakes; nothing is
   * configured until a test saves a channel, and its host must be in the test's
   * `APP_INTEGRATION_HOSTS`.
   */
  readonly telegram?: {
    readonly fetch: (
      url: string,
      init: TelegramRequestInit,
      processName: string,
    ) => Promise<Response>;
  };
  /**
   * WP-89: bind the project to a fake error tracker and/or log store, seeded with these issues and
   * streams, so the bug pre-fetch reads them through the loader like a real Sentry or Loki. Absent
   * is a project with neither binding — every other test's world, unchanged.
   */
  readonly observability?: ObservabilitySeed;
  /**
   * WP-96 (PROGRESS backlog 7 bullet 1): register the **production** Sentry registration over this
   * transport, beside the fakes. Nothing is seeded or bound — a test creates the integration through
   * `POST /api/integrations` and binds it through `PUT …/bindings`, so the credential the loader
   * opens is one the route sealed. Absent registers no Sentry, as before.
   */
  readonly sentry?: { readonly fetch: SentryFetch };
  /**
   * WP-283: the fake git registration declares a static run token and a deploy key beside minting
   * (`FAKE_GIT_RUN_CREDENTIAL`, GitLab's key names), so a test can switch its seeded integration to
   * either through `integrations.config` and its sealed secrets. Absent, minting only, as before.
   */
  readonly gitRunCredentials?: boolean;
}

/** The fake observability world a test asks for (WP-89). */
export interface ObservabilitySeed {
  readonly errors?: readonly FakeIssueSeed[];
  /**
   * WP-111: set `resolve_on_merge` on the errors **binding** (`bindings.config`), the way an operator
   * would — the account carries nothing, so the loader's overlay is what turns it on. Absent is a
   * binding that sets nothing.
   */
  readonly resolveOnMerge?: boolean;
  readonly logs?: {
    readonly streams: readonly FakeLogStreamSeed[];
    readonly excerptSelector?: string;
  };
}

/**
 * Seeds the rows the loader reads: an organisation, a project, a user, two integrations with a
 * sealed credential each, and a binding per integration.
 *
 * Sealed with the **real** envelope under the instance's own `APP_SECRET_KEY`, so the decryption
 * path in `PostgresSecretStore` is executed rather than stubbed. A fixture that inserted plaintext
 * would leave the one piece of this work package that touches a credential untested.
 */
export const seedWorld = async (
  pool: pg.Pool,
  config: JsonObject,
  chat: 'fake' | 'slack' = 'fake',
  observability: ObservabilitySeed | undefined = undefined,
  /** `projects.default_branch` (WP-138) — the target of every merge request the developer opens. */
  defaultBranch = 'main',
): Promise<{ projectId: Id; userId: Id }> => {
  const seed = await pool.query<{ project_id: string; user_id: string }>(
    `with org as (insert into organizations (name) values ('e2e') returning id),
          project as (
            insert into projects (org_id, key, name, repo_url, config, default_branch)
            select id, 'api', 'API', 'https://git.example.test/acme/api.git', $1::jsonb, $2 from org
            returning id
          ),
          human as (
            insert into users (email, name) values ('pipeline@example.test', 'Operator') returning id
          )
     select (select id from project) as project_id, (select id from human) as user_id`,
    [JSON.stringify(config), defaultBranch],
  );
  const projectId = seed.rows[0]?.project_id as Id;
  const userId = seed.rows[0]?.user_id as Id;
  await seedIntegrations(pool, projectId, false, chat, observability);
  return { projectId, userId };
};

/**
 * The two fake-provider integrations and their bindings, for one project.
 *
 * Split out of {@link seedWorld} at WP-21 so the onboarding e2e can create its project **through
 * the wizard** and still get the two bindings the pipeline needs. It is deliberately not a wizard
 * command: `POST /api/integrations` refuses a provider `SHIPPED_PROVIDERS` does not name, and the
 * fakes are not in that catalogue by design — the catalogue is the list an operator may configure.
 * The wizard's own `PUT …/bindings` is what attaches them, which is the part that has to be real.
 */
export const seedIntegrations = async (
  pool: pg.Pool,
  projectId: Id,
  /** Leave `bindings` empty, so the wizard's own `PUT …/bindings` is what attaches them (WP-21). */
  skipBindings = false,
  /** WP-43: seed the chat account as a real Slack binding rather than `fake-communication`. */
  chat: 'fake' | 'slack' = 'fake',
  /** WP-89: the bug pre-fetch's accounts — none unless a test asks. */
  observability: ObservabilitySeed | undefined = undefined,
): Promise<void> => {
  const key = secretAdapters.deriveSecretKey(APP_SECRET_KEY);
  const orgId = (
    await pool.query<{ org_id: string }>('select org_id from projects where id = $1', [projectId])
  ).rows[0]?.org_id as string;

  const bind = async (
    integrationId: Id,
    type: string,
    provider: string,
    name: string,
    integrationConfig: JsonObject,
    token: string | Readonly<Record<string, string>>,
    /** WP-111: the binding's own config, overlaid on the account's by the loader. */
    bindingConfig: JsonObject = {},
  ): Promise<void> => {
    // One sealed document per field; a fake binding has one (`token`), Slack has three (WP-43).
    const fields = typeof token === 'string' ? { token } : token;
    const secretIds: string[] = [];
    for (const [field, value] of Object.entries(fields)) {
      // The id is generated here rather than by the column default: it is in the envelope's AAD,
      // so it has to exist before the ciphertext does (`envelope.ts`).
      const secretId = randomUUID();
      await pool.query('insert into secrets (id, ciphertext, key_id) values ($1, $2, $3)', [
        secretId,
        secretAdapters.sealSecret(key, secretAdapters.secretDocument(field, value), secretId),
        key.keyId,
      ]);
      secretIds.push(secretId);
    }
    await pool.query(
      `insert into integrations (id, org_id, type, provider, name, config, secret_ids)
       values ($1, $2, $3::integration_type, $4, $5, $6::jsonb, $7::uuid[])`,
      [integrationId, orgId, type, provider, name, JSON.stringify(integrationConfig), secretIds],
    );
    if (!skipBindings) {
      await pool.query(
        'insert into bindings (project_id, integration_id, config) values ($1, $2, $3::jsonb)',
        [projectId, integrationId, JSON.stringify(bindingConfig)],
      );
    }
  };

  await bind(
    GIT_INTEGRATION_ID,
    'git',
    'fake-git',
    'acme fake git',
    { project: GIT_PROJECT },
    GIT_BINDING_TOKEN,
  );
  await bind(
    TICKETS_INTEGRATION_ID,
    'task_management',
    'fake-task-management',
    'acme fake tickets',
    {},
    TICKET_BINDING_TOKEN,
  );
  /**
   * The chat account (WP-32).
   *
   * `channel` is on the **integration** here, which is the account's default; a project overrides
   * it in `bindings.config`, and the loader merges the two before it reads the key the provider's
   * registration declares. Seeding it at the account is what makes the notification e2e exercise
   * the merge rather than only the overlay.
   */
  if (observability?.errors !== undefined) {
    await bind(
      ERRORS_INTEGRATION_ID,
      'errors',
      FAKE_ERRORS_PROVIDER_ID,
      'acme fake errors',
      {},
      ERRORS_BINDING_TOKEN,
      observability.resolveOnMerge === undefined
        ? {}
        : { resolve_on_merge: observability.resolveOnMerge },
    );
  }
  if (observability?.logs !== undefined) {
    await bind(
      LOGS_INTEGRATION_ID,
      'logs',
      FAKE_LOGS_PROVIDER_ID,
      'acme fake logs',
      // On the account here; a project's binding may override it, and the loader merges the two.
      observability.logs.excerptSelector === undefined
        ? {}
        : { excerpt_selector: observability.logs.excerptSelector },
      LOGS_BINDING_TOKEN,
    );
  }
  if (chat === 'slack') {
    // WP-43: the real Slack registration's account — Socket Mode on by default, three credentials.
    await bind(
      CHAT_INTEGRATION_ID,
      'communication',
      'slack',
      'acme slack',
      { ...SLACK_E2E_CONFIG },
      SLACK_E2E_SECRETS,
    );
    return;
  }
  await bind(
    CHAT_INTEGRATION_ID,
    'communication',
    'fake-communication',
    'acme fake chat',
    { channel: CHAT_CHANNEL },
    CHAT_BINDING_TOKEN,
  );
};

/** The jobs of the head pipeline the harness seeds: one `test:unit`, or the case's failing jobs. */
const ciJobsOf = (options: StartPipelineOptions) =>
  options.ciStatus !== 'failed'
    ? [{ name: 'test:unit', status: 'success' as const }]
    : (
        options.ciFailedJobs ?? [
          { name: 'test:unit', log: options.ciJobLog ?? 'FAIL src/totals.test.ts' },
        ]
      ).map((job) => ({
        name: job.name,
        status: 'failed' as const,
        ...(job.log === null ? {} : { log: job.log }),
      }));

export const startPipeline = async (options: StartPipelineOptions): Promise<PipelineE2E> => {
  const git = createFakeGitProvider({
    integrationId: GIT_INTEGRATION_ID,
    // A minted credential's expiry is counted on the fake's own clock, which starts at a fixed epoch
    // in the past; a shape whose credential has expired compiles no rule (`expires_at > now()`), so
    // a case that mints for real starts the fake's clock at the wall clock (WP-80).
    ...(options.gitCredentialPrefix === undefined
      ? {}
      : { credentialPrefix: options.gitCredentialPrefix, clockStart: new Date().toISOString() }),
    projects: [
      {
        path: GIT_PROJECT,
        defaultBranch: options.defaultBranch ?? 'main',
        // WP-37: the repository's `CODEOWNERS`, seeded **here** rather than by a later
        // `seedProject` — re-seeding replaces the stored project, which would reset the iid counter
        // and the head this world's merge request was opened against.
        ...(options.codeowners === undefined ? {} : { codeowners: options.codeowners }),
      },
      ...(options.gitProjects ?? []).map((path) => ({ path, defaultBranch: 'main' })),
    ],
    ...(options.gitUsers === undefined ? {} : { users: options.gitUsers }),
  });
  const tickets = createFakeTaskManagement({
    integrationId: TICKETS_INTEGRATION_ID,
    tickets: options.tickets ?? [],
    ...(options.ticketStatuses === undefined ? {} : { statuses: options.ticketStatuses }),
  });
  // The chat provider the notification band posts through (WP-32). Only the far side of the HTTP
  // call is a double: the rows, the decryption, the strict config parse, the channel the loader
  // reads off the declared key and the redactor composition are all production code.
  const chat = createFakeCommunication({
    integrationId: CHAT_INTEGRATION_ID,
    channels: [CHAT_CHANNEL],
  });
  // S-31.5: the personal notification channel's one delivered log, shared by every adapter.
  const personalSent: (NotificationMessage & { readonly message_id: string })[] = [];
  // WP-89: the bug pre-fetch's two doubles, empty unless the test seeds them.
  const errorTracker = createFakeObservabilityErrors({
    integrationId: ERRORS_INTEGRATION_ID,
    issues: options.observability?.errors ?? [],
  });
  const logStore = createFakeObservabilityLogs({
    integrationId: LOGS_INTEGRATION_ID,
    streams: options.observability?.logs?.streams ?? [],
  });

  // The merge request the scenarios report, opened before any ticket so a case can seed its diff and
  // pipeline. Since WP-138 a task has the merge request its Developer run's `open_mr` recorded: the
  // harness makes that call through the production port (the fake Claude runner calls no tool, its
  // divergence 6) and hands this one to the first task that reaches it (`handSeededMergeRequest`),
  // so the tool adopts it. It is opened on the branch of the case's first ticket, or `ACME-1`'s.
  const branch = taskBranchName(options.seedTicketKey ?? options.tickets?.[0]?.key ?? 'ACME-1');
  const seededMr = await git.openMergeRequest({
    project: GIT_PROJECT,
    branch: options.seedMergeRequest === false ? 'agentic/harness-unused' : branch,
    target: options.defaultBranch ?? 'main',
    title: 'Draft: sum the invoice footer',
    description: 'Opened by the developer stage.',
    draft: true,
    labels: ['agentic'],
    reviewers: [],
    remove_source_branch: true,
  });
  /*
   * The merge request's changed files (WP-81). The CI gate's tamper check reads them whenever the
   * pipeline is terminal, and the fake opens a merge request with **no** files — which is *not yet
   * computed* to the gate, so it would wait and then escalate. One ordinary file that no default
   * protected path, manifest or risk class covers; a case that is about the diff seeds its own.
   */
  git.setDiff({
    project: GIT_PROJECT,
    iid: seededMr.ref.iid,
    files: [{ path: 'src/totals.ts', diff: '@@ -1 +1 @@\n-a\n+b' }],
  });
  if (options.ciStatus !== null) {
    git.setPipeline({
      project: GIT_PROJECT,
      headSha: seededMr.head_sha,
      status: options.ciStatus ?? 'success',
      jobs: ciJobsOf(options),
    });
  }
  const world: SeededWorld = {
    mr: { iid: seededMr.ref.iid, url: seededMr.web_url, headSha: seededMr.head_sha },
    branch,
  };
  const scenarios = options.scenarios(world);

  const specs: RunSpec[] = [];

  const fake = runnerAdapters.createFakeClaudeRunner({
    sink: { append: async () => {} },
    clock: { now: () => Date.now(), setTimer: () => () => {} },
    select: (spec) => {
      /**
       * The key is the stage, **or the question the prompt carries** for a run with no stage
       * (WP-31, standing rule 82). `askScenarioKey` reads it out of the assembled prompt's
       * `ask_question` block, so an ask scripted here is scripted against bytes the planner
       * actually produced — a stage-keyed table cannot express a stage-less run at all.
       */
      const key = runnerAdapters.askScenarioKey(spec) ?? spec.stage ?? '';
      const scenario = options.scenarioFor?.(spec, world) ?? scenarios[key];
      if (scenario === undefined) {
        throw new runnerAdapters.FakeScenarioError(`no scenario for "${key}"`);
      }
      return {
        events: transcriptFor(
          spec.runId,
          new Date().toISOString(),
          `${spec.stage ?? 'the ask'} did its work`,
        ),
        status: 'completed',
        terminalReason: 'success',
        numTurns: 3,
        usage: {
          input_tokens: 1200,
          output_tokens: 400,
          cache_write_5m_tokens: 0,
          cache_write_1h_tokens: 0,
          cache_read_tokens: 0,
        },
        modelUsage: [],
        cost: { usd: scenario.costUsd ?? 0.4, is_estimate: false, price_list_id: null },
        structuredOutput: scenario.structuredOutput,
        error: null,
      };
    },
  });
  /**
   * Every `kb_search` the harness's runs made, through the **production** `PlatformToolPort`.
   *
   * The fake Claude runner does not call platform tools (its divergence 6), so the call is made
   * here, from inside `start`, with the `PlatformToolContext` the real runner would build from the
   * spec. That is what makes "`kb_search` is callable from a run" an assertion about the composition
   * rather than about a unit: the port, the PostgreSQL knowledge store and the pool all come from
   * `composePipeline`, and the only double is the thing standing in for the model.
   */
  /**
   * **Which task the seeded merge request belongs to** (WP-138). The harness opens it before any
   * ticket arrives (the scenarios report it, and many cases seed its diff and pipeline), on the
   * branch of the case's first ticket; since WP-138 a task has the merge request its Developer run
   * opened or adopted on **its own** branch. So the first task to reach a Developer run is handed
   * the seeded one — moved to that task's branch if it is not there already — and `open_mr` adopts
   * it (the provider refuses the duplicate; it is the binding's own and targets the default
   * branch). Every later task opens a fresh one, which gets the seeded one's CI ({@link
   * mirrorSeededCi}). `null` when the case seeded none to hand over.
   */
  let seededOwner: string | null = options.seedMergeRequest === false ? 'nobody' : null;
  const taskBranchOf = async (spec: RunSpec): Promise<string> => {
    if (spec.checkoutRef !== null && spec.checkoutRef !== undefined) {
      return spec.checkoutRef;
    }
    const rows = await pool.query<{ ticket_key: string }>(
      'select ticket_key from tasks where id = $1',
      [spec.taskId],
    );
    return taskBranchName(rows.rows[0]?.ticket_key ?? 'ACME-1');
  };
  const handSeededMergeRequest = async (spec: RunSpec, branch: string): Promise<void> => {
    if (seededOwner === null) {
      seededOwner = spec.taskId;
      if (branch !== world.branch) {
        git.setMergeRequestSourceBranch({ project: GIT_PROJECT, iid: world.mr.iid, branch });
      }
    }
  };
  /**
   * A merge request the tool opened **fresh** gets what the seeded one has: one ordinary changed
   * file and, unless the case asked for no pipeline, the same pipeline — the CI the agent's push
   * would have started.
   */
  const mirrorSeededCi = async (iid: number): Promise<void> => {
    if (iid === world.mr.iid) {
      return;
    }
    git.setDiff({
      project: GIT_PROJECT,
      iid,
      files: [{ path: 'src/totals.ts', diff: '@@ -1 +1 @@\n-a\n+b' }],
    });
    if (options.ciStatus === null) {
      return;
    }
    const live = await git.getMergeRequest({
      provider: FAKE_GIT_PROVIDER_ID,
      project_path: GIT_PROJECT,
      iid,
      url: world.mr.url,
    });
    git.setPipeline({
      project: GIT_PROJECT,
      headSha: live.head_sha,
      status: options.ciStatus ?? 'success',
      jobs: ciJobsOf(options),
    });
  };
  /**
   * The record `open_mr` writes (`tasks.recordMergeRequest`, through the production store), for
   * the two kinds of Developer run whose call the harness cannot make through the port: a run of
   * the `real-over-fake-cli` mode — the scripted CLI calls no MCP tool — and a shadow run a case
   * opted into with {@link StartPipelineOptions.shadowMergeRequests}. It does what the tool does on
   * the fake: adopt the open merge request of the task's branch, or open one.
   */
  const recordAsTheToolWould = async (spec: RunSpec): Promise<void> => {
    const shadow = spec.mode === 'shadow';
    if (
      !spec.platformTools.includes('open_mr') ||
      options.openMergeRequests === false ||
      (shadow && (options.shadowMergeRequests ?? '').length === 0)
    ) {
      return;
    }
    const store = pipelineAdapters.createPostgresPipelineStore({ templates: SHIPPED_TEMPLATES });
    if (shadow) {
      // The opted-in kindness, as stated on the option: every shadow task records the seeded one,
      // which is what each of their scripted `ImplementationNotes` reports.
      await inbound.unitOfWork.transaction(async (scope) => {
        await store.tasks.recordMergeRequest(scope.tx, spec.taskId as Id, {
          provider: FAKE_GIT_PROVIDER_ID,
          project_path: GIT_PROJECT,
          iid: world.mr.iid,
          url: world.mr.url,
          branch: world.branch,
          head_sha: world.mr.headSha,
        });
      });
      return;
    }
    const branch = await taskBranchOf(spec);
    await handSeededMergeRequest(spec, branch);
    const existing = await git.findOpenMergeRequest(GIT_PROJECT, branch);
    const mr =
      existing ??
      (await git.openMergeRequest({
        project: GIT_PROJECT,
        branch,
        target: options.defaultBranch ?? 'main',
        title: 'Draft: the harness’s stand-in for open_mr',
        description: 'Opened by the e2e harness for a run that cannot call the tool.',
        draft: true,
        labels: ['agentic'],
        reviewers: [],
        remove_source_branch: true,
      }));
    if (existing === null) {
      await mirrorSeededCi(mr.ref.iid);
    }
    await inbound.unitOfWork.transaction(async (scope) => {
      await store.tasks.recordMergeRequest(scope.tx, spec.taskId as Id, {
        provider: FAKE_GIT_PROVIDER_ID,
        project_path: GIT_PROJECT,
        iid: mr.ref.iid,
        url: mr.web_url,
        branch,
        head_sha: mr.head_sha,
      });
    });
  };
  const kbSearchCalls: Promise<KbSearchCall>[] = [];
  /** Every `open_mr` answer the Developer runs got through the production port (WP-138). */
  const openMrAnswers: { readonly stage: string; readonly answer: JsonValue }[] = [];
  const runner = (tools: PlatformToolPort): ClaudeRunner => ({
    start: (spec, hooks) => {
      specs.push(spec);
      const toolContext = {
        runId: spec.runId,
        taskId: spec.taskId,
        projectId: spec.projectId,
        mode: spec.mode,
        signal: new AbortController().signal,
        redactor: exactSecretRedactor([]),
      };
      // WP-138: the developer's `open_mr`, through the production port, before the run reports.
      const opens =
        options.openMergeRequests !== false &&
        spec.platformTools.includes('open_mr') &&
        spec.mode !== 'shadow';
      const opened = opens
        ? taskBranchOf(spec)
            .then((branch) => handSeededMergeRequest(spec, branch))
            .then(() =>
              tools.openMergeRequest(
                {
                  title: `${spec.stage ?? 'the run'} change`,
                  description: 'Opened by the developer stage of the e2e harness.',
                },
                toolContext,
              ),
            )
            .then(async (answer: JsonValue) => {
              openMrAnswers.push({ stage: spec.stage ?? '', answer });
              const opened = answer as { status?: string; iid?: number };
              if (opened.status === 'opened' && opened.iid !== undefined) {
                await mirrorSeededCi(opened.iid);
              }
            })
        : recordAsTheToolWould(spec);
      const query = options.kbSearchQuery;
      if (query !== undefined && spec.platformTools.includes('kb_search')) {
        kbSearchCalls.push(
          tools
            .kbSearch(
              { query },
              {
                runId: spec.runId,
                taskId: spec.taskId,
                projectId: spec.projectId,
                mode: spec.mode,
                signal: new AbortController().signal,
              },
            )
            .then((result: JsonValue) => ({ stage: spec.stage ?? '', result })),
        );
      }
      const before = options.beforeReport?.(spec, tools);
      if (before !== undefined) {
        // The scenario is picked when the fake starts, so the fake starts once the model's own
        // work is done; the handle stands in for it until then.
        const started = before.then(() => fake.start(spec, hooks));
        return {
          runId: spec.runId,
          sessionId: null,
          outcome: opened.then(() => started).then((handle) => handle.outcome),
          steer: async (message) => (await started).steer(message),
          stop: async (stop) => (await started).stop(stop),
        };
      }
      if (!opens && !(spec.mode === 'shadow' && (options.shadowMergeRequests ?? '').length > 0)) {
        return fake.start(spec, hooks);
      }
      // The run's outcome waits for the tool's answer, as a real run's `result` follows its tool
      // calls; a refusal fails the harness loudly rather than a run that reported a merge request.
      const handle = fake.start(spec, hooks);
      return { ...handle, outcome: opened.then(() => handle.outcome) };
    },
  });

  if (options.workpadDelayMs !== undefined) {
    const upsert = tickets.upsertWorkpad.bind(tickets);
    (tickets as { upsertWorkpad: typeof tickets.upsertWorkpad }).upsertWorkpad = async (
      ref,
      marker,
      markdown,
    ) => {
      await new Promise((resolve) => setTimeout(resolve, options.workpadDelayMs));
      return upsert(ref, marker, markdown);
    };
  }

  if (options.gitReadLatency !== undefined) {
    const { gitReadLatency } = options;
    const head = git.getBranchHead.bind(git);
    const protectedBranch = git.isBranchProtected.bind(git);
    const slow = git as {
      getBranchHead: typeof git.getBranchHead;
      isBranchProtected: typeof git.isBranchProtected;
    };
    slow.getBranchHead = async (project, branch) => {
      await gitReadLatency();
      return head(project, branch);
    };
    slow.isBranchProtected = async (project, branch) => {
      await gitReadLatency();
      return protectedBranch(project, branch);
    };
  }

  /**
   * Each process's own view of the one fake git provider, recording which process made each call
   * (WP-72). A `Proxy` rather than a copy, so every method is the fake's own, bound to the fake —
   * the recording is the only thing it adds.
   */
  const gitCalls: GitCall[] = [];
  const recordingGit = (processName: string): GitProviderPort =>
    new Proxy(git, {
      get: (target, property, receiver) => {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof value !== 'function') {
          return value;
        }
        return (...args: unknown[]) => {
          const first = args[0];
          const ref =
            typeof first === 'object' && first !== null && 'iid' in first
              ? {
                  iid: (first as { iid?: unknown }).iid,
                  head_sha: (first as { head_sha?: unknown }).head_sha ?? null,
                }
              : null;
          const call: { -readonly [K in keyof GitCall]: GitCall[K] } = {
            process: processName,
            method: String(property),
            ref,
            atMs: Date.now(),
            outcome: 'pending',
          };
          gitCalls.push(call);
          let result: unknown;
          try {
            result = (value as (...parameters: unknown[]) => unknown).apply(target, args);
          } catch (error) {
            call.outcome = 'threw';
            throw error;
          }
          if (result instanceof Promise) {
            // A branch of its own that only records: the caller still awaits (and handles) the
            // promise it is given. Its rejection handler also handles the fake's rejection, so a
            // product call that drops a rejected provider promise no longer surfaces in e2e as an
            // unhandled rejection — this recording swallows that signal.
            result.then(
              () => {
                call.outcome = 'answered';
              },
              () => {
                call.outcome = 'threw';
              },
            );
          } else {
            call.outcome = 'answered';
          }
          return result;
        };
      },
    });

  // The fakes reach the pipeline the way a real provider does: through the registry, resolved by
  // the `provider` column of the seeded `integrations` row (WP-15a).
  const registryFor =
    (processName: string) =>
    (registryOptions: PipelineProviderRegistryOptions): IntegrationRegistry =>
      createIntegrationRegistry([
        fakeGitRegistration({
          port: recordingGit(processName),
          token: GIT_BINDING_TOKEN,
          ...(options.gitRunCredentials === true ? { runCredentials: true } : {}),
        }),
        fakeTaskManagementRegistration({ port: tickets, token: TICKET_BINDING_TOKEN }),
        // WP-89: registered always, bound only when a test seeds them — a registration is not a
        // binding, and the pre-fetch reads the `bindings` table.
        fakeErrorsRegistration({ port: errorTracker, token: ERRORS_BINDING_TOKEN }),
        fakeLogsRegistration({ port: logStore, token: LOGS_BINDING_TOKEN }),
        // S-31.5: the personal notification channel, built per call by the production opener.
        fakeNotificationRegistration({ log: personalSent }),
        ...(options.sentry === undefined
          ? []
          : [
              createSentryRegistration({
                clock: registryOptions.clock,
                fetch: options.sentry.fetch,
              }),
            ]),
        options.slack === undefined
          ? fakeCommunicationRegistration({ port: chat, token: CHAT_BINDING_TOKEN })
          : // WP-43: the production registration, with the process's clock and timer, over the
            // fake's two network edges — exactly what `createPipelineProviderRegistry` builds.
            createSlackRegistration({
              clock: registryOptions.clock,
              timer: registryOptions.timer,
              fetch: options.slack.fetch,
              connect: options.slack.connect,
            }),
        ...(options.telegram === undefined
          ? []
          : [
              createTelegramRegistration({
                fetch: (url, init) =>
                  (options.telegram as NonNullable<typeof options.telegram>).fetch(
                    url,
                    init,
                    processName,
                  ),
              }),
            ]),
      ]);

  /**
   * The `real-over-fake-cli` half (WP-15g): a provisioner whose process is a scripted CLI, and the
   * production runner above it.
   *
   * Built unconditionally so the closure is one shape, and only *passed* in that mode — passing both
   * seams would let `composition.runner` win and the mode would silently be the old one.
   */
  const scripted = scriptedWorkspaces(
    (stage, spec) => {
      const scenario = options.scenarioFor?.(spec, world) ?? scenarios[stage];
      if (scenario === undefined) {
        throw new Error(`no scenario for stage "${stage}"`);
      }
      return scenario;
    },
    async (spec) => {
      specs.push(spec);
      // WP-138: the scripted CLI calls no MCP tool, so the record `open_mr` writes is made here.
      await recordAsTheToolWould(spec);
      await options.onAgentSpec?.(spec);
    },
  );
  /**
   * One `apps/server` process of this harness — the primary, or one {@link PipelineE2E.addProcess}
   * starts beside it (WP-72). Every process gets the same environment, the same doubles and the
   * same scenarios; what differs is its `ROLE`, its runner and its view of the git fake.
   */
  const startProcess = async (proc: {
    readonly name: string;
    readonly role: string | undefined;
    readonly agent: 'fake-runner' | 'real-over-fake-cli' | 'none' | undefined;
    readonly label: string;
    readonly database: MigratedDatabase | undefined;
    readonly pipeline: null | undefined;
    readonly env: Readonly<Record<string, string>> | undefined;
    readonly logDestination?: AddProcessOptions['logDestination'];
    readonly mintsRunCredentials?: boolean;
  }): Promise<Instance> => {
    const realRunner = proc.agent === 'real-over-fake-cli';
    const minting = realRunner && proc.mintsRunCredentials === true;
    const noRunner = proc.agent === 'none';
    return startInstance({
      label: proc.label,
      ...(proc.role === undefined ? {} : { role: proc.role }),
      ...(proc.database === undefined ? {} : { database: proc.database }),
      ...(proc.logDestination === undefined ? {} : { logDestination: proc.logDestination }),
      env: {
        APP_SECRET_KEY,
        // Turn the instance's own timers down rather than sleeping in the assertions.
        APP_JOBS_POLL_INTERVAL_SECONDS: '0.5',
        APP_DISPATCH_POLL_INTERVAL_MS: '25',
        // One connection above `instance.ts`'s exact floor, which that file reads off
        // `requiredPoolConnections` (WP-56) — derived here from the same number rather than
        // spelled, so a worker added to `POOL_RESERVATIONS` moves both lines at once.
        APP_DB_POOL_MAX: String(ROLE_ALL_POOL_FLOOR + 1),
        // The credential `composeAgentRunner` refuses to compose a runner without in `api` mode. It
        // is planted rather than absent precisely so the redaction assertions have something to
        // look for.
        ...(realRunner ? { ANTHROPIC_API_KEY: PLANTED_MODEL_KEY } : {}),
        // WP-51's allow-list is closed by default; the fake Slack's host is declared, and nothing
        // else.
        ...(options.slack === undefined ? {} : { APP_INTEGRATION_HOSTS: SLACK_E2E_HOST }),
        ...options.env,
        ...proc.env,
      },
      // No `auditLog` and no `idempotency`: the instance builds both from its own pool (WP-15b).
      pipeline:
        proc.pipeline === null
          ? null
          : {
              registry: registryFor(proc.name),
              ...(realRunner && !minting ? { workspaces: scripted.provisioner } : {}),
              ...(minting
                ? {
                    mintingWorkspaces: (minter: launcherAdapters.RunGitCredentialMinter) =>
                      mintingProvisioner(scripted.provisioner, minter, () => ({
                        repoUrl: `https://git.example.test/${GIT_PROJECT}.git`,
                        defaultBranch: 'main',
                        projectPath: GIT_PROJECT,
                        gitHost: 'git.example.test',
                        branchPatterns: ['agentic/*'],
                        containerEnv: {},
                      })),
                  }
                : {}),
              ...(realRunner || noRunner ? {} : { runner }),
              ...(options.jobs === undefined ? {} : { jobs: options.jobs }),
            },
    });
  };

  const instance = await startProcess({
    name: options.processName ?? 'primary',
    role: options.role,
    agent: options.agent,
    label: options.label ?? 'pipeline',
    database: options.reuse?.database,
    pipeline: undefined,
    env: undefined,
  });
  /** Started by `addProcess`, stopped before the primary — which owns the database. */
  const added: Instance[] = [];

  const pool = createTestPool(instance.database.connectionString, { max: 4 });
  const { projectId, userId } =
    options.seedProject === false
      ? // The wizard creates the project; `projectId` is meaningless in this mode and the one file
        // that uses it (`test/e2e/onboarding/wizard.e2e.test.ts`) reads the id the command answered
        // with instead.
        { projectId: '' as Id, userId: '' as Id }
      : options.reuse === undefined
        ? await seedWorld(
            pool,
            options.config ?? {},
            options.slack === undefined ? 'fake' : 'slack',
            options.observability,
            options.storedDefaultBranch ?? options.defaultBranch ?? 'main',
          )
        : { projectId: options.reuse.projectId, userId: options.reuse.projectId };

  // An inbound adapter's half of the append: a webhook endpoint writes the normalised events in a
  // transaction of its own and the instance's outbox worker picks them up. WP-15a does not build
  // that endpoint, so the harness performs the same append.
  const inbound = eventingAdapters.createEventing({
    pool,
    connectionString: instance.database.connectionString,
    config: { maxConcurrency: 1 },
  });

  const stuckDispatch = async (): Promise<string | null> => {
    const { rows } = await pool.query<{ event_position: string; error: string | null }>(
      'select event_position, error from event_dispatch where error is not null order by event_position',
    );
    const stuck = rows[0];
    return stuck === undefined
      ? null
      : `event ${stuck.event_position} is stuck in the dispatch queue: ${stuck.error ?? 'no error recorded'}`;
  };

  const deliverTo = async (
    provider: string,
    integrationId: Id,
    delivery: { readonly headers: Readonly<Record<string, string>>; readonly body: string },
  ): Promise<{ readonly status: number; readonly body: unknown }> => {
    const response = await fetch(`${instance.baseUrl}/webhooks/${provider}/${integrationId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...delivery.headers },
      body: delivery.body,
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? null : JSON.parse(text) };
  };

  const task = async (): Promise<TaskSnapshot> => {
    const { rows } = await pool.query<TaskSnapshot>(
      `select id, state, current_stage, cost_actual, size, estimate_usd, iteration_counters,
              stage_attempts, template, ticket_snapshot, ticket_snapshot_at
         from tasks order by created_at limit 1`,
    );
    const row = rows[0];
    if (row === undefined) {
      throw new Error('no task was created');
    }
    return row;
  };

  return {
    instance,
    addProcess: async (proc) => {
      const started = await startProcess({
        name: proc.name,
        role: proc.role,
        agent: proc.agent,
        label: `${options.label ?? 'pipeline'}-${proc.name}`,
        database: instance.database,
        pipeline: proc.pipeline,
        env: proc.env,
        logDestination: proc.logDestination,
        ...(proc.mintsRunCredentials === undefined
          ? {}
          : { mintsRunCredentials: proc.mintsRunCredentials }),
      });
      added.push(started);
      return started;
    },
    gitCalls: () => [...gitCalls],
    world,
    database: instance.database,
    git,
    tickets,
    chat,
    personalSent,
    errors: errorTracker,
    projectId,
    userId,
    specs,
    agentRuns: scripted.runs,
    workspaceReleases: scripted.releases,
    transcript: async () => {
      const { rows } = await pool.query<TranscriptRow>(
        `select run_id, seq, kind, payload, search_text, redaction_count, size_bytes
           from run_messages order by created_at, seq`,
      );
      return rows;
    },
    proposals: async () => {
      const { rows } = await pool.query<ProposalRow>(
        `select id, target_path, delta, significance::float8 as significance, status::text as status,
                task_id, run_id, evidence, applied_commit_sha, decided_by
           from kb_proposals order by created_at, id`,
      );
      return rows;
    },
    artifactData: async (artifactType) => {
      const { rows } = await pool.query<{ data: unknown }>(
        `select data from artifacts where type = $1::artifact_type
          order by version desc limit 1`,
        [artifactType],
      );
      return rows[0]?.data ?? null;
    },
    artifactRedactionCount: async (artifactType) => {
      const { rows } = await pool.query<{ redaction_count: number | null }>(
        `select redaction_count from artifacts where type = $1::artifact_type
          order by version desc limit 1`,
        [artifactType],
      );
      return rows[0]?.redaction_count ?? null;
    },
    runPromptRow: async (stage) => {
      const { rows } = await pool.query<{
        system_prompt: string | null;
        user_prompt: string | null;
        redaction_count: number;
      }>(
        `select r.system_prompt, r.user_prompt, r.redaction_count
           from runs r join task_stages s on s.id = r.task_stage_id
          where s.stage = $1
          order by r.created_at desc limit 1`,
        [stage],
      );
      const row = rows[0];
      return row === undefined
        ? null
        : {
            systemPrompt: row.system_prompt,
            userPrompt: row.user_prompt,
            redactionCount: row.redaction_count,
          };
    },
    costRows: async () => {
      const entries = await pool.query<CostRows['entries'][number]>(
        `select run_id, task_id, stage, model, usd::float8 as usd, is_estimate
           from cost_entries order by created_at, id`,
      );
      const rollups = await pool.query<CostRows['rollups'][number]>(
        `select template, stage, model, day::text as day, mode::text as mode, runs,
                usd::float8 as usd, wall_ms::int as wall_ms, turns
           from cost_rollup_daily order by day, template, stage, model, mode`,
      );
      const modelUsage = await pool.query<CostRows['modelUsage'][number]>(
        `select run_id, model, input_tokens::int as input_tokens,
                usd_reported::float8 as usd_reported, usd_estimated::float8 as usd_estimated
           from run_model_usage order by run_id, model`,
      );
      const windows = await pool.query<CostRows['windows'][number]>(
        `select budget_id, to_char(window_start at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                  as window_start,
                spent_usd::float8 as spent_usd, notified_pct
           from budget_windows order by budget_id, window_start`,
      );
      return {
        entries: entries.rows,
        rollups: rollups.rows,
        modelUsage: modelUsage.rows,
        windows: windows.rows,
      };
    },
    seedBudget: async (input) => {
      const inserted = await pool.query<{ id: string }>(
        `insert into budgets (scope, scope_id, "window", limit_usd, notify_pct)
         values ($1, $2, $3, $4, '{50,80}') returning id`,
        [input.scope, input.scope === 'org' ? null : projectId, input.window, input.limitUsd],
      );
      const budgetId = inserted.rows[0]?.id as string;
      if (input.spentUsd !== undefined) {
        await pool.query(
          `insert into budget_windows (budget_id, window_start, spent_usd) values ($1, $2, $3)`,
          [
            budgetId,
            input.windowStart ?? new Date().toISOString().slice(0, 8) + '01T00:00:00Z',
            input.spentUsd,
          ],
        );
      }
      return budgetId;
    },
    seedBudgetWindow: async (input) => {
      await pool.query(
        `insert into budget_windows (budget_id, window_start, spent_usd) values ($1, $2, $3)
           on conflict (budget_id, window_start) do update set spent_usd = excluded.spent_usd`,
        [input.budgetId, input.windowStart, input.spentUsd],
      );
    },
    setOrganisationTimezone: async (timezone) => {
      await pool.query(
        `update organizations set timezone = $1
          where id = (select org_id from projects where id = $2)`,
        [timezone, projectId],
      );
    },
    kbSearches: async () => Promise.all(kbSearchCalls),
    openMrAnswers: () => [...openMrAnswers],
    auditRows: async () => {
      const { rows } = await pool.query<IntegrationActionRow>(
        `select action, status, project_id, task_id, redaction_count, attempts, payload
           from integration_actions order by created_at, id`,
      );
      return rows;
    },
    publish: async (events) => {
      await inbound.unitOfWork.transaction(async (scope) => scope.events.append(events));
    },
    settle: async (what, predicate) => {
      const deadline = Date.now() + SETTLE_TIMEOUT_MS;
      let last: TaskSnapshot | null = null;
      for (;;) {
        const stuck = await stuckDispatch();
        if (stuck !== null) {
          throw new Error(`${stuck} (waiting for ${what})`);
        }
        last = await task().catch(() => null);
        if (last !== null && predicate(last)) {
          return last;
        }
        if (Date.now() > deadline) {
          throw new Error(
            `the pipeline never reached ${what}; the task is ${
              last === null
                ? 'not created'
                : `state=${last.state} stage=${last.current_stage ?? 'none'}`
            }`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
      }
    },
    waitFor: async (what, check) => {
      const deadline = Date.now() + SETTLE_TIMEOUT_MS;
      for (;;) {
        const stuck = await stuckDispatch();
        if (stuck !== null) {
          throw new Error(`${stuck} (waiting for ${what})`);
        }
        if (await check()) {
          return;
        }
        if (Date.now() > deadline) {
          const snapshot = await task().catch(() => null);
          throw new Error(
            `the pipeline never reached ${what}; the task is ${
              snapshot === null
                ? 'not created'
                : `state=${snapshot.state} stage=${snapshot.current_stage ?? 'none'}`
            }`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
      }
    },
    events: async () => {
      // `actor` and `cause_event_id` are read too: WP-15c's recovery is identified by the **system
      // actor** it stamps on a re-emitted `ticket.matched`, and a test that could not see the actor
      // could not tell a re-emission from the delivery that preceded it.
      const { rows } = await pool.query<{ id: string; payload: unknown; type: string }>(
        'select id, type, payload, actor, cause_event_id from events order by position',
      );
      return rows as unknown as readonly DomainEvent[];
    },
    task,
    awaitingDispatch: async (eventId) => {
      const { rows } = await pool.query<{ pending: number }>(
        `select count(*)::int as pending
           from event_dispatch d join events e on e.position = d.event_position
          where e.id = $1`,
        [eventId],
      );
      return (rows[0]?.pending ?? 0) > 0;
    },
    taskCount: async () => {
      const { rows } = await pool.query<{ count: number }>('select count(*)::int from tasks');
      return rows[0]?.count ?? 0;
    },
    seedIntegrations: async (id) => seedIntegrations(pool, id, true),
    query: async (sql, params) => {
      const { rows } = await pool.query(sql, params === undefined ? undefined : [...params]);
      return rows as never;
    },
    deliver: async (delivery) =>
      deliverTo(FAKE_TASK_MANAGEMENT_PROVIDER_ID, TICKETS_INTEGRATION_ID, delivery),
    deliverGit: async (delivery) => deliverTo(FAKE_GIT_PROVIDER_ID, GIT_INTEGRATION_ID, delivery),
    deliverChat: async (delivery) =>
      deliverTo(
        options.slack === undefined ? 'fake-communication' : 'slack',
        CHAT_INTEGRATION_ID,
        delivery,
      ),
    inbox: async () => {
      const { rows } = await pool.query<{
        provider: string;
        delivery_id: string;
        verified: boolean;
      }>('select provider, delivery_id, verified from inbox order by received_at');
      return rows;
    },
    stop: async () => {
      await inbound.stop();
      await pool.end();
      // The added processes first and in reverse: none of them owns the database, and the
      // primary's `stop` drops it.
      for (const other of added.splice(0).reverse()) {
        await other.stop();
      }
      await instance.stop();
    },
  };
};

/** An inbound event as a provider adapter would append it. */
let stream = 0;
export const inboundEvent = <T extends DomainEvent['type']>(
  type: T,
  payload: Extract<DomainEvent, { type: T }>['payload'],
): DomainEvent => {
  stream += 1;
  const suffix = stream.toString(16).padStart(12, '0');
  return domainEventSchemasByType[type].parse({
    id: `00000000-0000-4000-9000-${suffix}`,
    stream_type: 'project',
    stream_id: `00000000-0000-4000-8000-${suffix}`,
    stream_seq: 1,
    correlation_id: null,
    cause_event_id: null,
    actor: {
      kind: 'integration',
      integration_id: TICKETS_INTEGRATION_ID,
      provider: 'fake-task-management',
    },
    occurred_at: new Date().toISOString(),
    type,
    payload,
  }) as DomainEvent;
};
