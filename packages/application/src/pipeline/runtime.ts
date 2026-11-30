/**
 * Composing the pipeline: the handlers a bus registers, the workers a process starts.
 *
 * This is the seam an `apps/*` composition root uses. It is in the application ring rather than in
 * `apps/server` because the wiring is the *product* — which handler listens to which event, at
 * which priority, and which queue drives which job — and a composition root that re-derived it
 * would be a second copy of technical/02's table.
 *
 * ## Pool arithmetic, stated once
 *
 * The dispatcher needs `2 × APP_DISPATCH_MAX_CONCURRENCY + 1` connections
 * (`InsufficientPoolError`), and since WP-15d the pipeline's term is **flat**: one per job worker
 * this runtime starts — `stage.execute`, `mr.comment.debounce`, `pipeline.outbound`, `notify.digest`
 * (WP-32), `task.ask` (WP-31) and `deadline.sweep` (WP-56, one worker for every deadline) — each
 * holding one connection during each of its transactions.
 *
 * That is the whole of it because **no handler calls a provider any more**. Until WP-15d three did
 * (the intake branch check, the workpad, the status mapping), and each made its dispatch hold a
 * *third* connection: the executor's audit row commits in a transaction of its own (BD-003), which
 * nests inside the caller's, so the term was proportional to the dispatch concurrency rather than
 * flat. `apps/server/src/config.ts` counted it as `POOL_RESERVATIONS.auditPerDispatch`; that
 * constant is **0** now, and it is the receipt — while it is 1, the shape is back.
 *
 * **The count is not restated here.** This ring may not import `POOL_RESERVATIONS` (`biome.json`'s
 * application override), so the number lives in `apps/server/src/config.ts` alone, beside the two
 * schedules the *process* owns and this runtime does not start (`pipeline.intake.reconcile` and
 * `maintenance.schedule`, composed by `apps/server/src/pipeline.ts`). This paragraph used to carry
 * its own sum and its own count — "`POOL_RESERVATIONS.pipeline` is therefore **6**" — which was
 * already one stale (WP-36 made it 7) when WP-56 made it 8 (PROGRESS backlog 22's site 5; standing rule 63: an
 * arithmetic claim cannot be maintained from inside one file). What a worker added here owes is
 * one line in that constant, and `config.test.ts` is what notices.
 *
 * **A handler's settings read borrows nothing since WP-73.** Until then a handler read
 * `ProjectSettingsPort` on a connection borrowed inside its own transaction — a third, uncounted
 * connection per dispatch (PROGRESS backlogs 19 and 221). The port now takes the caller's
 * transaction, and a read with none handed in is refused while one is open
 * (`assertSettingsReadOutsideTransaction`, `settings.ts`), so "a dispatch holds two" is true of
 * what it borrows as well.
 */

import type { Id, IsoDateTime, RunOfferKind } from '@platform/contracts';
import { type AskRuntimeOptions, composeAsk } from '../ask/runtime.js';
import { noBudgetGuard } from '../cost/guard.js';
import type { EventHandler } from '../events/handler.js';
import { markTransactions } from '../events/open-transaction.js';
import type { MaintenanceSpendReader } from '../maintenance/ports.js';
import { startDigestRuntime } from '../notify/digest.js';
import { notifyHandlers } from '../notify/handlers.js';
import type { NotifyOptions } from '../notify/options.js';
import { personalNotifyHandler } from '../notify/personal-decide.js';
import type { PersonalNotificationOptions } from '../notify/personal-ports.js';
import type { Broadcast } from '../ports/broadcast.js';
import type { DependencyMetadataPort } from '../ports/dependency-metadata.js';
import type { EventStore } from '../ports/event-store.js';
import type { SecretRedactor } from '../ports/integrations/audit.js';
import { PIPELINE_OUTBOUND_POLLING_INTERVAL_SECONDS } from '../ports/job-queues.js';
import type { JobWorker } from '../ports/jobs.js';
import { JOB_QUEUES } from '../ports/jobs.js';
import type { Logger } from '../ports/logger.js';
import type { UnitOfWork } from '../ports/unit-of-work.js';
import type { UnrevokedRunCredentialStore } from '../recovery/run-credential.js';
import type { ShadowStore } from '../shadow/ports.js';
import { type ShadowReportOptions, shadowHandlers } from '../shadow/report.js';
import { createClaimAdmission } from './claim-admission.js';
import { createRunClaimant, type RunClaimant } from './claimant.js';
import { conflictWarningHandlers } from './conflict-warning.js';
import { coverageHandlers } from './coverage.js';
import { deadlineArmingHandler, deadlineSweepHandler, declareDeadlineQueue } from './deadlines.js';
import { deliveryMeasureHandlers } from './delivery-measures.js';
import { dependencyGateHandlers } from './dependency-gate.js';
import { epicSplitHandlers } from './epic-split.js';
import {
  declarePipelineQueues,
  type OutboundJobData,
  type PipelineJobOptions,
  type ReviewWindowData,
  reviewWindowHandler,
  type StageExecuteData,
  stageExecuteHandler,
} from './jobs.js';
import type { LiveRuns } from './live-runs.js';
import { mergeRequestReadyHandlers } from './merge-request-ready.js';
import { type PipelineOutboundOptions, pipelineOutboundHandler } from './outbound.js';
import { performOwedDuties } from './owed-duties.js';
import { ownerSyncHandlers } from './owner-sync.js';
import { ownerWriteBackHandlers } from './owner-write-back.js';
import type { PlatformMergePorts } from './platform-merge.js';
import { providerSignalHandlers } from './provider-signals.js';
import { resolveOnMergeHandler } from './resolve-on-merge.js';
import { reviewConversationHandlers } from './review-conversation.js';
import { reviewOnlyHandlers } from './review-only.js';
import { reviewThreadsRefreshHandlers } from './review-threads-refresh.js';
import { riskRoutingHandlers } from './risk-routing.js';
import { type PipelineSagaOptions, pipelineHandlers } from './saga.js';
import {
  createStageExecutor,
  type StageExecutor,
  type StageExecutorBootstrapPort,
  type StageExecutorOptions,
} from './stage-executor.js';
import type { OfferWithdrawalReason } from './store.js';
import { ticketLifecycleHandlers } from './ticket-lifecycle.js';
import { ticketLintHandlers } from './ticket-lint.js';
import { ticketStatusRecheckHandlers } from './ticket-status-recheck.js';

export interface PipelineRuntimeOptions extends PipelineSagaOptions, NotifyOptions {
  readonly unitOfWork: UnitOfWork;
  /** `APP_BASE_URL` — the link an ask's mirrored ticket comment points back at (WP-31). */
  readonly baseUrl: string;
  /**
   * Ask-the-task (WP-31): the store, the identity map, the runner and the planner.
   *
   * Required rather than optional, like `execution`: a process that runs the pipeline answers asks,
   * and a composition that could omit it is a deployment where `POST /api/tasks/:id/ask` writes a
   * row nothing ever picks up (standing rule 31 — an optional collaborator is an absent one).
   */
  readonly ask: AskRuntimeOptions;
  /**
   * Personal notifications (S-31.5, BD-036, TD-039 decision 5): the store the decision writes, the
   * channels the `notify_personal` duty opens, and the cause events it reads back.
   *
   * Required for `ask`'s reason: the `notify.personal` handler and the reminders decide whenever the
   * pipeline runs, and a composition that could omit this is one where a task's owner is never told.
   */
  readonly personalNotifications: PersonalNotificationOptions;
  /**
   * Everything the stage executor needs that the saga does not.
   *
   * `redactor` is omitted alongside `store` and `settings` because **this runtime supplies it**
   * (WP-52 round 2): it is the same {@link PipelineRuntimeOptions.redactor} the epic split and the
   * ask executor get, and a composition root that could pass a different one — or none — is a
   * deployment where one writer applies TD-012 step 2 and another does not.
   */
  readonly execution: Omit<
    StageExecutorOptions,
    | 'unitOfWork'
    | 'store'
    | 'settings'
    | 'logger'
    | 'context'
    | 'redactor'
    | 'calendar'
    | 'jobs'
    | 'eventStore'
  > &
    Pick<StageExecutorOptions, 'context'>;
  /**
   * How many `stage.execute` jobs this process handles at once — plans and offers, and gates. Since
   * WP-276 a job ends at the offer, so this is no longer a number of runs. @default 1
   */
  readonly stageConcurrency?: number;
  /**
   * How many runs the server's claimant runs at once — `APP_RUNNER_CONCURRENCY` (WP-276, TD-031
   * decision 13). @default DEFAULT_RUNNER_CONCURRENCY
   */
  readonly runnerConcurrency?: number;
  /**
   * The server claimant's **usage pause** (WP-285, TD-031 decision 11): present in `local` provider
   * mode, where the claimant runs on a subscription — a run a usage limit ended makes it claim
   * nothing until the reset, or for `defaultMs` (`APP_WORKER_USAGE_PAUSE_DEFAULT`) when the limit
   * named none. Absent (`api` mode) it never pauses.
   */
  readonly claimantUsagePause?: { readonly defaultMs: number };
  /**
   * The transport the claimant listens on for `run_offers` (WP-276). Absent, it polls only — which a
   * test harness that drives {@link PipelineRuntime.claimant} by hand never needs anyway.
   */
  readonly broadcast?: Broadcast;
  /**
   * Who drives the claimant (WP-276): `loop` — {@link PipelineRuntime.start} starts its wake-ups and
   * poll, as production does — or `caller`, a test harness that plays the worker and calls
   * `claimant.drain()` itself, so no timer claims behind its back. @default 'loop'
   */
  readonly claimantDrivenBy?: 'loop' | 'caller';
  /**
   * Whether this process composes the **server's claimant loop** (WP-277, TD-031 decision 13,
   * TD-028's 2026-11-04 amendment) — what decision 5's *"by configuration, never by `ROLE`"* governs
   * since WP-276.
   *
   * Until WP-276 this decided whether the process subscribed `stage.execute` and `task.ask` at all,
   * because the run happened inside the job and a process with no runner would fail every agent stage
   * it took — at the price that a runner-less instance left the **platform gates** queued too. Now a
   * job plans, offers and evaluates gates and needs no runner, so **every** process with a worker half
   * subscribes both queues, and this flag decides only whether the process also **claims** offers:
   * `true` with a launcher URL and token (or the in-process provisioner), `false` otherwise — and then
   * the start log says it is not a claimant, and its offers wait for one (`/readyz`'s `claimants`).
   *
   * Defaults to **`true`**, which keeps every existing composition (the e2e tiers, `pipeline.test.ts`
   * and the census) running its runs: those processes compose a runner.
   */
  readonly runsAgents?: boolean;
  /**
   * The package-registry client the dependency gate asks for a licence (WP-38, Q84).
   *
   * Optional, and the only optional collaborator here that is **not** standing rule 31's absent
   * one: the shipped answer for an instance with no declared registry host is a *stated*
   * `not_checked` (`UNCONFIGURED_DEPENDENCY_METADATA`), which the panel prints, and the gate works
   * identically without it. `apps/server` composes the real client only when
   * `APP_DEPENDENCY_REGISTRY_HOSTS` names a host.
   */
  readonly dependencyMetadata?: DependencyMetadataPort;
  /**
   * Shadow mode's store (WP-34) — `shadow_batches`, `shadow_batch_tickets` and `shadow_reports`.
   *
   * Required rather than optional, unlike {@link PipelineRuntimeOptions.dependencyMetadata}: the
   * report handler is registered unconditionally and `EVENT_CONSUMPTION` declares
   * `shadow.report.created` **handled**, so a runtime composed without it would sweep an event it
   * had promised a consumer for (the sweeper completeness property `consumption.ts` exists to
   * keep). A deployment that runs no shadow batch simply never produces the event.
   */
  readonly shadow: ShadowStore;
  /**
   * The history bootstrap's store (WP-35) — `history_bootstrap_batches`, `_chunks`.
   *
   * **Optional**, unlike {@link PipelineRuntimeOptions.shadow}, and the difference is a real one
   * rather than an inconsistency: the bootstrap registers **no handler here** (its
   * `artifact.created` trigger belongs to `createHistoryBootstrapRuntime`), so a runtime composed
   * without it promises no consumer for anything. What it changes is the stage executor's
   * admission: absent means the batch cap is **not asked**, which is safe because nothing can
   * create a mining task on a build with no bootstrap store — `collectHistory` takes the writer.
   */
  readonly bootstrap?: StageExecutorBootstrapPort;
  /**
   * The maintenance scheduler's spend reader (WP-36) — `features.maintenance.budget_usd`'s carrier.
   *
   * **Optional** for {@link PipelineRuntimeOptions.bootstrap}'s reason and with the same pairing:
   * this runtime registers no maintenance handler (the schedule is a cron the composition root
   * starts, beside `registerPartitionMaintenance`), so its absence promises no consumer for
   * anything; what it changes is the stage executor's admission, and a build with no scheduler
   * creates no chore to admit.
   */
  readonly maintenance?: MaintenanceSpendReader;
  /**
   * Where the `revoke_run_credential` duty re-validates a recovery wake-up (WP-77, PROGRESS
   * backlog 155) — the same store the recovery pass finds with.
   *
   * **Optional**, and absent is not a silent path: the duty **refuses** and logs, rather than
   * revoking without asking whether the address's one attempt was spent. A runtime composed
   * without it is one whose composition root does not run the credential site either — the pass
   * is what enqueues the duty.
   */
  readonly runCredentials?: UnrevokedRunCredentialStore;
  /**
   * S-28.15 (TD-038): what the platform's merge needs from the composition root — pg-boss's
   * review-window read and the inbound recorder. Absent, the platform merges nothing and says so.
   */
  readonly platformMerge?: PlatformMergePorts;
  /**
   * TD-012 step 2 over the untrusted text this runtime's handlers **store** (WP-40 round 2).
   *
   * Today that is the epic split's queue — a model's proposed child tickets, written inside the
   * dispatcher's transaction where no binding can be resolved, so the platform's own pattern rules
   * are the redaction available (`epic-split.ts`'s module note has the division and the residual).
   * Required rather than optional, because an optional security dependency is an absent one
   * (standing rule 31) and this is the same redactor `routes/commands.ts` and the ask executor are
   * given.
   */
  readonly redactor: SecretRedactor;
  /**
   * The project stream's next sequence (WP-61) — what the two delivery-measure duties append their
   * events with (`delivery-measures.ts` says why the **project** stream).
   *
   * Required, for standing rule 31's reason (an optional collaborator is an absent one): the two
   * handlers that enqueue those duties are registered unconditionally, so a runtime without it
   * would enqueue wake-ups its own outbound worker could only fail.
   */
  readonly eventStore: Pick<EventStore, 'nextStreamSequence'>;
  /**
   * The runs this process holds — the register the composition root wrapped its runner in — so
   * that {@link PipelineRuntime.stop} can **hand them back** (WP-144, PROGRESS backlog 432).
   *
   * Optional, and absent is a statement rather than a gap: a process that runs no agent holds no
   * run, and a test composition with no register keeps the old drain (it waits for the run).
   */
  readonly liveRuns?: Pick<LiveRuns, 'stopAll'>;
}

export interface PipelineRuntime {
  /** Registered on the `EventBus` by the composition root, in TD-005's core band. */
  readonly handlers: readonly EventHandler[];
  readonly executor: StageExecutor;
  /**
   * The server's claimant loop (WP-276), or `null` in a process composed without one
   * ({@link PipelineRuntimeOptions.runsAgents}). Started by {@link start}; a test harness drains it.
   */
  readonly claimant: RunClaimant | null;
  /**
   * Withdraws an open offer through its kind's executor — a stage's escalates its task, an ask's
   * refuses the ask — answering `false` when a claim took it first (WP-278: the offer-timeout
   * recovery row's ending, `../recovery/offer-timeout.ts`).
   */
  withdrawOffer(
    offer: { readonly runId: Id; readonly kind: RunOfferKind },
    reason: OfferWithdrawalReason,
  ): Promise<boolean>;
  /** Declares the queues and starts the workers. Idempotent. */
  start(): Promise<void>;
  /**
   * Stops the workers; the handlers stop with the bus.
   *
   * **A run in flight is handed back** (WP-144): every worker is told to stop taking jobs first,
   * then every run this process holds is stopped with `shutdown`, and only then are the workers'
   * drains awaited — each `stage.execute`/`task.ask` job records its run's ending and re-enqueues
   * its stage entry (or ask) before it returns. Before WP-144 the drain waited for the run itself,
   * which nothing ended, until `APP_SHUTDOWN_TIMEOUT_MS` killed the process (backlog 432).
   */
  stop(): Promise<void>;
}

export const createPipelineRuntime = (options: PipelineRuntimeOptions): PipelineRuntime => {
  const logger: Logger | undefined = options.logger;
  /**
   * Every transaction the pipeline opens is marked as open (WP-15d).
   *
   * The dispatcher marks the handler path itself; this covers the job path, so a stage executor or
   * a job that reaches a provider from inside its own transaction is refused rather than reviewed
   * for. A decorator, because there are several `UnitOfWork` implementations and a rule maintained
   * in each of them drifts (standing rule 7).
   */
  const unitOfWork = markTransactions(options.unitOfWork);
  const executor = createStageExecutor({
    ...options.execution,
    unitOfWork,
    store: options.store,
    settings: async (projectId, tx) => options.settings.forProject(projectId, tx),
    // WP-275a: where `settleRun` enqueues a start failure's retry and a hand-back's re-run, and the
    // run stream it rebuilds a run's aggregate from — the runtime's own, as every handler's.
    jobs: options.jobs,
    // WP-56: the calendar a blocking question's deadline is computed on — the saga's own, so the
    // stage executor and the approval gates cannot resolve `1 working day` on two calendars.
    calendar: options.calendar,
    // WP-52: TD-012 step 2 over the artifact this executor stores — the **same** redactor the epic
    // split and the ask executor get, supplied here rather than through `execution:` so a
    // composition root cannot give one writer the pattern rules and another writer none.
    redactor: options.redactor,
    // WP-34: the separate shadow budget and the comparison base. Supplied here rather than left to
    // the composition root's `execution` block, because the same store is what makes a shadow task
    // exist at all — see `StageExecutorOptions.shadow`.
    shadow: options.shadow,
    // WP-35: the history bootstrap's per-batch cap, asked only for a task on that template.
    ...(options.bootstrap === undefined ? {} : { bootstrap: options.bootstrap }),
    // WP-36: the maintenance budget, asked only for a chore this platform scheduled.
    ...(options.maintenance === undefined ? {} : { maintenance: options.maintenance }),
    ...(logger === undefined ? {} : { logger }),
  });

  const jobOptions: PipelineJobOptions = {
    ...options,
    unitOfWork,
    executor,
    // WP-79: the stage-start ticket re-read fills a missing requester from the reporter, through
    // the same identity map the ask handler and the reviewer routing read.
    identities: options.ask.identities,
  };
  const ask = composeAsk({
    ...options.ask,
    unitOfWork,
    store: options.store,
    settings: options.settings,
    stopReasons: options.execution.stopReasons,
    jobs: options.jobs,
    ids: options.ids,
    clock: options.clock,
    context: options.execution.context,
    eventStore: options.eventStore,
    // WP-48 (backlog 120): the **same** lease the stage executor was given, so an ask's run is held
    // by this process's one owner string and is swept at the lease bound rather than an hour later
    // by the wall-clock backstop. Taken from `execution` rather than added to `AskRuntimeOptions`,
    // so a composition root cannot pass one and forget the other.
    ...(options.execution.lease === undefined ? {} : { lease: options.execution.lease }),
    // WP-275a: the same seal and the same environment as the stage executor, so an ask's run is
    // planned, stored and read back exactly as a stage's is.
    runPlans: options.execution.runPlans,
    ...(options.execution.runEnvironment === undefined
      ? {}
      : { runEnvironment: options.execution.runEnvironment }),
    ...(logger === undefined ? {} : { logger }),
  });
  // The outbound queue's duties include the notification band's, which needs the store and the
  // organisation's zone; `PipelineJobOptions` is the stage executor's shape and does not carry them.
  const outboundOptions: PipelineOutboundOptions = {
    ...options,
    unitOfWork,
    asks: options.ask.asks,
    // WP-37: the same identity map the ask handler resolves an author with, read in the other
    // direction by the reviewer fallback. One collaborator rather than two of the same table.
    identities: options.ask.identities,
    // WP-38: absent unless an operator declared a registry host, in which case every lookup
    // answers `not_checked` and the gate still gates.
    ...(options.dependencyMetadata === undefined
      ? {}
      : { dependencyMetadata: options.dependencyMetadata }),
    shadow: options.shadow,
    // WP-77: the recovery revoke's re-validation. Absent, the duty refuses by name.
    ...(options.runCredentials === undefined ? {} : { runCredentials: options.runCredentials }),
    ...(options.platformMerge === undefined ? {} : { platformMerge: options.platformMerge }),
  };
  // WP-34: the two shadow handlers and the `shadow_report` duty share one options object, because
  // they are the deciding and the calling halves of the same feature (WP-15d's shape).
  const shadowOptions: ShadowReportOptions = { ...options, unitOfWork, shadow: options.shadow };
  const workers: JobWorker[] = [];

  /**
   * **The server's claimant** (WP-276, TD-031 decisions 2–3 and 13): composed only where runs can be
   * run. It claims offers — a stage's and an ask's — runs each from its stored plan on the same
   * runner, heartbeat and stop register the executors were given, and settles each through its
   * kind's ending: `settleRun` for a stage, the ask's own for an ask.
   */
  const claimant: RunClaimant | null =
    (options.runsAgents ?? true)
      ? createRunClaimant({
          unitOfWork,
          store: options.store,
          runner: options.execution.runner,
          stopReasons: options.execution.stopReasons,
          context: options.execution.context,
          clock: options.clock as { now(): IsoDateTime },
          runPlans: options.execution.runPlans,
          ...(options.execution.runEnvironment === undefined
            ? {}
            : { runEnvironment: options.execution.runEnvironment }),
          ...(options.execution.lease === undefined ? {} : { lease: options.execution.lease }),
          settle: {
            stage: async (request) => executor.settle(request),
            ask: async (request) => ask.executor.settle(request),
          },
          // TD-031 §2 (backlog 744): the executor's own budget questions, asked again at the claim.
          admission: createClaimAdmission({
            store: options.store,
            settings: async (projectId, tx) => options.settings.forProject(projectId, tx),
            budgets: options.execution.budgets ?? noBudgetGuard,
            context: options.execution.context,
            ...(logger === undefined ? {} : { logger }),
          }),
          unplanned: async () => {
            const found = await unitOfWork.transaction(async (scope) =>
              options.store.offers.openWithoutPlan(scope.tx, 10),
            );
            for (const offer of found) {
              await (offer.kind === 'stage'
                ? executor.withdrawUnplanned(offer.runId)
                : ask.executor.withdrawUnplanned(offer.runId));
            }
            return found.length;
          },
          ...(options.runnerConcurrency === undefined
            ? {}
            : { concurrency: options.runnerConcurrency }),
          ...(options.claimantUsagePause === undefined
            ? {}
            : { usagePause: options.claimantUsagePause }),
          ...(logger === undefined ? {} : { logger }),
        })
      : null;

  return {
    /**
     * The saga's handlers, plus review-only mode's three (WP-24), the ticket linter's two (WP-25)
     * and the rebase gate's conflict warning (WP-26).
     *
     * Registered here rather than inside `pipelineHandlers` because `review-only.ts` and
     * `ticket-lint.ts` import from `saga.ts` (`priorityRankOf`, `PipelineSagaOptions`), and the
     * reverse import would close a module cycle — backlog 21's shape, which this repository has
     * already paid for once.
     */
    handlers: [
      ...pipelineHandlers(options),
      ...reviewOnlyHandlers(options),
      // WP-179 (TD-029 decision 10): the review conversation — findings, replies, resolutions.
      ...reviewConversationHandlers(options),
      ...ticketLintHandlers(options),
      ...conflictWarningHandlers(options),
      // WP-37: the rebase gate's other duty — classify the diff, route the reviewers.
      ...riskRoutingHandlers(options),
      // WP-39: the coverage delta, on `ci.pipeline.finished` rather than on a stage transition.
      ...coverageHandlers(options),
      // WP-38: the dependency gate, on the Developer stage's own completion (product/04:58).
      ...dependencyGateHandlers(options),
      // Backlog 486: a pipeline for the Developer's head when it has none, the merge request marked
      // ready at `ready_for_merge`, and put back to draft when an agent changes it after Ready.
      ...mergeRequestReadyHandlers(options),
      // WP-34: the shadow report at the human stage, and the batch's own completion.
      ...shadowHandlers(shadowOptions),
      // The notify band (WP-32), TD-005 priority 210 — the one handler outside the core and
      // integrations bands, and the reason `EVENT_CONSUMPTION`'s two budget entries are `handled`.
      ...notifyHandlers(options),
      // S-31.5 (BD-036, TD-039 decision 5): the task owner's personal notifications, at 220 — the
      // six classes the owner waits in, decided here and sent by the `notify_personal` duty.
      personalNotifyHandler(options),
      // Ask-the-task (WP-31), TD-005 core band at 60: `ticket.comment.added`'s first consumer.
      ...ask.handlers,
      // WP-40: the spike's report duty, the epic split's queue, and the decision that ends the wait.
      ...epicSplitHandlers({ ...options, unitOfWork }),
      // WP-56: the three deadlines' timers, armed after commit at TD-005 priority 15 — the
      // "timer (15)" technical/02's catalogue gives `task.question.asked`.
      deadlineArmingHandler(options),
      // WP-60: two provider signals written down — an edited ticket marks the live tasks'
      // snapshots stale (Q61 (b)), and a push nobody on the platform made moves the recorded head.
      ...providerSignalHandlers(options),
      // S-26.1 (TD-031's 2026-11-06 amendment item 2): an edited ticket's live task follows its
      // assignee — the decision here, the read in the `owner_sync` duty.
      ...ownerSyncHandlers(options),
      // S-28.5 (M28 ruling 4): a ticket a person finished or took stops its live task.
      ...ticketStatusRecheckHandlers(options),
      // S-26.3 (TD-031's 2026-11-06 amendment item 4): an owner the platform set is written back
      // to the tracker on a binding that opts in — the decision here, the call in the duty.
      ...ownerWriteBackHandlers(options),
      // WP-61: the size of a merge the platform made, and the defect trace of a bug ticket — two
      // measurements the delivery metrics need and no event carried (PROGRESS backlog 179, 114).
      ...deliveryMeasureHandlers(options),
      // WP-111 (backlog 302): a bug task's merge resolves the issues its ticket links, on an
      // errors binding that sets `resolve_on_merge` — the decision here, the call in the duty.
      resolveOnMergeHandler(options),
      // WP-90 (backlog 210): a thread resolved without a comment re-counts the review threads.
      ...reviewThreadsRefreshHandlers(options),
      // WP-177 (TD-029 decisions 4 and 5): the lifecycle's moments at 110, beside the status
      // mapping they supersede, and the release on cancellation.
      ...ticketLifecycleHandlers(options),
    ],
    executor,
    claimant,
    withdrawOffer: async (offer, reason) =>
      offer.kind === 'stage'
        ? executor.withdrawOffer(offer.runId, reason)
        : ask.executor.withdrawOffer(offer.runId, reason),
    start: async () => {
      // Declared whatever this process subscribes: a queue that exists is a queue whose depth is a
      // metric, and TD-028's honest consequence — "a deployment with no runner leaves
      // `stage.execute` jobs queued" — is only visible if the queue is there to hold them.
      await declarePipelineQueues(options.jobs);
      await declareDeadlineQueue(options.jobs);
      await ask.declareQueue();
      /**
       * `stage.execute` on **every** process with a worker half (WP-277, TD-031 decision 13): a job
       * plans, offers and evaluates the platform gates, and needs no runner — so a core with no
       * launcher still moves tasks through `ci_gate`, `rebase_gate` and `merged_gate`, and its agent
       * stages wait as offers.
       */
      workers.push(
        await options.jobs.work<StageExecuteData>({
          queue: JOB_QUEUES.stageExecute,
          // WP-184: the owed duties run before the plan, with the job's own options.
          handler: stageExecuteHandler(jobOptions, (stored, entry) =>
            performOwedDuties(jobOptions, stored, entry),
          ),
          concurrency: options.stageConcurrency ?? 1,
        }),
      );
      workers.push(
        await options.jobs.work<ReviewWindowData>({
          queue: JOB_QUEUES.mrCommentDebounce,
          handler: reviewWindowHandler(jobOptions),
          concurrency: 1,
        }),
      );
      // WP-32: the digest tick. It is started here rather than by the composition root because it
      // is the pipeline's own schedule — `createPipelineRuntime` is where "which queue drives which
      // job" is written down, and a composition root that started it separately would be a second
      // copy of that decision. One more pooled connection, counted in `POOL_RESERVATIONS.pipeline`.
      workers.push(await startDigestRuntime(outboundOptions));
      /**
       * WP-31: one ask at a time, one more pooled connection (`POOL_RESERVATIONS.pipeline`).
       *
       * On every process with a worker half since WP-277, like `stage.execute`: the job plans the
       * ask's run and **offers** it (`kind = 'ask'`, TD-031 decision 13), so it needs no runner, and a
       * core with no server runner still has its asks offered to whoever claims them.
       */
      workers.push(await ask.startWorker());
      /**
       * WP-56: the deadline timers — one worker for every kind, one more pooled connection
       * (`POOL_RESERVATIONS.pipeline`). Subscribed **unconditionally**, unlike `stage.execute`: an
       * expiry is a row write and an escalation, never a run, so TD-028 decision 5's reason for
       * gating the agent queues does not apply, and a process that runs no agent must still stop a
       * question from waiting for ever.
       */
      workers.push(
        await options.jobs.work({
          queue: JOB_QUEUES.deadlineSweep,
          handler: deadlineSweepHandler({ ...options, unitOfWork }),
          concurrency: 1,
        }),
      );
      workers.push(
        await options.jobs.work<OutboundJobData>({
          queue: JOB_QUEUES.pipelineOutbound,
          handler: pipelineOutboundHandler(outboundOptions),
          // WP-124, backlog 392: its own, shorter interval — a burst of intakes lands here, and a
          // worker takes one job per interval. The constant has the measurement and the cost.
          pollingIntervalSeconds: PIPELINE_OUTBOUND_POLLING_INTERVAL_SECONDS,
          /**
           * One, and the trade is stated rather than assumed.
           *
           * One worker keeps a task's outbound calls in the order its handlers decided on, and
           * costs one pooled connection. What it buys the *dispatcher* is the whole of this work
           * package — a slow provider no longer stops every project's events — and what it does
           * not buy is isolation between projects on this queue: a provider that takes ten seconds
           * delays the ticket writes of everything behind it. That is a throughput knob, not a
           * correctness one, and it is deliberately not exposed until something measures a need
           * for it: each unit of concurrency is another connection in `requiredPoolConnections`.
           *
           * **A duty never waits long here for a task's duty lease** (WP-184 review round 1): the
           * review conversation's three duties and `ticket_lifecycle` take the task's lease, which
           * the `stage.execute` job may hold while it posts before a plan. Waiting for it would stall
           * every project's outbound work behind one task, so they wait
           * `OUTBOUND_DUTY_LEASE_WAIT_MS` (2 s) and then throw into the job's retry, whose next turn
           * replays what the holder recorded (`duty-lease.ts`).
           */
          concurrency: 1,
        }),
      );
      // WP-276: the claimant loop, last — the queues it settles into are declared and subscribed.
      if (claimant === null) {
        logger?.info(
          {},
          'this process is not a claimant: no launcher (APP_LAUNCHER_URL and APP_LAUNCHER_TOKEN) or in-process provisioner is configured, so it plans, offers and evaluates gates but runs no agent run',
        );
      } else if ((options.claimantDrivenBy ?? 'loop') === 'loop') {
        await claimant.start(options.broadcast);
      }
    },
    stop: async () => {
      const stopping = workers.splice(0, workers.length);
      // Every worker stops *taking* jobs before any run is stopped (pg-boss sets the flag
      // synchronously), so a hand-back's re-enqueue is not taken by this process on its way out —
      // and the claimant stops *claiming* offers the same way (WP-276: `stop` sets its flag before
      // its first await), so no offer is claimed only to be handed back at once.
      const drains = stopping.map(async (worker) => worker.stop());
      const claimantStopped = claimant?.stop();
      const handedBack = options.liveRuns?.stopAll({ reason: 'shutdown' }) ?? 0;
      if (handedBack > 0) {
        logger?.info(
          { runs: handedBack },
          'stopping: the runs this process holds are handed back and will be started again',
        );
      }
      await Promise.all(drains);
      // The claimant's sessions were stopped above; each settles its hand-back before this resolves.
      await claimantStopped;
    },
  };
};
