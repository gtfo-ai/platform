/**
 * The composition root (technical/01: "`apps/server` — Fastify composition root").
 *
 * Everything the process owns is constructed here, in dependency order, and torn down in the
 * reverse one. Nothing below `apps/` reaches for a singleton, which is what lets the e2e tier run
 * two whole instances in one process.
 *
 * ## Start-up order, and why
 * 1. **Configuration**, validated whole (`config.ts`). A process that starts has a valid config.
 * 2. **Logger and metrics** — before anything that can fail, so the failure is logged structurally.
 * 3. **Pool.** Every connection starts as the least-privilege role (WP-03).
 * 4. **Eventing** (`createEventing`), which refuses a pool too small for the dispatcher.
 * 5. **Jobs**, on the same pool via `asJobsDatabase`, with pino as pg-boss's `onError` — pg-boss
 *    reports background failures on an `error` channel, and the default (`process.emitWarning`)
 *    puts them somewhere no log aggregator looks.
 * 6. **Partition maintenance** (`registerPartitionMaintenance`). WP-03 built the daily cron and
 *    WP-05 the registration; until this call existed, nothing ran it, and a long-lived instance
 *    would eventually insert into a month with no partition. Its worker joins the shutdown. The
 *    **price-table** maintenance (WP-19) is registered beside it, for the same reason: a schedule
 *    the process owns rather than a step of a ticket's journey.
 * 7. **Outbox worker**, then **auth**, **SSE hub**, **HTTP**.
 *
 * ## Shutdown order (TD-002)
 * `readyz` 503 → Fastify `preClose` drains the SSE streams with a `shutdown` frame → Fastify closes
 * the server → the held inbound connections close (WP-43: Slack's socket, the other inbound door)
 * → the outbox worker and dispatcher drain → the partition-maintenance worker stops →
 * pg-boss stops → the pool closes. That is the reverse of start-up, which is the point: draining
 * the streams after closing the sockets drains nothing, stopping pg-boss before the dispatcher has
 * finished would strand an in-flight handler, and closing the pool before the workers stop turns a
 * clean drain into a burst of connection errors. `stopCallbacks` is built with `unshift`, so the
 * reversal is structural rather than a list somebody has to keep in the right order by hand.
 *
 * What `stop()` does **not** promise is that every socket is gone when it resolves: pg-pool fires
 * its end callback as soon as its client list is empty, without waiting for the `client.end()`
 * calls it just made. So a connection of this instance can still be attached for a few
 * milliseconds afterwards, and receive a FATAL. That is why the pool carries an `'error'` listener
 * (`packages/infrastructure/src/db/pool-errors.ts`); it cost a CI job before it did.
 *
 * ## A note for whoever registers the first event handler here
 * A handler that captures the bus and calls the **public** `dispatch()` self-deadlocks at
 * `APP_DISPATCH_MAX_CONCURRENCY=1`: the outer dispatch holds the only slot, and the inner one waits
 * for it. Only *chained* events — the ones a handler returns or appends through its transaction
 * scope — inherit the dispatcher's slot. Emit, never dispatch.
 */

import { randomUUID } from 'node:crypto';
import type {
  InboundConnectionsHandle,
  Jobs,
  Logger,
  SecretRedactor,
  WebhookIngress,
} from '@platform/application';
import {
  composeSecretRedactors,
  createDeadLetterCommands,
  createLiveRuns,
  createWipRaisedRecorder,
  createWorkingCalendar,
  DEFAULT_WEBHOOK_RATE_LIMIT_POLICY,
  exactSecretRedactor,
  SHADOW_BATCH_BLOCKED_DETAIL,
  shadowBatchBlocker,
  sweepReadiness,
  undeliveredNotificationBounds,
} from '@platform/application';
import type { IsoDateTime } from '@platform/contracts';
import {
  cost as costAdapters,
  db as dbAdapters,
  errorReporting as errorReportingAdapters,
  eventing as eventingAdapters,
  jobs as jobsAdapters,
  notify as notifyAdapters,
  pipeline as pipelineAdapters,
  redaction as redactionAdapters,
} from '@platform/infrastructure';
import type { ProviderRegistration } from '@platform/integrations';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { agentRunEnvironment } from './agent.js';
import { buildApp } from './app.js';
import { composeAsks } from './asks.js';
import { createAuth } from './auth/better-auth.js';
import { bootstrapAdministrator } from './auth/bootstrap.js';
import { createSetupState } from './auth/setup-state.js';
import {
  composeHistoryBootstrap,
  createHistoryBootstrapCommands,
  createHistoryBootstrapGate,
} from './bootstrap.js';
import { composeBreakdown } from './breakdown.js';
import { createTaskCommands } from './commands.js';
import { deprecatedEnvironment, loadServerConfig, type ServerConfig } from './config.js';
import { enqueueOnlyJobs } from './enqueue-only-jobs.js';
import {
  coreReportingSecrets,
  type ReportingTransport,
  reportingLogHook,
  sentryClientFactory,
} from './error-reporting.js';
import { createIdentityLinkCommands } from './identity-links.js';
import { composeInboundConnections } from './inbound-connections.js';
import {
  composeKnowledgeIndexing,
  composeKnowledgeMirror,
  createKnowledgeCommands,
  createOrganisationAccountCredentials,
} from './knowledge.js';
import { asLoggerPort, createLogger, type PinoLogger } from './logging.js';
import { createManualJobsSeenReader } from './manual-jobs-seen.js';
import { createMetrics, type Metrics } from './metrics.js';
import {
  createNotificationChannelChecks,
  createSlackAccountWorkspaces,
  databaseNotificationChannelReaders,
} from './notification-channel-checks.js';
import { createPlatformEmail } from './notification-email.js';
import { composeTelegramLinkPolling } from './notification-link-polling.js';
import {
  composeOnboardingRecording,
  createOnboardingCommands,
  createRediscoveryGate,
} from './onboarding.js';
import { createPersonalChannels } from './personal-channels.js';
import {
  composeIntegrationStack,
  composePipeline,
  composeWebhookIngress,
  createProjectIntegrationsPort,
  createProjectSettingsPort,
  type PipelineComposition,
} from './pipeline.js';
import { createProjectConfigCommands } from './project-config.js';
import { listedModelIds } from './queries/cost-queries.js';
import { serverClaimantRunning } from './queries/execution-queries.js';
import { countStaleCommandClaims } from './queries/idempotency-queries.js';
import { readLiveEvents } from './queries/live-event-queries.js';
import { listRunMessages } from './queries/pipeline-queries.js';
import { findRecentTaskHeads } from './queries/project-queries.js';
import { anySignInRecorded, recordFirstSignIn } from './queries/setup-state-queries.js';
import { createPostgresWorkerStore } from './queries/worker-queries.js';
import { createReadinessCheck } from './readiness.js';
import { roleCapabilities, roleIsIdle } from './role.js';
import { CLAIM_IN_FLIGHT_MS } from './routes/idempotency.js';
import { createShadowCommands } from './shadow.js';
import { startDomainEventBridge } from './sse/domain-event-bridge.js';
import { SseHub } from './sse/hub.js';
import { startTranscriptBridge } from './sse/transcript-bridge.js';
import { createStorageSamplers } from './storage.js';
import { createTaskStartCommands } from './task-start.js';
import { createTicketStatusReader } from './ticket-statuses.js';
import { BUNDLED_WEB_ROOT } from './web/bundle.js';
import { composeRemoteRuns } from './worker-protocol.js';
import { composeRemoteRunCalls, offerDisplaysOf } from './worker-run-calls.js';
import { readWorkerComposeTemplate } from './workers/compose.js';
import { createCoreDigestSource } from './workers/digests.js';
import { createWorkerReleaseSource } from './workers/release.js';
import {
  composeOrphanWorkspaceReaper,
  composeRunWorkspaces,
  createRunGitCredentialMinter,
} from './workspaces.js';

export interface ServerRuntime {
  readonly config: ServerConfig;
  readonly app: FastifyInstance;
  /**
   * The job client this process started — the whole runtime on a worker role, the enqueue-only
   * sender on `ROLE=api` (WP-72) — or `null` for a role that starts none (none exists in this
   * build).
   *
   * A **labelled seam**, and the only caller is the e2e tier (WP-15d): a job is at-least-once and
   * pg-boss re-delivers one whose lease expired, and there is no other way to ask a running
   * instance "what happens when the same wake-up arrives twice?" — which is the question that makes
   * the idempotency store `composePipeline` builds load-bearing rather than merely supplied
   * (standing rule 35). Exposed rather than reached for through pg-boss's own tables, so the test
   * enqueues through the same adapter the pipeline does.
   */
  readonly jobs: Jobs | null;
  readonly logger: PinoLogger;
  readonly metrics: Metrics;
  readonly hub: SseHub;
  readonly pool: pg.Pool;
  /**
   * The held inbound connections this process opened (WP-43), or `null` for a role that composes
   * no integration stack. A **labelled seam** like `jobs`: the e2e tier reads `status()` to wait
   * for a socket to be open and calls `relist()` rather than sleeping out the interval.
   */
  readonly heldConnections: InboundConnectionsHandle | null;
  /**
   * This process's minted-credential shape refresher (WP-80, WP-107). A **labelled seam** like
   * `jobs`: the rules it installs are module state, which every instance of one Node process shares,
   * so the only thing a test can read **per instance** is this refresher's own `status()` — whether
   * it subscribed the shape topic and how many reads a notification started. The per-`ROLE` census
   * (`test/integration/redaction/shape-refresh-roles.integration.test.ts`) reads it.
   */
  readonly mintedCredentialShapes: Pick<redactionAdapters.MintedCredentialShapeRefresh, 'status'>;
  /**
   * Whether **this process** composed the server claimant (WP-277, TD-031 decision 13) — its
   * configuration, never its `ROLE`. A **labelled seam** like `jobs`: since WP-281 `/readyz`'s
   * `claimants` is the **instance's** answer (another process's fresh `server_claimants` row reads
   * `server` too, backlog 722), and the liveness row's holder is module state every instance of one
   * Node process shares, so this is the per-process fact the e2e role table reads.
   */
  readonly claimantComposed: boolean;
  /**
   * This process's error reporter (WP-295): off (`dsn()` is `null`) unless `SENTRY_DSN` is set. A
   * **labelled seam** like `jobs`: a test flushes it before reading what its transport received.
   */
  readonly errorReporter: errorReportingAdapters.ErrorReporter;
  /** The address the HTTP server is listening on, once `listen()` has run. */
  listen(): Promise<string>;
  stop(): Promise<void>;
}

export interface StartRuntimeOptions {
  readonly config?: ServerConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Test seam: pino writes here instead of stdout. */
  readonly logDestination?: Parameters<typeof createLogger>[0]['destination'];
  /**
   * Overrides for the pipeline composition, or `null` to start no pipeline at all.
   *
   * **Absent is the production path and it composes the pipeline** (WP-15b). WP-15a had to take the
   * audit sink as an argument because nothing implemented `IntegrationAuditLog`; migration `0013`
   * and `@platform/infrastructure`'s adapters closed that, so `startRuntime()` — the call
   * `main.ts:18` and `scripts/dev.mjs` make, with no options at all — now builds a real one. What
   * a caller may still replace is listed on {@link PipelineComposition}: the agent runner (Q52) and
   * the provider registry.
   *
   * **`null` is a seam, and it is labelled as one.** No production path passes it: `pipeline.ts`
   * can compose from a pool alone. It exists because `sweepReadiness` — the gate that stops a
   * partial consumer from completing another process's dispatch, and the predicate behind
   * `/readyz`'s `dispatch` check — has no other way to be driven end-to-end once `apps/server`
   * always registers the full handler set, and the failure it guards (a build whose registry drifts
   * from `EVENT_CONSUMPTION`) is real. `test/e2e/pipeline/uncomposed.e2e.test.ts` is its only user.
   */
  readonly pipeline?: PipelineComposition | null;
  /** Test seam: how the error reporter sends an envelope (default: the SDK's HTTP transport). */
  readonly errorReportingTransport?: ReportingTransport;
}

/** Build metadata; a container image sets these, a checkout has none. */
const buildInfo = (env: Readonly<Record<string, string | undefined>>) => ({
  version: env.APP_VERSION?.trim() || '0.0.0-dev',
  commit: env.APP_COMMIT?.trim() || null,
  builtAt: env.APP_BUILT_AT?.trim() || null,
});

export const startRuntime = async (options: StartRuntimeOptions = {}): Promise<ServerRuntime> => {
  const env = options.env ?? process.env;
  const config = options.config ?? loadServerConfig(env);
  const capabilities = roleCapabilities(config.role);

  /**
   * Optional error reporting (WP-295, TD-023's 2026-11-05 amendment): fed by this process's own
   * `error`/`fatal` lines, each event rebuilt from an allow-list and redacted by the core's secrets
   * and TD-012's patterns. Off — and the SDK never loaded — while `SENTRY_DSN` is unset.
   */
  const build = buildInfo(env);
  const reportingSecrets = exactSecretRedactor(coreReportingSecrets(config));
  /**
   * The run credentials this process mints (WP-76's one registry, `stack.runSecrets`), set once the
   * integration stack is composed below — read per event, so a credential minted after start is
   * redacted from the next report. An integration's own credentials are decrypted per call and held
   * in no process registry, so only the patterns cover them here (BACKLOG 1043).
   */
  let runSecretsRedactor: SecretRedactor | null = null;
  const errorReporter = errorReportingAdapters.createErrorReporter({
    createClient: sentryClientFactory({
      secrets: () =>
        runSecretsRedactor === null
          ? reportingSecrets
          : composeSecretRedactors(reportingSecrets, runSecretsRedactor),
      ...(options.errorReportingTransport === undefined
        ? {}
        : { transport: options.errorReportingTransport }),
    }),
    // Below `error`, so a failure to report is never itself reported.
    onFailure: (error) => logger.warn({ err: error }, 'error reporting failed'),
  });
  const logger = createLogger({
    level: config.logLevel,
    format: config.logFormat,
    role: config.role,
    ...(options.logDestination === undefined ? {} : { destination: options.logDestination }),
    onError: reportingLogHook(errorReporter, () => ({
      role: config.role,
      core_url: config.baseUrl,
      version: build.version,
      commit: build.commit,
    })),
  });
  const loggerPort: Logger = asLoggerPort(logger);
  if (config.sentryDsn !== null) {
    await errorReporter.configure(config.sentryDsn);
    logger.info(
      { host: new URL(config.sentryDsn).host },
      'error reporting is on: error and fatal lines are reported, redacted',
    );
  }

  logger.info(
    {
      role: config.role,
      capabilities: { api: capabilities.api, worker: capabilities.worker },
      unimplemented: capabilities.unimplemented,
      port: config.port,
      base_url: config.baseUrl,
    },
    'starting',
  );
  if (capabilities.unimplemented.length > 0) {
    logger.warn(
      { role: config.role, unimplemented: capabilities.unimplemented },
      'this ROLE names workloads no work package has built yet; the process will not run them',
    );
  }
  // WP-123 (PROGRESS backlog 372): a renamed variable an operator still sets is named at every
  // start, with what replaces it, until the old name is dropped.
  for (const deprecated of deprecatedEnvironment(env)) {
    logger.warn(
      {
        variable: deprecated.variable,
        replacement: deprecated.replacement,
        ignored: deprecated.ignored,
      },
      deprecated.ignored
        ? `${deprecated.variable} is deprecated and ignored because ${deprecated.replacement} is also set; remove it`
        : `${deprecated.variable} is deprecated; rename it to ${deprecated.replacement} (the old name is read for one more release)`,
    );
  }
  if (roleIsIdle(config.role)) {
    logger.warn(
      { role: config.role },
      'this ROLE serves only the ops endpoints in this build: no API and no workers',
    );
  }

  const database = dbAdapters.createDatabasePool(config.database, loggerPort);

  let shuttingDown = false;
  const stopCallbacks: { name: string; stop: () => Promise<void> }[] = [];

  try {
    /**
     * TD-019: refuse to start against a database newer than this build (WP-42) — unless every
     * migration it is ahead by is `additive`, which starts with a `schema_ahead_additive` warning
     * (TD-032 decision 2, WP-272).
     *
     * First thing inside the `try`, so the `catch` below closes the pool, and before anything
     * else touches the schema — a query written against a column a later migration changed is
     * exactly what this refusal exists to prevent, and it must not happen once before the refusal
     * is raised. `/readyz`'s `migrations: down` is the *other* half and is not a substitute: it
     * reports after the process is up and serving.
     */
    await dbAdapters.assertSchemaIsKnown(database.pool, dbAdapters.loadMigrations(), loggerPort);

    const eventing = eventingAdapters.createEventing({
      pool: database.pool,
      connectionString: config.database.url,
      config: config.dispatch,
      logger: loggerPort,
    });
    /**
     * The broadcast's listening connection is closed by the **last** stop callback, whatever the
     * role (`close` is idempotent, so the worker's `eventing.stop` and the API's transcript bridge
     * closing it first are both fine). Registered before anything subscribes, so a start that
     * fails after a subscription opened the `LISTEN` connection does not leave it behind.
     */
    stopCallbacks.unshift({ name: 'broadcast', stop: async () => eventing.broadcast.close() });

    /**
     * WP-80 (TD-012's M5 amendment, PROGRESS backlog 259): every run credential any process minted
     * is redacted in **this** one by its recorded shape. Loaded before anything that redacts is
     * composed — a failed first read fails the start rather than serving with fewer rules than the
     * database says are needed — and every `patternRedactor()` this process builds reads the
     * installed rules at call time. Every role, because every role stores text.
     *
     * WP-107 (TD-012's M6 amendment (1), backlog 276): re-read on the commit that records a shape,
     * through this process's own subscription to the broadcast, and on the timer as the guarantee.
     * It is composed here, before any branch on `capabilities`, so no `ROLE` can start without it;
     * `mintedCredentialShapes` on the returned runtime is what the per-`ROLE` census in
     * `test/integration/redaction/shape-refresh-roles.integration.test.ts` reads.
     */
    const shapes = await redactionAdapters.startMintedCredentialShapeRefresh({
      sql: database.pool,
      broadcast: eventing.broadcast,
      logger: loggerPort,
    });
    stopCallbacks.unshift({ name: 'minted-credential-shapes', stop: shapes.stop });

    const metrics = createMetrics({
      ...(capabilities.worker
        ? {
            pendingDispatch: async () => eventing.store.countPendingDispatch(),
            // WP-49: the half of `event_dispatch` the backlog gauge no longer counts. Same
            // condition as the backlog, because they answer one question between them and a
            // process that cannot measure one cannot measure the other.
            deadLettered: async () => eventing.store.countDeadLettered(),
            // WP-65 (backlog 81): the notify band's half of the same question, registered beside
            // the backlog — the notifications the platform decided to send and nobody received,
            // past their plan's own retry window.
            undeliveredNotifications: async () =>
              notifyAdapters.countStaleUndeliveredNotifications(
                database.pool,
                undeliveredNotificationBounds(new Date().toISOString() as IsoDateTime),
              ),
          }
        : {}),
      // WP-73 (backlog 241): the command claims a dead process left behind. Where commands are
      // served; the table is shared, so one API process reads the whole installation.
      ...(capabilities.api
        ? {
            staleCommandClaims: async () =>
              countStaleCommandClaims(database.db, new Date(Date.now() - CLAIM_IN_FLIGHT_MS)),
          }
        : {}),
      // WP-86 (backlog 135): the job queues' backlog — TD-028's *"the queue depth is a metric"*.
      // Instance-wide (pg-boss's tables), sampled wherever a job client is held.
      ...(capabilities.worker || capabilities.api
        ? {
            jobQueues: async () => jobsAdapters.readQueueBacklog(database.pool, config.jobs.schema),
            // WP-277: the agent backlog since WP-276 is the offer pool's, not `stage.execute`'s.
            runOffers: async () => pipelineAdapters.readOfferBacklog(database.pool),
            // WP-281: the remote workers seen in the last 60 s, and the paused among them.
            workers: async () => createPostgresWorkerStore(database.db).countConnected(),
          }
        : {}),
      // WP-65 (Q63): the storage gauge. The database line in every process that has a database;
      // the mirror line and the total only where `APP_KNOWLEDGE_MIRROR_ROOT` is set.
      storage: createStorageSamplers({
        pool: database.pool,
        mirrorRoot: config.knowledgeMirrorRoot,
      }),
      onSamplerError: (sampler, error) =>
        logger.warn(
          { sampler, err: error },
          'metrics: a sampler failed; its series is absent from this scrape',
        ),
    });

    /**
     * One executor, one audit sink, one provider registry — **for the whole process**, because both
     * directions need them (WP-15c).
     *
     * The pipeline builds provider adapters to *call* and the webhook ingress builds them to
     * *read*, and both go through the same registration. Two stacks would mean two idempotency
     * stores and two rate-limit budgets for one account — so it is built once, here, and shared.
     * It is `null` only for a role that serves neither the API nor the workers.
     */
    const stack =
      capabilities.api || capabilities.worker
        ? composeIntegrationStack({
            pool: database.pool,
            eventing,
            // `APP_INTEGRATION_HOSTS` (WP-51). The one executor this process composes is the one
            // that refuses a call to a host nobody declared, so the list arrives here and not at a
            // route: a route can only guard what it is asked to write.
            integrationHosts: config.integrationHosts,
            // S-31.4: the Slack chat accounts' workspaces, asked at every Slack DM send.
            slackAccountWorkspaces: ({ executor, platformRedactor }) =>
              createSlackAccountWorkspaces({
                readers: databaseNotificationChannelReaders(database.db, config.secretKey),
                executor,
                platformRedactor,
              }),
            ...(options.pipeline?.registry === undefined
              ? {}
              : { registry: options.pipeline.registry }),
            logger: loggerPort,
          })
        : null;
    if (stack !== null) runSecretsRedactor = stack.runSecrets.redactor;

    /**
     * The runs this process is executing (WP-27), for the process's own run-command inbox.
     *
     * One per process: `composePipeline` wraps the agent runner with it and — on a process that runs
     * agents — hands the same instance to the inbox that applies steer and take-over commands
     * (WP-85, TD-028 decision 9). It fills only on a process that **runs agents** — on the shipped
     * topology `runner`, never `app` — and nothing that serves the API reads it any more: a command
     * reaches the holder as a `run_commands` row and a `pg_notify`, never through this register,
     * which is what made every steer on the shipped topology `run_not_reachable` before WP-85
     * (PROGRESS backlog 134; the crossing asserted through two processes in
     * `test/e2e/topology/two-processes.e2e.test.ts`).
     */
    const liveRuns = createLiveRuns();

    let jobsStarted = false;
    /** WP-277: whether this process composed the server claimant — `/readyz`'s `claimants: server`. */
    let claimantComposed = false;
    let jobs: Jobs | null = null;
    /**
     * **Every role that serves the API or runs workers holds a job client** (WP-72).
     *
     * A worker's is the whole runtime. An API-only process's (`ROLE=api`) is a **sender**: pg-boss
     * with supervision and cron evaluation off, wrapped by `enqueueOnlyJobs` so that it can hand a
     * worker the effect of a command and can never take a job itself. Until WP-72 that role held
     * none, so a command answered on it was never performed by the worker beside it — a knowledge
     * approval waited for the nightly pass and every command that starts a stage refused by name —
     * and the first two-process tier is what measured it (`test/e2e/topology/`).
     */
    if (capabilities.worker || capabilities.api) {
      const jobsRuntime = jobsAdapters.createPgBossJobs({
        database: jobsAdapters.asJobsDatabase(database.pool),
        schema: config.jobs.schema,
        pollingIntervalSeconds: config.jobs.pollingIntervalSeconds,
        cronMonitorIntervalSeconds: config.jobs.cronMonitorIntervalSeconds,
        // A sender runs neither pg-boss's maintenance nor its cron evaluation: both are the
        // workers', and a second copy of either in every API replica is load with no owner.
        supervise: capabilities.worker,
        schedule: capabilities.worker,
        // pg-boss reports background failures here; the default writes a process warning, which no
        // log aggregator collects.
        onError: (error: unknown) => {
          logger.error({ err: error, component: 'pg-boss' }, 'job runtime error');
        },
      });
      // `boss.start()` needs the `pgboss` schema the migrate service installed: the adapter runs
      // with `migrate: false, createSchema: false` so a runtime can never race the migrator.
      await jobsRuntime.start();
      jobsStarted = true;
      /**
       * The labelled seam of {@link PipelineComposition.jobs}, applied **here** rather than inside
       * `composePipeline`, so that every composition in this process shares the wrapped instance
       * (WP-36).
       *
       * It used to be applied inside `composePipeline`, which made it invisible to everything the
       * pipeline does not enqueue — including `startHistoryBootstrap`, whose lost `collect` wake-up
       * is PROGRESS backlog **101** and the one site of that class an operator cannot work around.
       * A seam that can only reproduce the loss it was first written for is a seam that tests one
       * site and reads as if it tested the class.
       *
       * **Every use below this line is `jobs`, and that is held by a census** rather than by this
       * sentence (`pipeline-census.test.ts`): round 2 of WP-36 found the three *worker* runtimes —
       * knowledge, onboarding and the history bootstrap — still taking `jobsRuntime.jobs` while
       * this docblock claimed they shared the wrapped one (PROGRESS backlog **106**, closed at
       * WP-48), and two of the class's sites are enqueued from exactly those. Since WP-48 the
       * census **enumerates** the call sites off disk instead of counting them, so a fourth runtime
       * composed below this line — or in a file of its own with a queue client of its own — is a
       * decision somebody writes down rather than a line somebody adds. `jobsRuntime` is the
       * lifecycle owner and is used for `start`/`stop` only.
       *
       * Nothing in production passes it: `startRuntime()` with no options composes the real `Jobs`.
       */
      const wrapped =
        options.pipeline?.jobs === undefined
          ? jobsRuntime.jobs
          : options.pipeline.jobs(jobsRuntime.jobs);
      jobs = capabilities.worker ? wrapped : enqueueOnlyJobs(wrapped, config.role);
      stopCallbacks.unshift({
        name: 'jobs',
        stop: async () => {
          jobsStarted = false;
          await jobsRuntime.stop();
        },
      });
    }
    if (capabilities.worker && jobs !== null) {
      // WP-03 built the daily partition cron and WP-05 the registration; this call is what makes
      // it run. Without it a long-lived instance eventually inserts into a month with no partition.
      const maintenance = await jobsAdapters.registerPartitionMaintenance(jobs, {
        db: database.pool,
        partitionMonthsAhead: config.database.partitionMonthsAhead,
        timezone: config.timezone,
        onResult: (result) => {
          logger.info(
            { created: result.created, dropped: result.dropped },
            'partition maintenance ran',
          );
        },
      });
      stopCallbacks.unshift({
        name: 'partition-maintenance',
        stop: async () => maintenance.stop(),
      });

      /**
       * The price table's own maintenance (WP-19, BD-011 "the price table must be maintained").
       *
       * Beside the partition cron rather than inside `composePipeline`, for the same reason: it is
       * a schedule the **process** owns, not a step of a ticket's journey. It fetches nothing —
       * there is no verified price feed in this build — it closes superseded price windows and
       * names the models the ledger ran and could not cost, which is the only place that signal
       * surfaces (`packages/infrastructure/src/cost/price-list-maintenance.ts`).
       */
      const priceMaintenance = await costAdapters.registerPriceListMaintenance(jobs, {
        db: database.pool,
        timezone: config.timezone,
        onResult: (result) => {
          logger.info(
            {
              closed: result.closed,
              unpriced_models: result.unpricedModels,
              unpriced_rows: result.unpricedRows,
            },
            result.unpricedRows > 0
              ? 'price list maintenance ran, and the ledger has runs it cannot cost: add a price_list row for the models named here'
              : 'price list maintenance ran',
          );
        },
      });
      stopCallbacks.unshift({
        name: 'price-list-maintenance',
        stop: async () => priceMaintenance.stop(),
      });

      // Before `worker.start()`, and that ordering is the point: the first sweep dispatches to
      // whatever is registered on the bus, so a pipeline registered afterwards would miss the
      // events the sweep had already marked handled.
      if (options.pipeline === null) {
        // The labelled seam on `StartRuntimeOptions.pipeline`. Nothing in production reaches here.
        logger.warn(
          { seam: 'pipeline: null' },
          'this process was started with the pipeline disabled: no ticket will advance, and the outbox sweep below will refuse to start because the bus is an incomplete consumer',
        );
      } else {
        /**
         * WP-53: the production `RunWorkspaceProvisioner`, or `undefined`.
         *
         * `options.pipeline.workspaces` wins, and that ordering is deliberate: it is the e2e tier's
         * seam (`PipelineComposition.workspaces`), whose whole value is that everything *except* the
         * CLI stays production code. A test that supplied one and then got the launcher client
         * instead would be a test of nothing.
         */
        const mintingWorkspaces = options.pipeline?.mintingWorkspaces;
        const workspaces =
          options.pipeline?.workspaces ??
          // WP-80: the e2e tier's scripted provisioner over this process's production minter — the
          // one `composeRunWorkspaces` would build — so a run's credential is minted here for real.
          (mintingWorkspaces === undefined || stack === null
            ? undefined
            : mintingWorkspaces(
                createRunGitCredentialMinter({
                  pool: database.pool,
                  integrations: createProjectIntegrationsPort({
                    pool: database.pool,
                    secretKey: config.secretKey,
                    stack,
                  }),
                  runSecrets: stack.runSecrets,
                  now: () => new Date().toISOString(),
                }),
              )) ??
          composeRunWorkspaces({
            pool: database.pool,
            launcherUrl: config.launcherUrl,
            launcherToken: config.launcherToken,
            controlRoot: config.workspaceControlRoot,
            modelEgressHosts: config.modelEgressHosts,
            runRegistryHosts: config.runRegistryHosts,
            // WP-76: the run's git credential is minted against the project's git binding, through
            // this process's one executor. `stack` is non-null here for the reason given below.
            // The stack whole: the minter uses its executor, its loader and its own registry —
            // the one its executor, loaders and the artifact write redact with (review round 2).
            stack: stack as NonNullable<typeof stack>,
            secretKey: config.secretKey,
            logger: loggerPort,
          });
        /**
         * WP-103 (TD-028 decision 12, PROGRESS backlog 286): the orphaned-workspace pass, composed
         * exactly where the launcher client above is — never beside an e2e seam, whose workspaces
         * are not the launcher's. `composeRunWorkspaces` has already refused a half configuration.
         */
        if (options.pipeline?.workspaces === undefined && mintingWorkspaces === undefined) {
          const reaper = composeOrphanWorkspaceReaper({
            launcherUrl: config.launcherUrl,
            launcherToken: config.launcherToken,
            unitOfWork: eventing.unitOfWork,
            intervalMs: config.intakeReconcileIntervalMs,
            metrics,
            logger: loggerPort,
          });
          if (reaper !== null) {
            stopCallbacks.unshift({
              name: 'orphan-workspace-reaper',
              stop: async () => reaper.stop(),
            });
          }
        }
        const pipeline = await composePipeline({
          composition: {
            ...(options.pipeline ?? {}),
            ...(workspaces === undefined ? {} : { workspaces }),
          },
          pool: database.pool,
          // WP-138 (f): the CI gate reads the default branch's CI file from this mirror.
          knowledgeMirrorRoot: config.knowledgeMirrorRoot,
          eventing,
          // Already wrapped above, which is why `composePipeline` no longer applies the seam.
          jobs,
          secretKey: config.secretKey,
          liveRuns,
          stageConcurrency: 1,
          runnerConcurrency: config.runnerConcurrency,
          leaseSkewGraceSeconds: config.leaseSkewGraceSeconds,
          usagePauseDefaultSeconds: config.usagePauseDefaultSeconds,
          intakeReconcileIntervalMs: config.intakeReconcileIntervalMs,
          jobsSchema: config.jobs.schema,
          pollSweepIntervalMs: config.pollSweepIntervalMs,
          // Non-null on this branch by construction: `capabilities.worker` is what got us here and
          // it is one of the two conditions the stack is built under.
          stack: stack as NonNullable<typeof stack>,
          agent: {
            providerMode: config.providerMode,
            modelApiKey: config.modelApiKey,
            modelOauthToken: config.modelOauthToken,
            claudeBinary: config.claudeBinary,
          },
          // The organisation's zone (Q38): the digest tick's cron is read in it, and so is every
          // quiet-hours comparison. `config.timezone` is `TZ`, defaulted to UTC and never to the
          // host clock.
          timezone: config.timezone,
          // WP-56: the working calendar every deadline is resolved on — built from the configuration
          // `loadServerConfig` already validated, so this cannot throw here.
          calendar: createWorkingCalendar(config.workingCalendar),
          // `APP_BASE_URL` — the link an ask's mirrored ticket comment points back at (WP-31).
          baseUrl: config.baseUrl,
          // `APP_DEPENDENCY_REGISTRY_HOSTS` (WP-38, Q84): empty by default, and then the dependency
          // gate makes no request at all and the panel says "licence not checked".
          dependencyRegistryHosts: config.dependencyRegistryHosts,
          logger: loggerPort,
        });
        stopCallbacks.unshift({ name: 'pipeline', stop: pipeline.stop });
        /**
         * **Which piece is missing, by name** (WP-15g, Q59(b)).
         *
         * `composePipeline` answers with a list rather than a boolean, so this warning names the
         * thing an operator has to supply instead of restating that something is absent. A process
         * with no launcher configuration is a legitimate deployment — and since WP-277 (TD-031
         * decision 13) it still subscribes `stage.execute` and `task.ask`: it plans, offers and
         * evaluates the platform gates, and its agent runs wait as **offers** for a claimant — the
         * server claimant of another process, or (WP-281) a remote worker. `/readyz`'s `claimants`
         * says who, and is degraded only when an offer has waited five minutes with none.
         */
        claimantComposed = pipeline.runtime.claimant !== null;
        if (pipeline.agentMissing.length > 0) {
          logger.warn(
            { missing: pipeline.agentMissing },
            'the pipeline is composed without an agent runner: this process is not a claimant — it plans and offers agent runs and evaluates the platform gates, and its offers wait for a claimant (TD-031 decision 13; /readyz reports claimants)',
          );
        }

        /**
         * The knowledge indexer's job and its two triggers (WP-18a, TD-026).
         *
         * Beside the pipeline rather than inside it: technical/07's index is a projection of the
         * project's **default branch**, not a step of a ticket's journey, and its queue is the
         * process's like the partition and price-list crons. It is composed **unconditionally** on a
         * worker — a process with no `APP_KNOWLEDGE_MIRROR_ROOT` and a process with no `git` both
         * get a vault source that refuses *by name*, which is what makes the job's report say which
         * piece is missing instead of writing an empty index (TD-026 decision 5).
         *
         * Before `worker.start()` for the same reason the pipeline is: its handlers have to be on
         * the bus before the first sweep dispatches to it.
         */
        const knowledge = await composeKnowledgeIndexing({
          pool: database.pool,
          eventing,
          jobs,
          // The pipeline's own loader and the environment a run is given, so a knowledge commit
          // goes through the one executor this process composed and a proposal repeating the model
          // credential is redacted before it reaches a row or a commit (WP-18b).
          integrations: pipeline.integrations,
          runEnvironment: agentRunEnvironment({
            providerMode: config.providerMode,
            modelApiKey: config.modelApiKey,
            modelOauthToken: config.modelOauthToken,
          }),
          timezone: config.timezone,
          secretKey: config.secretKey,
          registry: (stack as NonNullable<typeof stack>).registry,
          mirrorRoot: config.knowledgeMirrorRoot,
          mirrorMaxBytes: config.knowledgeMirrorMaxBytes,
          logger: loggerPort,
        });
        for (const handler of knowledge.handlers) {
          eventing.bus.register(handler);
        }
        stopCallbacks.unshift({ name: 'knowledge-index', stop: knowledge.stop });

        /**
         * Recording what a discovery run found (WP-21): the readiness evaluation and the drafted
         * pages.
         *
         * Beside the Librarian's curation and for the same reason — an `artifact.created` handler
         * that enqueues, and a job that reads the index and the git provider before it writes. It
         * needs the pipeline's own loader, because R9 is *"is the default branch protected?"* and
         * that is a provider read which has to go through the one `IntegrationActionExecutor` this
         * process composed.
         */
        const onboarding = await composeOnboardingRecording({
          pool: database.pool,
          eventing,
          jobs,
          integrations: pipeline.integrations,
          runEnvironment: agentRunEnvironment({
            providerMode: config.providerMode,
            modelApiKey: config.modelApiKey,
            modelOauthToken: config.modelOauthToken,
          }),
          // WP-64: the re-check reads CLAUDE.md/AGENTS.md through the index's own mirror.
          files: knowledge.files,
          logger: loggerPort,
        });
        for (const handler of onboarding.runtime.handlers) {
          eventing.bus.register(handler);
        }
        await onboarding.runtime.start();
        stopCallbacks.unshift({ name: 'onboarding', stop: onboarding.runtime.stop });

        /**
         * The history bootstrap's workers (WP-35): the collection and the recorder, on one queue.
         *
         * Beside the discovery recorder and for the same reason — an `artifact.created` handler
         * that enqueues, and a job that does the I/O. It needs the pipeline's own loader, because
         * the collection's reads — up to 453 at N = 200 since WP-59 added the diff stats — have to go
         * through the one `IntegrationActionExecutor` this process composed. One more pooled
         * connection: `POOL_RESERVATIONS.bootstrap`.
         */
        const historyBootstrap = composeHistoryBootstrap({
          pool: database.pool,
          eventing,
          jobs,
          integrations: pipeline.integrations,
          runEnvironment: agentRunEnvironment({
            providerMode: config.providerMode,
            modelApiKey: config.modelApiKey,
            modelOauthToken: config.modelOauthToken,
          }),
          baseUrl: config.baseUrl,
          logger: loggerPort,
        });
        for (const handler of historyBootstrap.handlers) {
          eventing.bus.register(handler);
        }
        await historyBootstrap.start();
        stopCallbacks.unshift({ name: 'history-bootstrap', stop: historyBootstrap.stop });

        if (knowledge.missing.length > 0) {
          logger.warn(
            { missing: knowledge.missing },
            'the knowledge index job is registered without a vault source: an index run will report vault_unavailable naming the missing piece, and an existing index is left untouched',
          );
        }
      }

      /**
       * **A process that sweeps must be a complete consumer** (TD-005's WP-15a amendment).
       *
       * `EventBus.dispatch` treats "no handler matched" as a completed dispatch: it calls
       * `dispatchQueue.complete(position)`, which **deletes** the `event_dispatch` row, and writes
       * the `$dispatch` marker that makes a later re-dispatch a deliberate no-op. That is correct at
       * the dispatch site and unchanged — leaving the event queued would make `hasEarlierPending`
       * block every later event of the same stream. What is not correct is this process *sweeping*
       * when it cannot handle what it takes: the queue holds one row per event for the **whole
       * deployment**, so completing a dispatch discharges every handler in it, and a partial
       * consumer destroys another process's work item exactly as an empty one does.
       *
       * Round 2 asked that question with `registry.size === 0`, which is standing rule 56: the false
       * branch of a whole-registry predicate does not enumerate what a per-type question needs. The
       * arbiter is now `sweepReadiness`, over the types `EVENT_CONSUMPTION` declares consumed — and
       * it is the **same** call `/readyz` makes below, because two readings of one condition drift
       * (rule 41).
       *
       * The cost of not sweeping is stated rather than hidden: the queue grows,
       * `event_dispatch_pending` is the gauge that shows it, and `/readyz` is `down`.
       */
      const sweep = sweepReadiness(eventing.bus.registry);
      if (!sweep.ready) {
        logger.warn(
          { missing_handlers: sweep.missing },
          'this process cannot handle every event the platform declares consumed, so the outbox sweep is not started: sweeping would complete those events for the whole deployment',
        );
      } else {
        await eventing.worker.start();
      }
      stopCallbacks.unshift({ name: 'eventing', stop: eventing.stop });
    }

    /**
     * The Librarian's commands for the API half (WP-18b).
     *
     * Composed for every process that serves the API, worker or not: reading the proposal queue and
     * recording a maintainer's decision need the pool and nothing else, and `decide.ts` takes the
     * nullable `Jobs` on purpose — with one, the commit happens now; without one, the decision is
     * recorded and the nightly hygiene pass applies it. Since WP-72 every process that serves the
     * API holds one (`ROLE=api`'s is the enqueue-only sender), so the commit is asked for at once
     * and performed by whichever worker takes `knowledge.apply`; the `null` arm is a composition
     * root with no job client at all.
     */
    /**
     * The onboarding wizard's commands for the API half (WP-21).
     *
     * Composed for every process that serves the API. `jobs` is the one that decides what it can
     * do: a discovery start **needs** a queue (the task would sit at a stage nothing runs), so the
     * command refuses by name on a process with none rather than creating a task that never moves.
     * Since WP-72 no process that serves the API is one: `ROLE=api` enqueues through its sender.
     */
    const onboardingCommands = capabilities.api
      ? createOnboardingCommands({
          pool: database.pool,
          eventing,
          jobs,
          baseUrl: config.baseUrl,
          secretKey: config.secretKey,
          // Non-null on this branch by construction: `composeIntegrationStack` runs whenever the
          // role serves the API, which is the condition of this ternary.
          registry: (stack as NonNullable<typeof stack>).registry,
          // The process's one executor, so the wizard's probe is audited and rate-limited like
          // every other outbound call and shares one budget per account with the pipeline's.
          executor: (stack as NonNullable<typeof stack>).executor,
          // WP-64: the interview's redactor, the pair a maintainer's proposal edit gets.
          runEnvironment: agentRunEnvironment({
            providerMode: config.providerMode,
            modelApiKey: config.modelApiKey,
            modelOauthToken: config.modelOauthToken,
          }),
          logger: loggerPort,
        })
      : null;

    /**
     * The task and run command surface for the API half (WP-15i).
     *
     * Composed for every process that serves the API. `jobs` is what decides how much of it works:
     * without a queue, pausing, cancelling, answering and deciding are all served, and the four
     * commands that start a stage refuse by name rather than moving a task to a stage nothing runs.
     * Since WP-72 every role that serves the API holds a queue client, so that arm is reached only
     * by a composition root that builds none.
     */
    const taskCommands = capabilities.api
      ? createTaskCommands({
          eventing,
          jobs,
          // WP-159: the retry's model check asks the query `GET /api/org/models` publishes.
          models: {
            isListed: async (modelId, at) =>
              (await listedModelIds(database.db, new Date(at), modelId)).length > 0,
          },
          settings: createProjectSettingsPort(database.pool, loggerPort),
          logger: loggerPort,
        })
      : null;

    /**
     * Ask-the-task's API half (WP-31): the command port and the two reads, over one `AskStore`.
     *
     * Composed for every process that serves the API, like `taskCommands`. `jobs` decides how much
     * of it works: without a queue the reads still answer and the write refuses by name, because a
     * recorded question nothing will ever pick up is worse than a refusal (since WP-72, only a
     * composition root with no job client at all is such a process).
     */
    /**
     * The epic split's API half (WP-40): the decision and the queue read, over one pipeline store.
     *
     * Composed unconditionally, unlike `taskCommands`: accepting a breakdown needs no queue, because
     * the event it appends is what a worker turns into `createTicket` calls. See `breakdown.ts`.
     */
    const breakdown = composeBreakdown({
      eventing: {
        unitOfWork: eventing.unitOfWork,
        ids: { next: () => randomUUID() as never },
        clock: { now: () => new Date().toISOString() as never },
      },
      logger: loggerPort,
    });

    const asks = composeAsks({
      eventing: {
        unitOfWork: eventing.unitOfWork,
        // The same two the task commands are given (`commands.ts`): a v4 uuid and the wall clock,
        // applied once at the composition root so the application ring reads neither.
        ids: { next: () => randomUUID() as never },
        clock: { now: () => new Date().toISOString() as never },
      },
      jobs,
      logger: loggerPort,
    });

    /**
     * Shadow mode's API half (WP-34): the batch command and the gate the read endpoint publishes.
     *
     * The **gate** is composed for every API process, including one with no queue: whether a
     * project may start a batch is a question about its settings, and answering it needs no worker.
     * The **command** needs `jobs` for `startDiscovery`'s reason and refuses by name without one.
     */
    const shadowCommands = capabilities.api
      ? createShadowCommands({
          pool: database.pool,
          eventing,
          jobs,
          integrations: createProjectIntegrationsPort({
            pool: database.pool,
            secretKey: config.secretKey,
            stack: stack as NonNullable<typeof stack>,
          }),
          logger: loggerPort,
        })
      : null;
    /**
     * product/04's manual Start (WP-122): the ticket read through the process's one executor and the
     * same binding loader the shadow batch uses. Composed for every process that serves the API —
     * it needs no job client, because the match it records is dispatched like any other event.
     */
    const taskStart =
      capabilities.api && stack !== null
        ? createTaskStartCommands({
            pool: database.pool,
            eventing,
            integrations: createProjectIntegrationsPort({
              pool: database.pool,
              secretKey: config.secretKey,
              stack,
            }),
            logger: loggerPort,
          })
        : null;
    const shadowGate = capabilities.api
      ? async (projectId: string) => {
          const settings = await createProjectSettingsPort(database.pool, loggerPort).forProject(
            projectId as never,
          );
          const blocker = shadowBatchBlocker(settings);
          return {
            canStart: blocker === null,
            blockedReason: blocker === null ? null : SHADOW_BATCH_BLOCKED_DETAIL[blocker],
          };
        }
      : null;

    /**
     * The history bootstrap's API half (WP-35): the start command and the gate the read publishes.
     *
     * The **gate** is composed for every API process, including one with no queue: whether a
     * project may start a bootstrap, and what one would cost, are questions about its settings, its
     * bindings and its rows. The **command** needs `jobs` for `startDiscovery`'s reason and refuses
     * by name without one.
     */
    const bootstrapCommands = capabilities.api
      ? createHistoryBootstrapCommands({
          pool: database.pool,
          database: database.db,
          eventing,
          jobs,
          logger: loggerPort,
        })
      : null;
    const bootstrapGate = capabilities.api
      ? createHistoryBootstrapGate({ pool: database.pool, database: database.db, eventing })
      : null;

    /**
     * The configuration export and the repository re-read (WP-63, Q94).
     *
     * Composed for every process that serves the API, over its own mirror of the repositories (the
     * index's, `composeKnowledgeMirror`) and the process's one executor. A process with no mirror
     * still composes it: the reader refuses by name and the routes answer that sentence.
     */
    const projectConfig =
      capabilities.api && stack !== null
        ? createProjectConfigCommands({
            pool: database.pool,
            integrations: createProjectIntegrationsPort({
              pool: database.pool,
              secretKey: config.secretKey,
              stack,
            }),
            files: (
              await composeKnowledgeMirror({
                pool: database.pool,
                secretKey: config.secretKey,
                registry: stack.registry,
                mirrorRoot: config.knowledgeMirrorRoot,
                logger: loggerPort,
              })
            ).files,
            secretKey: config.secretKey,
            logger: loggerPort,
            jobs,
          })
        : null;

    /**
     * The tracker's statuses (WP-181): the pick-list read and the lifecycle check at the bindings
     * write, through the process's one executor — the project-integrations port the configuration
     * commands use. Composed where they are, for the same reason: an API process with no integration
     * stack answers both by name (`503 lifecycle_statuses_unavailable`).
     */
    const ticketStatuses =
      capabilities.api && stack !== null
        ? createTicketStatusReader({
            integrations: createProjectIntegrationsPort({
              pool: database.pool,
              secretKey: config.secretKey,
              stack,
            }),
            logger: loggerPort,
          })
        : null;

    /**
     * The manual CI jobs seen in a project's recent task pipelines (S-28.7): the same executor and
     * project-integrations port as the statuses read, and the same refusal by name without a stack.
     */
    const manualJobsSeen =
      capabilities.api && stack !== null
        ? createManualJobsSeenReader({
            integrations: createProjectIntegrationsPort({
              pool: database.pool,
              secretKey: config.secretKey,
              stack,
            }),
            recentHeads: async (projectId, limit) =>
              findRecentTaskHeads(database.db, projectId, limit),
            logger: loggerPort,
          })
        : null;

    /**
     * A person's own account link (S-26.6): every process that serves the API composes it; the
     * *I wrote it on …* read goes through the process's one executor, and an API process with no
     * integration stack answers that one route by name.
     */
    const identityLinks = capabilities.api
      ? createIdentityLinkCommands({
          pool: database.pool,
          unitOfWork: eventing.unitOfWork,
          integrations:
            stack === null
              ? null
              : createProjectIntegrationsPort({
                  pool: database.pool,
                  secretKey: config.secretKey,
                  stack,
                }),
          logger: loggerPort,
        })
      : null;

    const knowledgeCommands = capabilities.api
      ? createKnowledgeCommands({
          pool: database.pool,
          eventing,
          jobs,
          runEnvironment: agentRunEnvironment({
            providerMode: config.providerMode,
            modelApiKey: config.modelApiKey,
            modelOauthToken: config.modelOauthToken,
          }),
          logger: loggerPort,
        })
      : null;

    // WP-291: the sign-in page's bootstrap hint, told about every session the served instance
    // creates — and only the served one: `auth/bootstrap.ts` builds its own instance without it.
    const setupState = createSetupState({
      store: {
        anySignInRecorded: async () => anySignInRecorded(database.db),
        recordFirstSignIn: async (userId) => recordFirstSignIn(database.db, userId),
      },
      logger: loggerPort,
    });
    // S-31.2 (TD-039 decisions 4 and 8): the notification registrations this process can build,
    // through its one executor — the administrator's *Send test* and the *Verify your email* link.
    const notificationChannelTesting =
      stack === null
        ? null
        : {
            registrations: stack.registry.list('notification') as never,
            executor: stack.executor,
            platformRedactor: stack.platformRedactor,
          };
    const platformEmail =
      notificationChannelTesting === null
        ? null
        : createPlatformEmail({
            database: database.db,
            secretKey: config.secretKey,
            baseUrl: config.baseUrl,
            testing: notificationChannelTesting,
          });
    const auth = createAuth({
      pool: database.pool,
      config,
      onSessionCreated: setupState.signedIn,
      ...(platformEmail === null
        ? {}
        : { sendVerificationEmail: async (input) => platformEmail.sendVerification(input) }),
      // WP-280, TD-031 §7: a banned or disabled user's workers' live runs lose their lease, so the
      // lease sweep ends them; their credentials already stop authenticating at the next call.
      onUserDeactivated: async (userId) => {
        const expired = await createPostgresWorkerStore(database.db).expireUserWorkerLeases(userId);
        logger.info(
          { user_id: userId, expired_runs: expired },
          'worker leases expired on user deactivation',
        );
      },
    });
    const hub = new SseHub({
      bufferSize: config.sseBufferSize,
      maxQueuedFrames: config.sseMaxQueuedFrames,
      maxTopicsPerConnection: config.sseMaxTopics,
      maxBufferedTopics: config.sseMaxBufferedTopics,
      retryMs: config.sseRetryMs,
      pingIntervalMs: config.ssePingIntervalMs,
      maxConnections: config.sseMaxConnections,
      shutdownDrainMs: config.sseShutdownDrainMs,
      logger: loggerPort,
      onFrameSent: (kind) => {
        metrics.sseFramesSent.inc({ frame: kind });
      },
    });

    if (capabilities.api) {
      await bootstrapAdministrator({
        pool: database.pool,
        database: database.db,
        config,
        logger: loggerPort,
      });

      /**
       * The `run:<id>` topic's producer (WP-15h), started by every process that serves the API.
       *
       * It is on the API side rather than the worker side deliberately: the hub it publishes into
       * is *this* process's, holding *this* process's streams, and the hint that wakes it comes
       * over the broadcast from whichever process appended the row. A `ROLE=api` + `ROLE=worker`
       * deployment therefore works without either half knowing about the other.
       *
       * Its stop callback also closes the broadcast when this process runs no worker: `eventing`
       * is built for every role but only the worker branch registers `eventing.stop`. Since WP-107
       * the last stop callback closes it in every role as well (the shape refresher subscribes it
       * whatever the role); closing it here releases the `LISTEN` connection earlier, beside the
       * bridge that used it.
       */
      const bridge = await startTranscriptBridge({
        hub,
        broadcast: eventing.broadcast,
        read: async (runId, after, limit) => {
          const page = await listRunMessages(database.db, runId, {
            limit,
            ...(after === null ? {} : { after }),
            partials: true,
          });
          return page.items;
        },
        logger: loggerPort,
      });
      stopCallbacks.unshift({
        name: 'transcript-bridge',
        stop: async () => {
          await bridge.stop();
          if (!capabilities.worker) {
            await eventing.broadcast.close();
          }
        },
      });
      /**
       * The `org`, `project:<id>` and `task:<id>` topics' producer (S-23.14), beside the transcript
       * bridge for the same reason: it publishes into this process's hub, woken by the appender's
       * live hint from whichever process committed the events. Started after the transcript
       * bridge's stop is registered, so a start that rejects cannot leak that bridge; and its own
       * stop is unshifted in front of it, so it stops before the broadcast is closed.
       */
      const domainEvents = await startDomainEventBridge({
        hub,
        broadcast: eventing.broadcast,
        read: (request) => readLiveEvents(database.db, request),
        logger: loggerPort,
      });
      stopCallbacks.unshift({
        name: 'domain-event-bridge',
        stop: async () => {
          await domainEvents.stop();
        },
      });
    }

    /**
     * The door production starts a ticket through (WP-15c).
     *
     * Composed whenever this role serves the API — including under the `pipeline: null` seam, which
     * is a statement about the *handlers* this process registers and not about whether it may
     * receive a delivery. A role that serves no API has no ingress and therefore no route, which is
     * what makes "this URL 404s" mean "wrong URL" rather than "right URL, wrong container".
     */
    const webhooks: WebhookIngress | null =
      capabilities.api && stack !== null
        ? composeWebhookIngress({
            pool: database.pool,
            eventing,
            secretKey: config.secretKey,
            stack,
            logger: loggerPort,
            // S-25.9: a refused chat Approve is answered in its thread by a `pipeline.outbound` job.
            jobs,
            // Q60 (WP-87): the HTTP door's per-integration bucket, counted on `/metrics`.
            rateLimit: {
              policy: DEFAULT_WEBHOOK_RATE_LIMIT_POLICY,
              onLimited: ({ provider }) => {
                metrics.webhookDeliveriesRateLimited.inc({ provider });
              },
            },
          })
        : null;
    if (capabilities.api && webhooks === null) {
      logger.warn(
        { missing: 'integration stack' },
        'this process serves the API and composes no webhook ingress: no provider delivery can reach it',
      );
    }

    /**
     * The held inbound connections — Slack's Socket Mode (WP-43, PROGRESS backlog 78).
     *
     * **Held by the process that serves `/webhooks/*`, decided by what it is handed**: `webhooks`
     * is non-null exactly when this `ROLE` serves the API, so `ROLE=api` and `ROLE=all` open one
     * socket per account that selects Socket Mode, and the worker-capable roles without the API
     * (`ROLE=worker`/`runner`/`indexer`) open none and **name every such account** instead — a role
     * with neither capability composes no stack and names nothing (none exists in this build) — the way the pipeline names the runner piece it
     * lacks, because the silent version of this absence is the defect the row closed.
     *
     * Composed after the ingress it delivers into and registered for shutdown at once, so a
     * start-up that fails further down still closes every socket (the `catch` runs
     * `stopCallbacks`); stopping it is first among the callbacks (`unshift`), before the pipeline
     * and the eventing a delivery writes through. Opening a socket is not awaited here — a Slack
     * that is slow or down at boot is retried on a backoff and never delays the API.
     */
    const heldConnections =
      stack === null
        ? null
        : await composeInboundConnections({
            pool: database.pool,
            secretKey: config.secretKey,
            stack,
            ingress: webhooks,
            role: config.role,
            logger: loggerPort,
          });
    if (heldConnections !== null) {
      stopCallbacks.unshift({ name: 'inbound-connections', stop: heldConnections.stop });
    }

    /**
     * *Connect Telegram*'s link loop (S-31.3, TD-039 decision 4): held where the inbound connections
     * are — the process that serves `/webhooks/*` — and polled only while a link token is pending, by
     * whichever such process holds the channel's advisory lock. Stopped first, beside them.
     */
    const telegramLinks =
      stack !== null && webhooks !== null
        ? composeTelegramLinkPolling({
            database: database.db,
            connectionString: config.database.url,
            secretKey: config.secretKey,
            stack,
            logger: loggerPort,
          })
        : null;
    if (telegramLinks !== null) {
      stopCallbacks.unshift({ name: 'telegram-link-polling', stop: telegramLinks.stop });
    }

    /**
     * WP-281: the worker protocol's commands, composed for every process that serves the API — a
     * worker's request reaches any replica (TD-031 §9). It needs the integration stack (the minter,
     * the revoke) and a job client (a settle's retry), both of which an API process holds.
     */
    const workerStore = createPostgresWorkerStore(database.db);
    const workerAgent = {
      providerMode: config.providerMode,
      modelApiKey: config.modelApiKey,
      modelOauthToken: config.modelOauthToken,
    };
    // WP-282: the run-scoped calls besides the claim — transcript, tools, approvals, the session
    // mirror and SSH signing — and the run's redactor rebuilt from stored state, which the settle
    // below redacts with too (backlog 745).
    const runCalls =
      capabilities.api && stack !== null
        ? composeRemoteRunCalls({
            pool: database.pool,
            eventing,
            stack,
            secretKey: config.secretKey,
            agent: workerAgent,
            logger: loggerPort,
          })
        : null;
    const remoteRuns =
      capabilities.api && stack !== null && jobs !== null
        ? composeRemoteRuns({
            pool: database.pool,
            eventing,
            jobs,
            stack,
            secretKey: config.secretKey,
            calendar: createWorkingCalendar(config.workingCalendar),
            agent: {
              providerMode: config.providerMode,
              modelApiKey: config.modelApiKey,
              modelOauthToken: config.modelOauthToken,
            },
            modelEgressHosts: config.modelEgressHosts,
            runRegistryHosts: config.runRegistryHosts,
            ...(runCalls === null ? {} : { runRedactors: runCalls.redactors }),
            logger: loggerPort,
          })
        : null;
    /**
     * WP-284 (TD-032 decision 3): the core's own four digests, resolved once with the anonymous OCI
     * `HEAD` (or pinned by `APP_WORKER_IMAGE_DIGESTS`), and `compose.worker.yml` rendered from the
     * template baked into this image. Resolved in the background from here on; until it answers, the
     * worker protocol answers `503 digests_unresolved` naming the image.
     */
    const composeTemplate = readWorkerComposeTemplate(config.workerComposeTemplate);
    if (composeTemplate === null) {
      logger.warn(
        { template: config.workerComposeTemplate ?? '/opt/platform/compose.worker.yml' },
        'the worker compose template cannot be read; GET /api/worker/v1/compose.yml answers 503 compose_template_unavailable',
      );
    }
    const workerDigests = createCoreDigestSource({
      override: config.workerImageDigests,
      repository: config.imageRepository,
      commit: buildInfo(env).commit,
      onFailure: (error) =>
        logger.warn(
          { image: error.image, reason: error.message },
          'this core cannot name its image digests yet; workers are answered 503 digests_unresolved',
        ),
    });
    const workerRelease = createWorkerReleaseSource(workerDigests, {
      template: composeTemplate?.text ?? null,
      repository: config.imageRepository,
      coreUrl: config.baseUrl,
    });
    if (capabilities.api && config.workerImageDigests === null) {
      void workerDigests.refresh();
    }

    // S-31.4: the notification channels' save checks, over this stack.
    const notificationChecks =
      stack === null
        ? null
        : createNotificationChannelChecks({
            readers: databaseNotificationChannelReaders(database.db, config.secretKey),
            executor: stack.executor,
            platformRedactor: stack.platformRedactor,
          });
    const app = await buildApp({
      config,
      logger,
      metrics,
      database: database.db,
      auth,
      workers: workerStore,
      workerProtocol: {
        remoteRuns,
        runCalls: runCalls?.calls ?? null,
        // WP-293: `GET offers` names each offer as the package's display block does.
        offerDisplays: offerDisplaysOf(database.pool),
        broadcast: eventing.broadcast,
        release: workerRelease.current,
        unresolved: workerRelease.unresolved,
      },
      setupState,
      hub,
      webhooks,
      knowledge: knowledgeCommands,
      onboarding: onboardingCommands,
      // S-31.1: *Send test* through the process's one executor, over the notification
      // registrations its registry holds (`smtp` since S-31.2, `telegram` since S-31.3).
      notificationChannelTesting,
      platformEmail,
      // S-31.5: a person's own *Send test* and channel states, through the same executor.
      personalChannels:
        stack === null
          ? null
          : createPersonalChannels({
              pool: database.pool,
              secretKey: config.secretKey,
              registrations: () =>
                stack.registry.list(
                  'notification',
                ) as readonly ProviderRegistration<'notification'>[],
              executor: stack.executor,
              platformRedactor: stack.platformRedactor,
              logger: loggerPort,
            }),
      // S-31.4: each notification provider's save check (`slack-dm`'s same-workspace rule).
      notificationChannelSaveChecks: notificationChecks?.saveChecks ?? null,
      shadow: shadowCommands,
      taskStart,
      projectConfig,
      ticketStatuses,
      manualJobsSeen,
      identityLinks,
      shadowGate,
      // WP-157 (a): one broken organisation chat account, named once on the integration list.
      organisationCredentials: createOrganisationAccountCredentials(
        database.pool,
        config.secretKey,
      ),
      projectSettings: createProjectSettingsPort(database.pool, loggerPort),
      // S-25.21 (BACKLOG 1369): a raised WIP limit appends `config.changed` on the project's
      // stream, which the scheduler hears wherever events are dispatched — `ROLE=api` appends it
      // and a worker starts the queued task.
      wipRaised: capabilities.api
        ? createWipRaisedRecorder({
            unitOfWork: eventing.unitOfWork,
            ids: { next: () => randomUUID() as never },
            clock: { now: () => new Date().toISOString() },
            logger: loggerPort,
          })
        : null,
      historyBootstrap: bootstrapCommands,
      historyBootstrapGate: bootstrapGate,
      rediscoveryGate: capabilities.api
        ? createRediscoveryGate({ pool: database.pool, eventing })
        : null,
      commands: taskCommands,
      asks,
      breakdown,
      /**
       * WP-95, backlog 126: the dead-letter list and its re-queue. Composed for every process that
       * serves the API — neither needs a worker: the list is a read and the re-queue is one write
       * plus the `events.appended` hint, which wakes whichever process dispatches.
       */
      deadLetters: capabilities.api
        ? createDeadLetterCommands({
            unitOfWork: eventing.unitOfWork,
            store: new eventingAdapters.PostgresDeadLetterStore(database.pool),
          })
        : null,
      /**
       * WP-108, backlog 325: the jobs pg-boss moved to `failed`, read from its own table — the
       * schema `migrate` installed, which every API process can read as the queue gauge does.
       */
      failedJobs: capabilities.api
        ? async (query) => jobsAdapters.readFailedJobs(database.pool, config.jobs.schema, query)
        : null,
      /**
       * The browser application (WP-15j): the operator's directory, or the one the image carries.
       *
       * The default is applied **here** rather than in `config.ts` or `buildApp`, because this is
       * the production composition: a default inside `buildApp` would make every test that builds
       * an app serve whatever `apps/web/dist` happened to hold in that checkout, and a default in
       * the config schema would put a path in `APP_WEB_ROOT`'s slot that no operator typed.
       * `web/bundle.ts` owns the constant; an absent directory is logged by name and nothing else
       * changes.
       */
      webRoot: config.webRoot ?? BUNDLED_WEB_ROOT,
      version: buildInfo(env),
      readiness: createReadinessCheck({
        database: database.db,
        // Every role that holds a job client reports it (WP-72): an API process whose sender did
        // not start refuses every command that hands a worker its effect.
        jobsStarted: capabilities.worker || capabilities.api ? () => jobsStarted : null,
        // The same predicate the sweep gate uses, deliberately (rule 41): a process that refused to
        // start the sweep must not report ready to do the work it refused. `null` for `ROLE=api`,
        // which legitimately runs no dispatcher at all.
        dispatchReady: capabilities.worker
          ? () => sweepReadiness(eventing.bus.registry).ready
          : null,
        // WP-277 (TD-031 decision 13): who claims agent runs — this process's own claimant, the
        // connected workers (WP-281), and the oldest offer waiting past the bound. Every role
        // that holds a job client asks: the pool is in the database, and `app` claims nothing.
        claimants:
          capabilities.worker || capabilities.api
            ? {
                composedHere: claimantComposed ? 'server' : null,
                // WP-281 (backlog 722): another process's server claimant is a claimant of this
                // instance — its `server_claimants` row, on the database's clock.
                serverClaimantRunning: async () => serverClaimantRunning(database.db),
                // WP-281: the remote workers seen in the last 60 s (TD-031 §8's *online*).
                workersConnected: async () => (await workerStore.countConnected()).connected,
                oldestUnclaimedOffer: async () =>
                  pipelineAdapters.readOldestUnclaimedOffer(database.pool),
              }
            : null,
      }),
      isShuttingDown: () => shuttingDown,
    });

    return {
      config,
      app,
      jobs,
      logger,
      metrics,
      hub,
      pool: database.pool,
      heldConnections,
      mintedCredentialShapes: shapes,
      claimantComposed,
      errorReporter,
      listen: async () => app.listen({ port: config.port, host: config.host }),
      stop: async () => {
        if (shuttingDown) {
          return;
        }
        // Set first: `/readyz` answers 503 from here on, so a load balancer stops sending traffic
        // before the first connection is closed.
        shuttingDown = true;
        logger.info({}, 'shutting down');

        // Fastify's `preClose` drains the SSE streams; `close()` then finishes in-flight requests.
        await app.close();
        for (const callback of stopCallbacks) {
          try {
            await callback.stop();
          } catch (error) {
            logger.error({ err: error, component: callback.name }, 'shutdown step failed');
          }
        }
        await database.close();
        logger.info({}, 'stopped');
        // Last: a shutdown step's error line above is still sent.
        await errorReporter.close();
      },
    };
  } catch (error) {
    // A failure part-way through start-up must not leave a pool, a pg-boss or a worker behind:
    // the process is about to exit, but a test harness starting a second runtime is not.
    for (const callback of stopCallbacks) {
      await callback.stop().catch(() => {});
    }
    await database.close().catch(() => {});
    await errorReporter.close();
    throw error;
  }
};
