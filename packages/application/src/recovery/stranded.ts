/**
 * The lost-wake-up class, as **one pass over a table of sites** — PROGRESS backlog **101**, which
 * carries entries **20**, **36**, **84**, **101** and **106** as five instances of one cause
 * (WP-36's criterion 10, completed at WP-48).
 *
 * ## The cause, once
 *
 * A row is committed and the job that continues it is enqueued on the **next line**, because
 * `Jobs.enqueue` does not join a transaction (TD-004). A process that dies in that window leaves
 * the row with nothing to move it: a `history_bootstrap_batches` row at `collecting` with no chunks,
 * a `task_asks` row `pending` for ever. Nothing re-emits it, nothing retries it, and nothing logs
 * it — `EventBus` logs only the case where a callback *threw*.
 *
 * ## Eighteen sites, sixteen of them here, and the other two named rather than silently absent
 *
 * | site | entry | what is lost | where the recovery is |
 * |---|---|---|---|
 * | history bootstrap, `collect` | **101** | the whole batch, permanently | **here** — `history_bootstrap` below |
 * | history bootstrap, `record` | **106** | one mining run's findings, and the batch never completes | **here** — `history_record` below |
 * | curation, `artifact.created` | **36** | one task's proposals | **here** — `knowledge_curation` below |
 * | ask-the-task | **84** | one question, pending for ever | **here** — `task_ask` below |
 * | a run nothing is driving | **109** | the run's row *and its budget reservation*, for ever | **here** — `run_lease`, in `./run-lease.ts` |
 * | intake, a matched ticket | **20** | one task never starts | `pipeline/intake-reconcile.ts`, and it stays there |
 * | a deadline's timer (WP-56) | **161** | a question or take-over waits for ever (an approval has no deadline since S-27.1) | **here** — `deadline`, in `./deadline.ts`, which also backfills the questions **162** names |
 * | a stage's `stage.execute` job (every `enqueueStage` site — WP-108 read all eighteen) | **320** | a task at an agent or gate stage with no job and no run, `active` for ever; a discovery task also blocks every re-evaluation | **here** — `stranded_stage`, in `./stranded-stage.ts`, which also finds a `stage.execute` job that spent every pg-boss retry (**325**) |
 * | a reminder's timer (WP-84) | **291** | BD-006's one reminder before a question's escalation, and an approval's next of five (S-27.1) | **here** — `deadline_reminder`, the fourth row of `./deadline.ts` (WP-108), which also reminds a backfilled question and one open before reminders existed |
 * | a rework's close (WP-59) | **178** | a rejected merge request stays open, detached from every task | **here** — `superseded_mr`, in `./superseded-mr.ts` |
 * | a deferred dependency-gate ending (WP-67) | **240** | a question nobody asks, or a block nobody applies, on an `active` task | **here** — `deferred_dependency`, in `./deferred-dependency.ts` (WP-84) |
 * | a knowledge apply that failed or never ran (WP-124) | **366** | a change a human accepted, never committed; the proposal reads approved for ever | **here** — `knowledge_apply`, in `./knowledge-apply.ts`: one apply per project under a mark, then `apply_failed` with a reason on the proposal queue |
 * | a discovery run's recording that failed or never ran (WP-124) | **366** | a paid run's readiness evaluation and drafted pages | **here** — `discovery_record`, in `./discovery-record.ts`: the recording job once more under a mark, then the discovery task escalates with a brief |
 * | a bound-and-escalate job whose last try **expired** rather than threw (WP-156) | **421** | a person waits on an escalation the wrapper never made: pg-boss fails an expired job without its handler throwing | **here** — `expired_job`, in `./expired-job.ts`: the task escalated once per job id under a mark, never re-enqueued |
 * | an offer written before WP-278 (S-22.19) | **887** | a worker reads its null `workers_from` as *never* and it has no `expires_at`: on a core with no server runner it waits for ever | **here** — `run_offer_reroute`, in `./offer-timeout.ts`: routed from the project's effective setting, once, bounded by the columns it writes |
 * | an agent run's offer nobody claimed (WP-278) | — | the task's stage entry, held by an open offer for ever (a `workers_only` project with no worker, a `server_only` one with no runner) | **here** — `run_offer_timeout`, in `./offer-timeout.ts`: past its `expires_at` the offer is withdrawn, its run cancelled and the task escalated with *no claimant took this run* (an ask is refused), never re-offered |
 * | a live task created before S-26.1 whose ticket never changed (BACKLOG 1510) | — | its tracker assignee, never read: the held-ticket callout cannot say who holds the ticket | **here** — `owner_backfill`, in `./owner-backfill.ts`: the `owner_sync` duty per claimed attempt (`tasks.owner_backfill_attempts`, at most three, 15 min then 2 h apart), settled by a definitive read or the third failure, at most twenty a pass |
 * | a task waiting at Ready from before S-28.13, or one whose provider said "not mergeable now" (M28 ruling R3b) | — | the platform's own review threads stay open and the page says *ready to merge* while the provider refuses the merge | **here** — `ready_merge_check`, in `./ready-merge-check.ts`: the duty per claimed task, once with no record and again ten minutes after a claim that did not read "mergeable", at most twenty a pass |
 * | a budget approval an earlier build asked on fewer than three finished tasks (S-28.16, M28 ruling B2) | — | a task parked for a person's go-ahead on a mean of one or two tasks, which this build never asks about | **here** — `budget_approval_settle`, in `./budget-approval-settle.ts`: settled through the Approval aggregate as no longer required (`auto_decided`, no decider), the task goes on; one-off because nothing below the floor is asked any more, at most twenty a pass |
 * | a personal notification's `notify_personal` wake-up (S-31.5, TD-039 decision 5) | — | one message to a task's owner: the row stays `pending` and nobody is told | **here** — `personal_notification`, in `./personal-notification.ts`: re-enqueued once ten minutes after its moment (`held_until` when held) under `recovery_attempted_at`, then ended `failed: stranded` once the attempt is older than `pipeline.outbound`'s whole retry window |
 * | a create answer the runner never received (WP-103) | **286** | a run container, sidecar, network and control directory nobody holds a handle for | `./orphan-workspaces.ts`, on **the runner's own timer** at this pass's interval — it needs the launcher client, which only a process configured to run agents holds, while this pass rides a job any worker takes |
 *
 * …plus three rows that are **not** lost wake-ups at all and ride the same pass because each is the
 * other half of one of them: `task_ask_run` (**121**), a question still `pending` whose run is
 * already terminal, and `run_credential` (**155**, WP-77), a terminal run whose git credential
 * nothing confirmed revoked — the runner died between mint and revoke, which is the `run_lease`
 * row's other consequence, or its teardown revoke failed. It enqueues a `pipeline.outbound` duty
 * per address after the pass's reads commit, bounded by the audit row that duty writes;
 * `./run-credential.ts` carries the predicate, the bound and what it does not reach. The third is
 * `notification_repost` (**236** (2), WP-84): a planned-`immediate` notification whose job spent
 * every attempt, re-posted once through its original duty under the same idempotency key —
 * `./notification-repost.ts`.
 *
 * **The run row is a different shape from the re-enqueuing ones, and that is why its body is its
 * own module** (WP-47). Their contract is *"find the row, enqueue the wake-up"*, bounded by an
 * attempt mark; a run whose process vanished has no wake-up to re-enqueue — there is nothing left
 * to wake — so the recovery is an **ending** rather than a retry: `run.failed` with the terminal
 * reason `lease_expired`, and the task escalated. It needs no `recovery_attempted_at` for the same
 * reason, because a terminal run cannot be found by the query twice. It rides this pass because
 * backlog 101's argument is about *timers*: one pass, one interval, one grace period, one pooled
 * connection. `./run-lease.ts` carries the whole of what a missing heartbeat does and does not
 * license anybody to conclude.
 *
 * **Why entry 20 is not a row of this table.** Its remedy is not a re-enqueue: the wake-up it lost
 * was an `afterCommit` callback of an event *handler*, and re-dispatching that event position is
 * skipped by its `handler_executions` record, so the recovery has to append a **new**
 * `ticket.matched` and mark it with a system actor so the next pass can tell a recovery from a
 * fresh match. That is an event-log operation with its own once-per-ticket bound, not a job
 * enqueue, and folding it into a table whose contract is *"find the row, enqueue the wake-up"* would
 * mean either widening the contract until it says nothing or re-deriving the mark. It runs on the
 * **same timer** as this table (`intakeReconcileHandler` calls both), which is what backlog 101 asks
 * for: one pass, one interval, one pool reservation.
 *
 * ## What each row owes: what to look for, how to re-enqueue, **what bounds it**
 *
 * The third of those was missing when this module shipped and is PROGRESS backlog **105**: the pass
 * wrote nothing, so the queries could not tell a row it had already recovered from one it had never
 * seen, and a row whose re-enqueued job *also* failed to move it was re-enqueued on every pass, for
 * ever, at `APP_INTAKE_RECONCILE_INTERVAL_MS` — a minute on the shipped defaults. Idempotency was
 * doing the only bounding, and idempotency bounds the effect of **one duplicate**, not the number of
 * attempts.
 *
 *  - **history bootstrap** (entry 101): a batch at `collecting` with **no chunk rows**, older than
 *    the interval. A second `collect` for a batch that did run creates no second set of tasks:
 *    `collectHistory` refuses a batch whose status is not `collecting`, and `(batch_id,
 *    chunk_index)` is unique. **Bounded** by `history_bootstrap_batches.recovery_attempted_at`
 *    (migration 0032): one attempt, and then — when the batch has not moved a whole ending window
 *    later — the ending backlog 101 named, `markEmpty` with the reason, because a batch nobody can
 *    clear is worse than a batch that says it failed (`history_bootstrap_batches_one_live` makes a
 *    batch stuck at `collecting` a permanent `already_running` for that project).
 *  - **history record** (entry 106, WP-48): a chunk with `recorded_at is null` whose task carries a
 *    `HistoryFindings` artifact older than the interval. A second `record` writes no second set of
 *    proposals: `markChunkRecorded` has `recorded_at is null` in its predicate and the whole
 *    transaction hangs off that claim. **Bounded** by `history_bootstrap_chunks.
 *    recovery_attempted_at` (migration 0036), ending in `abandonChunk` plus `completeIfDone` —
 *    because this loss bricks the project exactly as entry 101's does, one wake-up later: the batch
 *    never completes, and the same unique index then refuses every later bootstrap.
 *  - **curation** (entry 36, WP-48): an artifact of a curated type with **no `knowledge_curations`
 *    row**, older than the interval. That table is the mark the entry said this site could not do
 *    without (standing rule 18 — *a curation that ran and proposed nothing is spelled identically to
 *    one that never ran*), and because it is keyed on the artifact and claimed inside the curation's
 *    own write transaction, it is also what makes a re-enqueue safe: a second delivery writes **one**
 *    set of proposals, not two. **Bounded** by `knowledge_curations.recovery_attempted_at`, ending
 *    in `abandoned_at` with the reason, because a task's proposals are notification-shaped (rule 20)
 *    and a wake-up lost twice is not going to arrive. **A settings refusal is not a lost wake-up**
 *    (WP-125, PROGRESS backlog 356): the curation ran and the project's stored settings refused it,
 *    so it records `settings_refused_at` and clears the attempt in the same statement
 *    (`KnowledgeProposalStore.markCurationRefused`). The row is then found unattempted at every
 *    interval and re-offered until the document parses, and never ended for the refusal; a re-offer
 *    is a settings read and no model call, which is what makes "until it parses" affordable.
 *  - **ask** (entry 84): a `pending` ask **with no run attached**, older than the interval
 *    (`task_asks_pending_idx` exists for exactly this query). `enqueueAsk` is `stately` with
 *    `singletonKey: ask:<id>`, so a redelivered wake-up for a question already in flight collapses
 *    rather than starting a second paid run. **Bounded** by `task_asks.recovery_attempted_at` the
 *    same way, ending in `recordRefusal(failed)` so the thread says the platform could not run it
 *    rather than staying `pending` for ever.
 *
 * **`run_id is null` is the whole of "the wake-up never arrived", and it is a fix rather than a
 * narrowing** (backlog 105). An ask keeps `status = 'pending'` until a run answers it, and
 * `attachRun` fills `run_id` in the transaction that creates that run — so a query that asked only
 * *"pending and old"* found **every** ask whose run was still working after the grace, logged a
 * `warn` that was false about that row, and re-enqueued it. While a run is in flight the singleton
 * key collapses the repeat; but for an ask left `pending` by a run **another writer ended** — a
 * measured case, `ask-pipeline.test.ts`'s *"an ask whose run somebody else ended first"* — nothing
 * collapsed anything and the next pass started a **second paid run**, once a minute, with the ask
 * budget never firing because a run that wrote no answer wrote no `cost_entries` row either.
 *
 * *The residual that fix left is **closed at WP-48**, and this is what closed it*: an ask that is
 * `pending` **with** a run attached is the `task_ask_run` row above. WP-47 gave the *run* half an
 * owner — the `run_lease` sweep ends a run nothing is driving — and nothing turned that ending into
 * an ending for the **question**, so the thread said `pending` for ever (backlog **121**). It is an
 * ending and not a retry for the reason the run row is: the run it was waiting for is over, and
 * starting another would be a new paid run for a question whose asker was told nothing. It needs no
 * attempt mark, because `recordRefusal` moves the ask off `pending` and the query cannot find it
 * twice.
 *
 * ## The grace period is the interval, and that is one knob rather than two
 *
 * `intake-reconcile.ts` carries the reasoning and this module takes it unchanged: *a row that has
 * had a full pass interval to produce its effect and has not*. A row younger than that still has its
 * own job in flight, and re-enqueuing it would race the work it is waiting for.
 *
 * The **ending** window is deliberately not that number — see {@link STRANDED_ENDING_AFTER_MS}.
 */
import type { Id, IsoDateTime } from '@platform/contracts';
import { effortSchema } from '@platform/contracts';
import { enqueueAsk } from '../ask/commands.js';
import { enqueueCuration } from '../knowledge/librarian.js';
import { IMMEDIATE_UNDELIVERED_AFTER_MS } from '../notify/undelivered.js';
import { waitingAggregateOfRow } from '../notify/waiting.js';
import {
  enqueueOrganisationOutbound,
  enqueueOutbound,
  enqueueStage,
  type PipelineOutboundData,
} from '../pipeline/jobs.js';
import type { Jobs } from '../ports/jobs.js';
import { JOB_QUEUES } from '../ports/jobs.js';
import type { Logger } from '../ports/logger.js';
import { silentLogger } from '../ports/logger.js';
import type { Transaction } from '../ports/transaction.js';
import type { UnitOfWork } from '../ports/unit-of-work.js';
import {
  BUDGET_APPROVAL_SETTLE_SITE,
  type BudgetApprovalSettleRecoverySite,
  recoverBudgetApprovalSettle,
} from './budget-approval-settle.js';
import { type DeadlineRecoverySite, recoverDeadlines } from './deadline.js';
import type {
  DeferredDependencyRecoverySite,
  StrandedDeferredDependency,
} from './deferred-dependency.js';
import {
  type DiscoveryRecordRecoverySite,
  recoverStrandedDiscoveryRecords,
  type StrandedDiscoveryRecord,
} from './discovery-record.js';
import {
  EXPIRED_JOB_HORIZON_MS,
  type ExpiredJob,
  type ExpiredJobRecoverySite,
  expiredJobTargets,
  recoverExpiredJobs,
} from './expired-job.js';
import {
  type KnowledgeApplyRecoverySite,
  recoverStrandedApplies,
  type StrandedApply,
} from './knowledge-apply.js';
import type { NotificationRepostSite, UndeliveredNotification } from './notification-repost.js';
import {
  type OfferRerouteRecoverySite,
  type OfferTimeoutRecoverySite,
  recoverExpiredOffers,
  rerouteUnroutedOffers,
} from './offer-timeout.js';
import {
  OWNER_BACKFILL_SITE,
  type OwnerBackfillRecoverySite,
  recoverOwnerBackfill,
} from './owner-backfill.js';
import {
  PERSONAL_NOTIFICATION_SITE,
  type PersonalNotificationRecoverySite,
  recoverPersonalNotifications,
} from './personal-notification.js';
import {
  READY_MERGE_CHECK_SITE,
  type ReadyMergeCheckRecoverySite,
  recoverReadyMergeChecks,
} from './ready-merge-check.js';
import {
  enqueueRunCredentialRevocation,
  type RunCredentialRecoverySite,
  unrevokedRunCredentialQuery,
} from './run-credential.js';
import type { RunLeaseSweepOptions } from './run-lease.js';
import { sweepExpiredRunLeases } from './run-lease.js';
import {
  endStrandedStage,
  failedJobError,
  failedStageJobBound,
  failedStageJobDelayMs,
  type StrandedStage,
  type StrandedStageRecoverySite,
  strandedStagesIn,
} from './stranded-stage.js';
import {
  type StrandedSupersededMergeRequest,
  type SupersededMergeRequestRecoverySite,
  supersededEndingReason,
} from './superseded-mr.js';
import {
  recoverTicketStatusSweep,
  TICKET_STATUS_SWEEP_SITE,
  type TicketStatusSweepRecoverySite,
} from './ticket-status-sweep.js';

/** A history bootstrap batch whose `collect` wake-up was lost (backlog 101). */
export interface StrandedBootstrapBatch {
  readonly batchId: Id;
  readonly projectId: Id;
  /** `null` until this pass has spent the row's one attempt (migration 0032, backlog 105). */
  readonly recoveryAttemptedAt: IsoDateTime | null;
}

/** An ask whose run wake-up was lost (backlog 84). */
export interface StrandedAsk {
  readonly askId: Id;
  readonly taskId: Id;
  readonly projectId: Id;
  /** `null` until this pass has spent the row's one attempt (migration 0032, backlog 105). */
  readonly recoveryAttemptedAt: IsoDateTime | null;
}

/**
 * A mining run whose `record` wake-up was lost (backlog 106).
 *
 * The chunk is the row that is stuck, and the **artifact** is what the wake-up carried: the job's
 * payload is `{kind: 'record', project_id, task_id, artifact_id}`, so the query has to answer with
 * the `HistoryFindings` artifact the run actually stored rather than let the pass guess one.
 */
export interface StrandedHistoryRecord {
  readonly chunkId: Id;
  readonly batchId: Id;
  readonly projectId: Id;
  readonly taskId: Id;
  readonly artifactId: Id;
  /** `null` until this pass has spent the row's one attempt (migration 0036, backlog 105). */
  readonly recoveryAttemptedAt: IsoDateTime | null;
}

/** A curation whose wake-up was lost (backlog 36). */
export interface StrandedCuration {
  readonly artifactId: Id;
  readonly projectId: Id;
  readonly taskId: Id;
  /** Which curation this artifact needs — the job dispatches on it (`knowledge/runtime.ts`). */
  readonly artifactType: 'LibrarianProposals' | 'ResearchReport';
  /** `null` until this pass has spent the row's one attempt (migration 0036, backlog 105). */
  readonly recoveryAttemptedAt: IsoDateTime | null;
}

/**
 * A question still `pending` whose run is **terminal** (backlog 121).
 *
 * The row {@link StrandedAsk} cannot see by construction: that query is *"pending with **no** run
 * attached"*, and this ask has one — a run somebody cancelled, or one the lease sweep ended. There
 * is no wake-up to re-enqueue and nothing to bound: the run it was waiting for is over, so the ask
 * is ended rather than retried.
 */
export interface StrandedAskWithEndedRun {
  readonly askId: Id;
  readonly taskId: Id;
  readonly projectId: Id;
  readonly runId: Id;
  /** The run's own terminal status and reason, which the ask's refusal quotes. */
  readonly runStatus: string;
  readonly runTerminalReason: string | null;
}

/**
 * What every query-shaped site is bounded by: the grace, one pass's size, and the ending window
 * where the site has one (`asksWithEndedRun` has no mark and no attempt, so it ignores it).
 */
export interface StrandedQuery {
  /** A row younger than this still has its own job in flight. */
  readonly olderThan: IsoDateTime;
  /** A row whose attempt is older than this has had its one attempt and did not move. */
  readonly endingBefore: IsoDateTime;
  readonly limit: number;
}

/**
 * The queries and the two writes each site's bound needs, as a port.
 *
 * Reads and writes of *other features'* tables, which is why they are a port of their own rather
 * than methods on `HistoryBootstrapStore` and `AskStore`: those two are the stores their features
 * write through, and a recovery pass has no business holding a writer for either. What it does hold
 * is **its own mark** (`recovery_attempted_at`, migration 0032) and each feature's **ending** —
 * `markEmpty` for a batch and `recordRefusal(failed)` for an ask, which pre-existed, and
 * `abandonChunk` for a chunk and `endCuration` for a curation, which WP-48 added beside migration
 * 0036 — which the adapter reaches through those stores rather than re-spelling their SQL, except
 * the curation's: `knowledge_curations` has no feature store, so the adapter spells that insert
 * itself and says so in its own docblock.
 */
export interface StrandedWorkStore {
  /** Batches at `collecting` with no chunk rows, older than `olderThan`. */
  strandedBootstraps(
    tx: Transaction,
    query: StrandedQuery,
  ): Promise<readonly StrandedBootstrapBatch[]>;
  /** Records this pass's one attempt, which is what the next pass reads. */
  markBootstrapAttempt(
    tx: Transaction,
    input: { readonly batchId: Id; readonly at: IsoDateTime },
  ): Promise<void>;
  /** The ending: `markEmpty`, so the project's one live batch is released with a reason. */
  endBootstrap(
    tx: Transaction,
    input: { readonly batchId: Id; readonly reason: string; readonly at: IsoDateTime },
  ): Promise<void>;
  /** Asks still `pending` with no run attached, older than `olderThan`. */
  strandedAsks(tx: Transaction, query: StrandedQuery): Promise<readonly StrandedAsk[]>;
  /** Records this pass's one attempt, which is what the next pass reads. */
  markAskAttempt(
    tx: Transaction,
    input: { readonly askId: Id; readonly at: IsoDateTime },
  ): Promise<void>;
  /** The ending: `recordRefusal(failed)`, so the thread says so instead of staying `pending`. */
  endAsk(tx: Transaction, input: { readonly askId: Id; readonly reason: string }): Promise<void>;
  /** Chunks with no findings recorded whose task's `HistoryFindings` artifact is older than the grace. */
  strandedHistoryRecords(
    tx: Transaction,
    query: StrandedQuery,
  ): Promise<readonly StrandedHistoryRecord[]>;
  /** Records this pass's one attempt, which is what the next pass reads. */
  markHistoryRecordAttempt(
    tx: Transaction,
    input: { readonly chunkId: Id; readonly at: IsoDateTime },
  ): Promise<void>;
  /**
   * The ending: the chunk is abandoned with a reason **and the batch is completed if that was the
   * last one it was waiting for**, which is what releases `history_bootstrap_batches_one_live`.
   */
  endHistoryRecord(
    tx: Transaction,
    input: {
      readonly chunkId: Id;
      readonly batchId: Id;
      readonly reason: string;
      readonly at: IsoDateTime;
    },
  ): Promise<void>;
  /** Artifacts of a curated type with no `knowledge_curations` row, older than the grace. */
  strandedCurations(tx: Transaction, query: StrandedQuery): Promise<readonly StrandedCuration[]>;
  /** Records this pass's one attempt, which is what the next pass reads. */
  markCurationAttempt(
    tx: Transaction,
    input: { readonly artifactId: Id; readonly at: IsoDateTime },
  ): Promise<void>;
  /** The ending: the curation is given up on, with the reason on the row. */
  endCuration(
    tx: Transaction,
    input: { readonly artifactId: Id; readonly reason: string; readonly at: IsoDateTime },
  ): Promise<void>;
  /** Asks still `pending` whose attached run ended before `olderThan` (backlog 121). */
  asksWithEndedRun(
    tx: Transaction,
    query: StrandedQuery,
  ): Promise<readonly StrandedAskWithEndedRun[]>;
}

export interface StrandedRecoveryOptions {
  readonly store: StrandedWorkStore;
  readonly unitOfWork: UnitOfWork;
  readonly jobs: Jobs;
  readonly clock: { now(): IsoDateTime };
  /** A row younger than this still has its own job in flight. Equal to the pass interval. */
  readonly graceMs: number;
  /** How many rows **per site** one pass may act on. @default 50 */
  readonly limit?: number;
  /**
   * The run site: runs no process is renewing the lease of (backlog **109**, `./run-lease.ts`).
   *
   * **Absent is "runs are not swept"**, which is what every build before WP-47 did — a dead run
   * stayed `running` for ever and held its stage's budget with it. It is optional because this
   * site needs collaborators the query-shaped sites do not (the whole `PipelineStore`, the event
   * store and a command context: it ends an aggregate rather than enqueuing a job or ending a row
   * through a feature's own store), so a composition that has no pipeline can still recover the
   * five sites that are only queries.
   */
  readonly runs?: Omit<RunLeaseSweepOptions, 'clock' | 'graceMs' | 'limit' | 'logger'>;
  /**
   * The run-credential site (WP-77, PROGRESS backlog **155**, `./run-credential.ts`): terminal runs
   * whose git credential nothing confirmed revoked.
   *
   * **Absent is "credentials are not recovered"** — every build before WP-77, where such a token
   * lived to the provider's expiry. Optional for the reason `runs` is: a composition with no
   * pipeline has no `pipeline.outbound` worker to take the duty it enqueues.
   */
  readonly credentials?: RunCredentialRecoverySite;
  /**
   * The deadline site (WP-56 round 2, PROGRESS backlog **161** and **162**, `./deadline.ts`): a
   * question or take-over whose timer was lost, a question written before deadlines existed, and an
   * approval whose next reminder is a grace overdue (S-27.1).
   *
   * **Absent is "no deadline is recovered"** — a lost arm leaves its aggregate waiting for ever.
   * Optional for the reason `runs` is: it expires through the pipeline's own path, so a composition
   * with no pipeline has nothing to give it.
   */
  readonly deadlines?: DeadlineRecoverySite;
  /**
   * The superseded-merge-request site (WP-59 review round 1, PROGRESS backlog **178**,
   * `./superseded-mr.ts`): a rework's close wake-up that was lost or failed.
   *
   * **Absent is "a lost close is never recovered"** — the rejected merge request stays open.
   * Optional for the reason `credentials` is: its wake-up is a `pipeline.outbound` duty, so a
   * composition with no pipeline has no worker to take it.
   */
  readonly supersededMergeRequests?: SupersededMergeRequestRecoverySite;
  /**
   * The deferred-dependency site (WP-84, PROGRESS backlog **240**, `./deferred-dependency.ts`): an
   * `active` task whose deferred gate ending's wake-up was lost on `task.resumed`.
   *
   * **Absent is "a lost resume wake-up waits for the next resume"** — every build before WP-84.
   * Optional for the reason `credentials` is: its wake-up is a `pipeline.outbound` duty.
   */
  readonly deferredDependencies?: DeferredDependencyRecoverySite;
  /**
   * The re-post site (WP-84, PROGRESS backlog **236** (2), `./notification-repost.ts`): a
   * planned-`immediate` notification whose job spent every attempt.
   *
   * **Absent is "nothing re-posts it"** — every build before WP-84, where the gauge counted it and
   * nothing else happened. Optional for the reason `credentials` is.
   */
  readonly notifications?: NotificationRepostSite;
  /**
   * The stranded-stage site (WP-108, PROGRESS backlog **320**, `./stranded-stage.ts`): a task at an
   * agent or gate stage with no `stage.execute` job and no run.
   *
   * **Absent is "a lost stage wake-up is never recovered"** — every build before WP-108, where such
   * a task read `active` for ever. Optional for the reason `runs` is: its ending escalates through
   * the pipeline store, so a composition with no pipeline has nothing to give it.
   */
  readonly stages?: StrandedStageRecoverySite;
  /**
   * The knowledge-apply site (WP-124, PROGRESS backlog **366**, `./knowledge-apply.ts`): an
   * approved proposal no commit carries and no apply job is working on.
   *
   * **Absent is "a failed apply is never recovered"** — every build before WP-124, where such a
   * proposal read approved for ever and the nightly hygiene pass re-asked for an apply every night.
   * Optional for the reason `credentials` is: a composition with no knowledge ring has no worker
   * for the apply it enqueues.
   */
  readonly applies?: KnowledgeApplyRecoverySite;
  /**
   * The discovery-record site (WP-124, PROGRESS backlog **366**, `./discovery-record.ts`): a
   * discovery run's draft no evaluation was recorded from.
   *
   * **Absent is "a lost recording is never recovered"** — every build before WP-124. Optional for
   * the reason `runs` is: its ending escalates through the pipeline store.
   */
  readonly discoveryRecords?: DiscoveryRecordRecoverySite;
  /**
   * The expired-last-try site (WP-156, PROGRESS backlog **421**, `./expired-job.ts`): a
   * bound-and-escalate job pg-boss failed because its last try ran past its expiry, which no
   * handler threw and so no wrapper escalated.
   *
   * **Absent is "an expired last try is only listed"** — every build before WP-156. Optional for
   * the reason `runs` is: its ending escalates through the pipeline store.
   */
  readonly expiredJobs?: ExpiredJobRecoverySite;
  /**
   * The offer-timeout site (WP-278, TD-031 decisions 1 and 8, `./offer-timeout.ts`): an open offer
   * past its `expires_at`, withdrawn and its task escalated.
   *
   * **Absent is "an unclaimed offer waits for ever"** — every build before WP-278. Optional for the
   * reason `runs` is: its ending escalates through the pipeline's executors.
   */
  readonly offers?: OfferTimeoutRecoverySite;
  /**
   * The re-route of offers written before WP-278 (backlog 887, `./offer-timeout.ts`): an open offer
   * with neither `*_from`, routed from its project's effective setting. Run before the timeout row,
   * so a re-routed offer's `expires_at` is the timeout row's from then on.
   *
   * **Absent is "such an offer keeps waiting"** — every build before S-22.19.
   */
  readonly unroutedOffers?: OfferRerouteRecoverySite;
  /**
   * The owner backfill (BACKLOG 1510, `./owner-backfill.ts`): a live task with no stored tracker
   * assignee whose backfill is not settled gets the `owner_sync` duty per claimed attempt — at most
   * three, a transient failure leaving it owed (BACKLOG 1511).
   *
   * **Absent is "such a task stays nameless until its ticket changes"** — every build before it.
   * Optional for the reason `credentials` is: its wake-up is a `pipeline.outbound` duty.
   */
  readonly ownerBackfill?: OwnerBackfillRecoverySite;
  /** S-28.5 (M28 ruling 5): the one-off ticket-status sweep (`./ticket-status-sweep.ts`). */
  readonly ticketStatusSweep?: TicketStatusSweepRecoverySite;
  /**
   * S-28.13 (M28 ruling R3b): the merge check at Ready (`./ready-merge-check.ts`) — a task waiting
   * with no record once, a blocked one again after its claim goes stale. **Absent is "a task that
   * waited from before S-28.13 keeps the platform's own threads open"**.
   */
  readonly readyMergeChecks?: ReadyMergeCheckRecoverySite;
  /**
   * S-28.16 (M28 ruling B2 (4)): a pending budget approval an earlier build asked on fewer than
   * three finished tasks is settled as no longer required (`./budget-approval-settle.ts`).
   * **Absent is "such an approval keeps waiting for a person"**.
   */
  readonly budgetApprovalSettle?: BudgetApprovalSettleRecoverySite;
  /**
   * S-31.5 (TD-039 decision 5): a personal notification still `pending` ten minutes after its
   * moment — its wake-up lost between the decision's commit and the enqueue, or its last try
   * expired — re-enqueued once and then ended `failed: stranded` (`./personal-notification.ts`).
   * **Absent is "such a row stays pending and its owner is never told"**. Optional for the reason
   * `credentials` is: its wake-up is a `pipeline.outbound` duty.
   */
  readonly personalNotifications?: PersonalNotificationRecoverySite;
  readonly logger?: Logger;
}

export const DEFAULT_STRANDED_LIMIT = 50;

/**
 * How long after its one attempt a row that has not moved is **ended** rather than re-enqueued.
 *
 * Not the grace, and the difference is the point. The grace answers *"has this row had time to
 * produce its own effect?"* — a minute is plenty, because the question is whether a job exists at
 * all. The ending answers *"did the job I enqueued fail to produce it?"*, and being early there
 * costs work that was about to happen: an ending fires `markEmpty` / `recordRefusal`, and both are
 * visible to the operator.
 *
 * So it is the longest a re-enqueued job can legitimately take to touch its row, rounded up:
 * `task.ask` runs at concurrency **1** with a 30-minute expiry, so a queued ask can sit behind
 * another ask's whole lease before admission attaches its run; `bootstrap.history` retries twice
 * from 60 s with backoff before pg-boss gives up. An hour is longer than either with slack. The
 * cost of being late is that a genuinely dead row says `pending` (or `collecting`) for an hour
 * rather than a minute — and it is already saying it, because nothing ended it before this.
 *
 * `max(graceMs, …)` rather than the constant alone, so an operator who sets the pass interval
 * *longer* than an hour does not get an ending before the second pass that would read it.
 */
export const STRANDED_ENDING_AFTER_MS = 60 * 60_000;

export interface StrandedSiteReport {
  readonly site: string;
  /** Rows this pass acted on: one attempt each, or one ending each. */
  readonly found: number;
  readonly reEnqueued: number;
  /** Rows whose one attempt did not take, which this pass gave their feature's ending. */
  readonly ended: number;
}

export type StrandedRecoveryReport = readonly StrandedSiteReport[];

const bootstrapEndingReason = (attemptedAt: IsoDateTime): string =>
  `the platform re-enqueued this bootstrap’s collection at ${attemptedAt} after its wake-up was lost, and the batch never collected anything; it is closed so a new bootstrap can be started for this project (PROGRESS backlog 105)`;

const askEndingReason = (attemptedAt: IsoDateTime): string =>
  `the platform re-enqueued this question’s run at ${attemptedAt} after its wake-up was lost, and no run ever started; ask again (PROGRESS backlog 105)`;

const recordEndingReason = (attemptedAt: IsoDateTime): string =>
  `the platform re-enqueued this mining run’s findings at ${attemptedAt} after its wake-up was lost, and they were never recorded; the batch is closed without them so this project can be bootstrapped again (PROGRESS backlog 106, 105)`;

const curationEndingReason = (attemptedAt: IsoDateTime): string =>
  `the platform re-enqueued this artifact’s curation at ${attemptedAt} after its wake-up was lost, and it never ran; this task’s knowledge proposals were not recorded (PROGRESS backlog 36, 105)`;

/**
 * Why a question the platform has given up on says so, quoting the run's **own** ending.
 *
 * Both strings are platform enum values (`run_status`, `run_terminal_reason`), not model or
 * provider text: the reason is stored on `task_asks` and shown in the thread, and this module has
 * no redactor.
 */
const askRunEndingReason = (ask: StrandedAskWithEndedRun): string =>
  `the run answering this question ended “${ask.runStatus}”${
    ask.runTerminalReason === null ? '' : ` (${ask.runTerminalReason})`
  } without writing an answer; ask again (PROGRESS backlog 121)`;

/**
 * One row's worth of the shape **four** of the five sites share.
 *
 * *Has this row been attempted?* No → mark it, then wake it. Yes, and long enough ago → end it.
 * Written once rather than four times, because the ordering below is the part that is easy to get
 * subtly wrong and a fourth copy is a fourth place to get it wrong in (standing rule 7).
 */
interface AttemptOrEndSite<TRow> {
  /** The name this site reports under; it appears in the pass's log line. */
  readonly site: string;
  readonly rows: readonly TRow[];
  attemptedAt(row: TRow): IsoDateTime | null;
  /** The mark, in a transaction of its own, committed **before** the wake-up. */
  mark(row: TRow): Promise<void>;
  /** The wake-up — an enqueue, therefore outside every transaction (TD-004). */
  wake(row: TRow): Promise<void>;
  /** The feature's own ending, in a transaction of its own. */
  end(row: TRow, attemptedAt: IsoDateTime): Promise<void>;
  logWake(row: TRow): void;
  logEnd(row: TRow, attemptedAt: IsoDateTime): void;
}

/**
 * The attempt-or-end loop, and the ordering that makes the bound hold.
 *
 * **The mark is committed before the enqueue**, which is the safe order rather than the tidy one: a
 * crash between them costs that row its one attempt and it reaches its ending instead, where the
 * reverse order would let a crash loop restore exactly the unbounded re-enqueue this bound exists
 * to stop. One bounded loop is worth more than a second attempt.
 */
const runAttemptOrEndSite = async <TRow>(
  site: AttemptOrEndSite<TRow>,
): Promise<StrandedSiteReport> => {
  let reEnqueued = 0;
  let ended = 0;
  for (const row of site.rows) {
    const attempted = site.attemptedAt(row);
    if (attempted === null) {
      await site.mark(row);
      await site.wake(row);
      reEnqueued += 1;
      site.logWake(row);
      continue;
    }
    await site.end(row, attempted);
    ended += 1;
    site.logEnd(row, attempted);
  }
  return { site: site.site, found: site.rows.length, reEnqueued, ended };
};

/**
 * One pass over every site.
 *
 * The reads are in one transaction and the enqueues are **after** it, which is the shape every
 * enqueue in this platform has: `Jobs.enqueue` does not join a transaction, and holding one open
 * across a queue write would be the defect this whole module is about, one layer up. Each write —
 * a mark or an ending — is a transaction of its own, so one row that lost a race does not roll back
 * the others.
 */
export const runStrandedRecovery = async (
  options: StrandedRecoveryOptions,
): Promise<StrandedRecoveryReport> => {
  const logger = options.logger ?? silentLogger;
  const limit = options.limit ?? DEFAULT_STRANDED_LIMIT;
  const now = options.clock.now();
  const at = Date.parse(now);
  const grace = Math.max(0, options.graceMs);
  const olderThan = new Date(at - grace).toISOString() as IsoDateTime;
  const endingBefore = new Date(
    at - Math.max(grace, STRANDED_ENDING_AFTER_MS),
  ).toISOString() as IsoDateTime;
  const query: StrandedQuery = { olderThan, endingBefore, limit };
  const write = async (fn: (tx: Transaction) => Promise<void>): Promise<void> => {
    await options.unitOfWork.transaction(async (scope) => fn(scope.tx));
  };

  // One transaction, every query: backlog 101's argument is about the pass being *one* pooled
  // connection, and five reads in five transactions would be five borrows for the same answer.
  const credentialSite = options.credentials;
  const supersededSite = options.supersededMergeRequests;
  const deferredSite = options.deferredDependencies;
  const repostSite = options.notifications;
  const stageSite = options.stages;
  const applySite = options.applies;
  const discoverySite = options.discoveryRecords;
  const expiredSite = options.expiredJobs;
  // The re-post bound is the gauge's own, not the grace: a row younger than the job's retry window
  // still has an attempt of its own left (`./notification-repost.ts`).
  const repostBefore = new Date(at - IMMEDIATE_UNDELIVERED_AFTER_MS).toISOString() as IsoDateTime;
  const found = await options.unitOfWork.transaction(async (scope) => ({
    stages: stageSite === undefined ? [] : await strandedStagesIn(stageSite, scope.tx, query),
    applies:
      applySite === undefined
        ? ([] as readonly StrandedApply[])
        : await applySite.store.strandedApplies(scope.tx, query),
    discoveries:
      discoverySite === undefined
        ? ([] as readonly StrandedDiscoveryRecord[])
        : await discoverySite.store.strandedDiscoveryRecords(scope.tx, query),
    expired:
      expiredSite === undefined
        ? ([] as readonly ExpiredJob[])
        : await expiredSite.store.expiredJobs(scope.tx, {
            olderThan,
            notBefore: new Date(at - EXPIRED_JOB_HORIZON_MS).toISOString() as IsoDateTime,
            targets: expiredJobTargets(),
            limit,
          }),
    deferred:
      deferredSite === undefined
        ? []
        : await deferredSite.store.strandedDeferredDependencies(scope.tx, query),
    undelivered:
      repostSite === undefined
        ? []
        : await repostSite.store.undeliveredImmediate(scope.tx, { before: repostBefore, limit }),
    superseded:
      supersededSite === undefined
        ? []
        : await supersededSite.store.strandedSupersededMergeRequests(scope.tx, query),
    bootstraps: await options.store.strandedBootstraps(scope.tx, query),
    asks: await options.store.strandedAsks(scope.tx, query),
    records: await options.store.strandedHistoryRecords(scope.tx, query),
    curations: await options.store.strandedCurations(scope.tx, query),
    endedRunAsks: await options.store.asksWithEndedRun(scope.tx, query),
    credentials:
      credentialSite === undefined
        ? []
        : await credentialSite.store.unrevokedRunCredentials(
            scope.tx,
            unrevokedRunCredentialQuery({
              now,
              graceMs: grace,
              horizonMs: credentialSite.horizonMs,
              limit,
            }),
          ),
    unreachableCredentials:
      credentialSite === undefined
        ? []
        : await credentialSite.store.unreachableRunCredentials(
            scope.tx,
            unrevokedRunCredentialQuery({
              now,
              graceMs: grace,
              horizonMs: credentialSite.horizonMs,
              limit,
            }),
            // Pages past what this process already said, so a backlog past `limit` does not
            // answer the same rows every pass (WP-73b review round 1).
            credentialSite.unreachable.reported(now),
          ),
  }));

  const sites: StrandedSiteReport[] = [
    await runAttemptOrEndSite<StrandedBootstrapBatch>({
      site: 'history_bootstrap',
      rows: found.bootstraps,
      attemptedAt: (batch) => batch.recoveryAttemptedAt,
      mark: async (batch) =>
        write(async (tx) =>
          options.store.markBootstrapAttempt(tx, { batchId: batch.batchId, at: now }),
        ),
      wake: async (batch) => {
        await options.jobs.enqueue({
          queue: JOB_QUEUES.historyBootstrap,
          data: { kind: 'collect', batch_id: batch.batchId, project_id: batch.projectId },
        });
      },
      end: async (batch, attempted) =>
        write(async (tx) =>
          options.store.endBootstrap(tx, {
            batchId: batch.batchId,
            reason: bootstrapEndingReason(attempted),
            at: now,
          }),
        ),
      logWake: (batch) =>
        logger.warn(
          { project_id: batch.projectId, batch_id: batch.batchId, older_than: olderThan },
          'a history bootstrap batch was left collecting with no chunks, so its collect job was enqueued again — once, and it is closed if that does not take (PROGRESS backlog 101, 105)',
        ),
      logEnd: (batch, attempted) =>
        logger.warn(
          { project_id: batch.projectId, batch_id: batch.batchId, attempted_at: attempted },
          'a history bootstrap batch did not collect after its one recovery attempt, so it was closed as empty and the project can be bootstrapped again (PROGRESS backlog 105)',
        ),
    }),

    await runAttemptOrEndSite<StrandedAsk>({
      site: 'task_ask',
      rows: found.asks,
      attemptedAt: (ask) => ask.recoveryAttemptedAt,
      mark: async (ask) =>
        write(async (tx) => options.store.markAskAttempt(tx, { askId: ask.askId, at: now })),
      wake: async (ask) =>
        enqueueAsk(options.jobs, {
          ask_id: ask.askId,
          task_id: ask.taskId,
          project_id: ask.projectId,
        }),
      end: async (ask, attempted) =>
        write(async (tx) =>
          options.store.endAsk(tx, { askId: ask.askId, reason: askEndingReason(attempted) }),
        ),
      logWake: (ask) =>
        logger.warn(
          {
            project_id: ask.projectId,
            task_id: ask.taskId,
            ask_id: ask.askId,
            older_than: olderThan,
          },
          'a question was left pending with no run attached, so its ask job was enqueued again — once, and it is refused if that does not take (PROGRESS backlog 84, 105)',
        ),
      logEnd: (ask, attempted) =>
        logger.warn(
          {
            project_id: ask.projectId,
            task_id: ask.taskId,
            ask_id: ask.askId,
            attempted_at: attempted,
          },
          'a question got no run after its one recovery attempt, so it is recorded as failed rather than left pending for ever (PROGRESS backlog 105)',
        ),
    }),

    await runAttemptOrEndSite<StrandedHistoryRecord>({
      site: 'history_record',
      rows: found.records,
      attemptedAt: (chunk) => chunk.recoveryAttemptedAt,
      mark: async (chunk) =>
        write(async (tx) =>
          options.store.markHistoryRecordAttempt(tx, { chunkId: chunk.chunkId, at: now }),
        ),
      wake: async (chunk) => {
        await options.jobs.enqueue({
          queue: JOB_QUEUES.historyBootstrap,
          // The payload `record.ts`'s handler builds, rebuilt from the row rather than remembered:
          // a job is a wake-up and re-reads committed state when it fires (TD-004).
          data: {
            kind: 'record',
            project_id: chunk.projectId,
            task_id: chunk.taskId,
            artifact_id: chunk.artifactId,
          },
        });
      },
      end: async (chunk, attempted) =>
        write(async (tx) =>
          options.store.endHistoryRecord(tx, {
            chunkId: chunk.chunkId,
            batchId: chunk.batchId,
            reason: recordEndingReason(attempted),
            at: now,
          }),
        ),
      logWake: (chunk) =>
        logger.warn(
          {
            project_id: chunk.projectId,
            task_id: chunk.taskId,
            batch_id: chunk.batchId,
            older_than: olderThan,
          },
          'a mining run reported findings that were never recorded, so the record job was enqueued again — once, and the batch is closed without them if that does not take (PROGRESS backlog 106, 105)',
        ),
      logEnd: (chunk, attempted) =>
        logger.warn(
          {
            project_id: chunk.projectId,
            task_id: chunk.taskId,
            batch_id: chunk.batchId,
            attempted_at: attempted,
          },
          'a mining run’s findings never reached the proposal queue after one recovery attempt, so the chunk is closed without them and the batch can finish (PROGRESS backlog 106, 105)',
        ),
    }),

    await runAttemptOrEndSite<StrandedCuration>({
      site: 'knowledge_curation',
      rows: found.curations,
      attemptedAt: (curation) => curation.recoveryAttemptedAt,
      mark: async (curation) =>
        write(async (tx) =>
          options.store.markCurationAttempt(tx, { artifactId: curation.artifactId, at: now }),
        ),
      wake: async (curation) =>
        enqueueCuration(options.jobs, {
          project_id: curation.projectId,
          task_id: curation.taskId,
          artifact_id: curation.artifactId,
          artifact_type: curation.artifactType,
        }),
      end: async (curation, attempted) =>
        write(async (tx) =>
          options.store.endCuration(tx, {
            artifactId: curation.artifactId,
            reason: curationEndingReason(attempted),
            at: now,
          }),
        ),
      logWake: (curation) =>
        logger.warn(
          {
            project_id: curation.projectId,
            task_id: curation.taskId,
            artifact_id: curation.artifactId,
            artifact_type: curation.artifactType,
            older_than: olderThan,
          },
          'an artifact was stored and never curated, so the curation job was enqueued again — once, and it is given up on if that does not take (PROGRESS backlog 36, 105)',
        ),
      logEnd: (curation, attempted) =>
        logger.warn(
          {
            project_id: curation.projectId,
            task_id: curation.taskId,
            artifact_id: curation.artifactId,
            attempted_at: attempted,
          },
          'an artifact’s curation never ran after one recovery attempt, so this task’s knowledge proposals are recorded as lost rather than retried for ever (PROGRESS backlog 36, 105)',
        ),
    }),
  ];

  if (supersededSite !== undefined) {
    const store = supersededSite.store;
    sites.push(
      await runAttemptOrEndSite<StrandedSupersededMergeRequest>({
        site: 'superseded_mr',
        rows: found.superseded,
        attemptedAt: (row) => row.recoveryAttemptedAt,
        mark: async (row) =>
          write(async (tx) =>
            store.markSupersededAttempt(tx, { taskId: row.taskId, iid: row.iid, at: now }),
          ),
        // The duty's own payload, rebuilt from the row (TD-004: it re-validates on fire).
        wake: async (row) =>
          enqueueOutbound(options.jobs, {
            duty: 'close_superseded_mr',
            project_id: row.projectId,
            task_id: row.taskId,
            cause_event_id: row.causeEventId,
            iid: row.iid,
            mr_url: row.mrUrl,
            ...(row.mrProjectPath === null ? {} : { mr_project_path: row.mrProjectPath }),
            ...(row.newBranch === null ? {} : { new_branch: row.newBranch }),
          }),
        end: async (row, attempted) =>
          write(async (tx) =>
            store.endSupersededMergeRequest(tx, {
              taskId: row.taskId,
              iid: row.iid,
              reason: supersededEndingReason(attempted),
              at: now,
            }),
          ),
        logWake: (row) =>
          logger.warn(
            {
              project_id: row.projectId,
              task_id: row.taskId,
              iid: row.iid,
              older_than: olderThan,
            },
            'a merge request a rework superseded was never closed, so its close was enqueued again — once, and it is abandoned loudly if that does not take (PROGRESS backlog 178)',
          ),
        // **Error**, not warn: this is the one ending in the table a human has to act on — a
        // rejected merge request is still open on the provider and the platform has stopped trying.
        logEnd: (row, attempted) =>
          logger.error(
            {
              project_id: row.projectId,
              task_id: row.taskId,
              iid: row.iid,
              mr_url: row.mrUrl,
              attempted_at: attempted,
            },
            'a merge request a rework superseded could not be closed after its one recovery attempt; it is still open on the provider — close it by hand (PROGRESS backlog 178)',
          ),
      }),
    );
  }

  if (deferredSite !== undefined) {
    sites.push(await recoverDeferredDependencies(options, deferredSite, found.deferred, now));
  }
  if (stageSite !== undefined) {
    sites.push(await recoverStrandedStages(options, stageSite, found.stages, now));
  }
  if (applySite !== undefined) {
    sites.push(await recoverStrandedApplies(options, applySite, found.applies, now));
  }
  if (discoverySite !== undefined) {
    sites.push(
      await recoverStrandedDiscoveryRecords(options, discoverySite, found.discoveries, now),
    );
  }
  if (expiredSite !== undefined) {
    sites.push(await recoverExpiredJobs(options, expiredSite, found.expired, now));
  }
  if (repostSite !== undefined) {
    let reposted = 0;
    let withheld = 0;
    for (const row of found.undelivered) {
      if (waitingAggregateOfRow(row) === 'unknown') {
        // Fail closed (review round 2): a message asking somebody for something, whose question or
        // approval the row no longer names, cannot be re-checked — so it is not sent.
        await write(async (tx) => repostSite.store.withholdRepost(tx, { id: row.id, at: now }));
        withheld += 1;
        logger.warn(
          { notification_id: row.id, notification_class: row.notificationClass },
          'an undelivered notification names no question or approval to re-check, so it is withheld rather than re-posted unchecked (PROGRESS backlog 236, 292)',
        );
        continue;
      }
      // The mark first, in its own transaction — `runAttemptOrEndSite`'s ordering and its reason.
      await write(async (tx) => repostSite.store.markRepostAttempt(tx, { id: row.id, at: now }));
      if (row.projectId === null) {
        await enqueueOrganisationOutbound(options.jobs, {
          duty: 'notify_organisation',
          cause_event_id: row.causeEventId,
          notification_class: row.notificationClass,
        });
      } else {
        await enqueueOutbound(options.jobs, repostWakeUp(row, row.projectId));
      }
      reposted += 1;
      logger.warn(
        {
          notification_id: row.id,
          project_id: row.projectId,
          task_id: row.taskId,
          notification_class: row.notificationClass,
          created_at: row.createdAt,
        },
        'a notification planned for immediate delivery was still undelivered after every attempt its job had, so it is re-posted once under the same idempotency key; if that fails too it stays counted by notifications_undelivered (PROGRESS backlog 236)',
      );
    }
    sites.push({
      site: 'notification_repost',
      found: found.undelivered.length,
      reEnqueued: reposted,
      ended: withheld,
    });
  }

  /**
   * The fifth site **ends** rather than re-enqueues, so it has no mark and no attempt (backlog 121).
   *
   * There is nothing to wake: the run this question was waiting for is terminal — a human cancelled
   * it, or the lease sweep ended it — and re-running it would be a *new* paid run for a question
   * whose asker was told nothing. The bound is the ask's own state machine, exactly as the run
   * row's is: `recordRefusal` moves it off `pending`, so the query cannot find it twice.
   */
  let asksEndedByRun = 0;
  for (const ask of found.endedRunAsks) {
    await write(async (tx) =>
      options.store.endAsk(tx, { askId: ask.askId, reason: askRunEndingReason(ask) }),
    );
    asksEndedByRun += 1;
    logger.warn(
      {
        project_id: ask.projectId,
        task_id: ask.taskId,
        ask_id: ask.askId,
        run_id: ask.runId,
        run_status: ask.runStatus,
        terminal_reason: ask.runTerminalReason,
      },
      'the run answering this question ended without an answer, so the question is recorded as failed rather than left pending for ever (PROGRESS backlog 121)',
    );
  }
  sites.push({
    site: 'task_ask_run',
    found: found.endedRunAsks.length,
    reEnqueued: 0,
    ended: asksEndedByRun,
  });

  /**
   * The run-credential site (WP-77, backlog 155): one `pipeline.outbound` wake-up per address, and
   * only now — after the transaction that found them has committed, so the provider call the duty
   * makes is outside every transaction (`assertOutsideTransaction` refuses otherwise). The bound is
   * the audit row the duty writes, so there is no mark here and nothing to end.
   */
  if (credentialSite !== undefined) {
    for (const credential of found.credentials) {
      await enqueueRunCredentialRevocation(options.jobs, credential);
      logger.warn(
        {
          project_id: credential.projectId,
          task_id: credential.taskId,
          run_id: credential.runId,
          scope: credential.scope,
          expires_at: credential.expiresAt,
        },
        'a terminal run’s git credential was never confirmed revoked — its runner died or its teardown revoke failed — so one revocation by address was enqueued (PROGRESS backlog 155)',
      );
    }
    sites.push({
      site: 'run_credential',
      found: found.credentials.length,
      reEnqueued: found.credentials.length,
      ended: 0,
    });
    /**
     * WP-73b, backlog 156: what the site above cannot reach is **reported**, once per address per
     * process (`UnreachableRunCredentialReports`), and never revoked. Since WP-80 (TD-028 decision
     * 10) an *unbound* minting integration is reached — the revoke is built from it — so what is
     * left here is a mint whose integration **row is gone**: no host remains to send the address
     * to. `found` counts what this pass reported, so a repeat reads 0.
     */
    let reported = 0;
    for (const credential of found.unreachableCredentials) {
      if (!credentialSite.unreachable.firstSighting(credential, now)) {
        continue;
      }
      reported += 1;
      logger.warn(
        {
          project_id: credential.projectId,
          task_id: credential.taskId,
          run_id: credential.runId,
          integration_id: credential.integrationId,
          revoke_id: credential.revokeId,
          scope: credential.scope,
          expires_at: credential.expiresAt,
        },
        'a terminal run’s git credential was never confirmed revoked, and the integration that minted it no longer exists, so there is no host the recovery pass may send its address to: it is live until it expires — revoke it by hand in the provider (TD-028 decision 10, PROGRESS backlog 156)',
      );
    }
    sites.push({ site: 'run_credential_unreachable', found: reported, reEnqueued: 0, ended: 0 });
  }

  if (options.deadlines !== undefined) {
    // After the query-shaped sites and before the run sweep, in its own transactions: it expires
    // through the `deadline.sweep` job's path (`settleDeadline`), which owns its transactions.
    const deadlines = await recoverDeadlines(options.deadlines, {
      now,
      graceMs: grace,
      limit,
      clock: options.clock,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    });
    sites.push({
      site: 'deadline',
      found: deadlines.found,
      reEnqueued: deadlines.backfilled,
      ended: deadlines.expired,
    });
    // The fourth row of `./deadline.ts` (WP-108, backlog 291) reports apart from the expiry: a
    // reminder neither re-arms nor ends anything, it raises one notification.
    sites.push({
      site: 'deadline_reminder',
      found: deadlines.reminderFound,
      reEnqueued: deadlines.reminded,
      ended: 0,
    });
  }

  if (options.ownerBackfill !== undefined) {
    // A re-enqueue per claimed attempt; the duty settles it, so the pass has no ending of its own.
    const backfill = await recoverOwnerBackfill(
      {
        unitOfWork: options.unitOfWork,
        jobs: options.jobs,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      },
      options.ownerBackfill,
      { now, olderThan, limit },
    );
    sites.push({
      site: OWNER_BACKFILL_SITE,
      found: backfill.found,
      reEnqueued: backfill.enqueued,
      ended: 0,
    });
  }

  if (options.ticketStatusSweep !== undefined) {
    // A re-enqueue per recorded task; the duty decides, so the pass has no ending of its own.
    const swept = await recoverTicketStatusSweep(
      {
        unitOfWork: options.unitOfWork,
        jobs: options.jobs,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      },
      options.ticketStatusSweep,
      { now, olderThan, limit },
    );
    sites.push({
      site: TICKET_STATUS_SWEEP_SITE,
      found: swept.found,
      reEnqueued: swept.enqueued,
      ended: 0,
    });
  }

  if (options.readyMergeChecks !== undefined) {
    // A re-enqueue per claimed task; the duty records, so the pass has no ending of its own.
    const checked = await recoverReadyMergeChecks(
      {
        unitOfWork: options.unitOfWork,
        jobs: options.jobs,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      },
      options.readyMergeChecks,
      { now, limit },
    );
    sites.push({
      site: READY_MERGE_CHECK_SITE,
      found: checked.found,
      reEnqueued: checked.enqueued,
      ended: 0,
    });
  }

  if (options.personalNotifications !== undefined) {
    // A re-enqueue per unattempted row under its mark, an ending per row whose attempt did not take.
    const personal = await recoverPersonalNotifications(
      {
        unitOfWork: options.unitOfWork,
        jobs: options.jobs,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      },
      options.personalNotifications,
      { now, limit },
    );
    sites.push({
      site: PERSONAL_NOTIFICATION_SITE,
      found: personal.found,
      reEnqueued: personal.reEnqueued,
      ended: personal.ended,
    });
  }

  if (options.budgetApprovalSettle !== undefined) {
    // An ending through the aggregate: each approval decided once, in a transaction of its own.
    const settled = await recoverBudgetApprovalSettle(
      {
        unitOfWork: options.unitOfWork,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      },
      options.budgetApprovalSettle,
      { limit },
    );
    sites.push({
      site: BUDGET_APPROVAL_SETTLE_SITE,
      found: settled.found,
      reEnqueued: 0,
      ended: settled.settled,
    });
  }

  if (options.unroutedOffers !== undefined) {
    // Not an ending and not a re-enqueue: a routing write, bounded by the columns it writes.
    const unrouted = await rerouteUnroutedOffers(
      {
        unitOfWork: options.unitOfWork,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      },
      options.unroutedOffers,
      { now, limit },
    );
    sites.push({
      site: 'run_offer_reroute',
      found: unrouted.found,
      reEnqueued: unrouted.rerouted,
      ended: 0,
    });
  }

  if (options.offers !== undefined) {
    // An ending, like the run site: no mark, because a withdrawn offer is not `open` and the read
    // cannot find it twice. Its own transactions, after the query-shaped sites.
    const offers = await recoverExpiredOffers(
      {
        unitOfWork: options.unitOfWork,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      },
      options.offers,
      { now, limit },
    );
    sites.push({
      site: 'run_offer_timeout',
      found: offers.found,
      reEnqueued: 0,
      ended: offers.ended,
    });
  }

  if (options.runs !== undefined) {
    // The run site ends rows; since WP-286 the first loss of a stage entry also re-plans it, and
    // that wake-up is its `reEnqueued`. Its own report has a `skipped` count this shape has
    // nowhere to put, which is why that count is in its log line.
    const runs = await sweepExpiredRunLeases({
      ...options.runs,
      clock: options.clock,
      graceMs: grace,
      limit,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    });
    sites.push({
      site: 'run_lease',
      found: runs.found,
      reEnqueued: runs.replanned,
      ended: runs.ended,
    });
  }

  return sites;
};

/**
 * The deferred-dependency row (`./deferred-dependency.ts`): mark, then wake, once per resume — no
 * ending, because a deferral holds nothing and the next `task.resumed` performs it anyway.
 */
const recoverDeferredDependencies = async (
  options: StrandedRecoveryOptions,
  site: DeferredDependencyRecoverySite,
  rows: readonly StrandedDeferredDependency[],
  now: IsoDateTime,
): Promise<StrandedSiteReport> => {
  const logger = options.logger ?? silentLogger;
  for (const row of rows) {
    await options.unitOfWork.transaction(async (scope) =>
      site.store.markDeferredDependencyAttempt(scope.tx, { taskId: row.taskId, at: now }),
    );
    // The duty's own payload, as the `task.resumed` handler builds it; it re-validates on fire.
    await enqueueOutbound(options.jobs, {
      duty: 'dependency_gate_resume',
      project_id: row.projectId,
      task_id: row.taskId,
      cause_event_id: row.resumedEventId,
    });
    logger.warn(
      { project_id: row.projectId, task_id: row.taskId, resumed_at: row.resumedAt },
      'a task resumed with a deferred dependency-gate decision and nothing performed it, so the resume duty was enqueued again — once for this resume; the deferral stays on the record for the next one if this does not take (PROGRESS backlog 240)',
    );
  }
  return { site: 'deferred_dependency', found: rows.length, reEnqueued: rows.length, ended: 0 };
};

/**
 * The stranded-stage row (`./stranded-stage.ts`): mark, then wake, once per stage entry; then the
 * escalation.
 *
 * Not {@link runAttemptOrEndSite}, for one difference that matters to the count: both halves here
 * are **conditional** — the mark writes only while the entry is still stranded, and the ending
 * re-asks the predicate in its own transaction — so a row the live path reached first is neither
 * woken nor ended, and the report says so rather than counting it. The ordering is that helper's:
 * the mark commits before the enqueue.
 */
const recoverStrandedStages = async (
  options: StrandedRecoveryOptions,
  site: StrandedStageRecoverySite,
  rows: readonly StrandedStage[],
  now: IsoDateTime,
): Promise<StrandedSiteReport> => {
  const logger = options.logger ?? silentLogger;
  let reEnqueued = 0;
  let ended = 0;
  for (const row of rows) {
    const fields = {
      project_id: row.projectId,
      task_id: row.taskId,
      stage: row.stage,
      attempt: row.attempt,
      entered_at: row.enteredAt,
    };
    // An attempt whose run already ended is never woken again (WP-108 review round 1): that would
    // be a fresh paid run of a stage a person cancelled, or one whose run failed. It is escalated —
    // unless its ending owed the entry a re-plan its process never enqueued (WP-285, WP-286; BD-034,
    // BACKLOG 1657: a lost or usage-limited run inside its bound, a hand-back, a start failure or a
    // turnless run): that one is woken once per ended run, like a lost wake-up.
    // BD-034 (BACKLOG 1659): an entry whose stage job keeps failing is re-enqueued once per failed
    // job — eight times, backing off to an hour, while the failure is one another try may fix (a
    // provider or the database not answering, a write that lost its races), once otherwise — and
    // escalated when the entry's failed jobs pass that bound.
    // The store reads only failed jobs after the entry's newest ended run, so an owed re-plan whose
    // re-enqueued job keeps failing is bounded here too (review of BD-034's follow-ups).
    const failed = row.endedRun === null || row.endedRun.replanOwed ? row.failedJob : null;
    const failedBoundSpent = failed !== null && (failed.jobs ?? 1) > failedStageJobBound(failed);
    if (
      row.recoveryAttemptedAt === null &&
      !failedBoundSpent &&
      (row.endedRun === null || row.endedRun.replanOwed)
    ) {
      // The backoff is waited out **before** the enqueue, never as a delayed job: `stage.execute`
      // is `stately` per task, and a job queued an hour ahead would swallow a person's hand-back
      // meanwhile. Until it is due, the entry is left as it is, unmarked, for a later pass.
      const waitMs = failed === null ? 0 : failedStageJobDelayMs(failed.jobs ?? 1);
      if (failed !== null && waitMs > 0 && Date.parse(now) < Date.parse(failed.failedAt) + waitMs) {
        continue;
      }
      const marked = await options.unitOfWork.transaction(async (scope) =>
        site.store.markStageAttempt(scope.tx, { row, at: now }),
      );
      if (!marked) {
        continue;
      }
      // The entry's own wake-up, as `transitions.ts`'s `enter` scheduled it; it re-validates on fire.
      // An owed re-plan carries the ended run's model and effort, as the live one does (BACKLOG 1657).
      const effort =
        row.endedRun?.effort === undefined
          ? undefined
          : effortSchema.safeParse(row.endedRun.effort);
      await enqueueStage(options.jobs, {
        taskId: row.taskId,
        projectId: row.projectId,
        stage: row.stage,
        attempt: row.attempt,
        ...(row.endedRun === null
          ? {}
          : {
              overrides: {
                ...(row.endedRun.model === undefined ? {} : { model: row.endedRun.model }),
                ...(effort?.success === true ? { effort: effort.data } : {}),
              },
            }),
      });
      reEnqueued += 1;
      logger.warn(
        fields,
        'a task sat at an agent or gate stage with no job queued for it and no run, so its stage was enqueued again — once for this entry, and the task is escalated if that does not take (PROGRESS backlog 320)',
      );
      continue;
    }
    const escalated = await endStrandedStage(
      {
        unitOfWork: options.unitOfWork,
        site,
        ...(options.logger === undefined ? {} : { logger: options.logger }),
      },
      row,
      row.recoveryAttemptedAt,
    );
    if (escalated) {
      ended += 1;
      logger.warn(
        {
          ...fields,
          attempted_at: row.recoveryAttemptedAt,
          ended_run_status: row.endedRun?.status ?? null,
          // Backlog 490: the entry's failed job, by class and code only — never its message.
          failed_job_error:
            row.failedJob === null || row.failedJob.expired ? null : failedJobError(row.failedJob),
          // Backlog 529: an expired last try threw nothing, so it has no class to log.
          failed_job_expired: row.failedJob?.expired ?? null,
        },
        row.endedRun === null
          ? 'a stage nothing ran did not start after its one recovery attempt, so the task was escalated to needs_human with a brief rather than left active for ever (PROGRESS backlog 320)'
          : 'a task sat at a stage whose run had already ended (cancelled, failed or swept) with nothing to move it, so it was escalated to needs_human with a brief rather than run again (PROGRESS backlog 320, WP-108 review round 1)',
      );
    }
  }
  return { site: 'stranded_stage', found: rows.length, reEnqueued, ended };
};

/**
 * The `notify` wake-up a re-post rebuilds from its row — with the ids the duty re-checks the
 * aggregate by (`notify/duty.ts`, WP-84 review round 1): an approval row's `approval_id`, a question
 * row's `question_id`, and a reminder's aggregate as `reminder_of`.
 */
const repostWakeUp = (row: UndeliveredNotification, projectId: Id): PipelineOutboundData => {
  const reminded =
    row.notificationClass !== 'reminder'
      ? {}
      : row.questionId !== null
        ? { reminder_of: row.questionId, reminder_aggregate: 'question' as const }
        : row.approvalId !== null
          ? { reminder_of: row.approvalId, reminder_aggregate: 'approval' as const }
          : {};
  return {
    duty: 'notify',
    project_id: projectId,
    ...(row.taskId === null ? {} : { task_id: row.taskId }),
    cause_event_id: row.causeEventId,
    notification_class: row.notificationClass,
    ...(row.notificationClass === 'approval' && row.approvalId !== null
      ? { approval_id: row.approvalId }
      : {}),
    ...(row.notificationClass === 'question' && row.questionId !== null
      ? { question_id: row.questionId }
      : {}),
    ...reminded,
  };
};
