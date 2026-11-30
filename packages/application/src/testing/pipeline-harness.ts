/**
 * A whole pipeline, in memory, for the tests of this ring.
 *
 * It composes the real `EventBus`, the real saga handlers, the real stage executor and the real
 * interpreter over in-memory doubles, so a test can push a `ticket.matched` event in and watch a
 * task walk the template. What it deliberately does **not** contain is a job queue: `jobs` here
 * records enqueues and nothing else, and {@link PipelineHarness.drain} plays the worker by calling
 * the job handler itself.
 *
 * That is not laziness, it is standing rule 1. `packages/infrastructure` already ships an in-memory
 * `Jobs` that is held to pg-boss by a shared contract suite; a second one here would be a fake with
 * no contract test, and the first thing it would get wrong is the `stately` admission that BD-007's
 * batch window depends on. So the queue's *semantics* are asserted where the contract suite is, and
 * these tests assert what the pipeline **asks** of the queue — the queue name, the singleton key and
 * how far out `startAfter` is — which is the part that is this ring's decision.
 *
 * The clock is a value the test moves. Nothing here reads `Date.now()` (standing rule 2).
 *
 * **A script is held to what production could have produced** (WP-69, PROGRESS backlog 77): a
 * scripted run's structured output is parsed against the stage's declared artifact schema, the
 * way the real runner parses the model's answer, and a script that does not parse fails the test
 * with the zod issue ({@link ScriptedRunRefusedError}) instead of reaching the pipeline as data no
 * model could have produced. A fixture that never has to satisfy the thing under test is a fixture
 * nobody validates — one sat invalid here from WP-15 to WP-28 and was copied twice.
 */
import type {
  AgentRole,
  DomainEvent,
  Id,
  IsoDateTime,
  MaterialisedAutonomy,
  MergeRequestRef,
  OrganisationSettings,
  PipelineTemplate,
  RunSavedWork,
} from '@platform/contracts';
import {
  agentRoleSchema,
  artifactDataSchemas,
  mergeRequestRefSchema,
  refinedSpecDataSchema,
} from '@platform/contracts';
import type { RolePromptDefinition, SkillDefinition } from '@platform/domain';
import { readDataBlocks, SHIPPED_TEMPLATES } from '@platform/domain';
import { onTestFinished, TestRunner } from 'vitest';
import type * as z from 'zod';
import { type AskRunPlanner, createAskRunPlanner } from '../ask/planner.js';
import type { RepositoryFileSource } from '../config/repository-config.js';
import { createBudgetGuard } from '../cost/guard.js';
import { createLateCostRecorder } from '../cost/late.js';
import { holdOf } from '../cost/pending.js';
import { costHandlers } from '../cost/runtime.js';
import { EventBus } from '../events/event-bus.js';
import { createIntegrationActionExecutor } from '../integrations/action-executor.js';
import { allowAnyIntegrationHost } from '../integrations/egress.js';
import { exactSecretRedactor, type InjectedSecret } from '../integrations/redaction.js';
import { createContextPackAssembler } from '../knowledge/context-pack.js';
import type { BindingLifecycle } from '../pipeline/binding-lifecycle.js';
import type { HumanCommandDependencies, TaskCommandDependencies } from '../pipeline/commands.js';
import { createConversationReader } from '../pipeline/conversation-read.js';
import type {
  DeployKeyRunCredential,
  OrganisationIntegrationsPort,
  PipelineIntegrations,
  StaticRunCredential,
} from '../pipeline/integrations.js';
import { staticPipelineIntegrations } from '../pipeline/integrations.js';
import type { StageExecuteData } from '../pipeline/jobs.js';
import { createStageRunPlanner, SKILLS_BY_ROLE } from '../pipeline/planner.js';
import type { RunSecretEnvironment } from '../pipeline/run-redaction.js';
import { createPipelineRuntime, type PipelineRuntime } from '../pipeline/runtime.js';
import type { PipelineSagaOptions } from '../pipeline/saga.js';
import type { ProjectSettings, ProjectSettingsPort } from '../pipeline/settings.js';
import {
  defaultProjectSettings,
  ProjectSettingsInvalidError,
  projectSettingsLayerFrom,
  REFUSED_CONFIGURATION_WIP_LIMITS,
  staticProjectSettings,
} from '../pipeline/settings.js';
import type { StageRunPlanner } from '../pipeline/stage-executor.js';
import { createRunStopReasons } from '../pipeline/stop-reasons.js';
import { unfinishedWorkExportFor } from '../pipeline/unfinished-work.js';
import type { DependencyMetadataPort } from '../ports/dependency-metadata.js';
import type { StoredEvent } from '../ports/event-store.js';
import type { SecretRedactor } from '../ports/integrations/audit.js';
import { IntegrationError } from '../ports/integrations/common.js';
import type { CommunicationPort } from '../ports/integrations/communication.js';
import type { GitProviderPort } from '../ports/integrations/git-provider.js';
import type { HeldConnectionLiveness } from '../ports/integrations/inbound-connection.js';
import type { TaskManagementPort, TicketRefInput } from '../ports/integrations/task-management.js';
import type {
  CronScheduleDefinition,
  EnqueueRequest,
  JobHandler,
  Jobs,
  WorkRequest,
} from '../ports/jobs.js';
import { JOB_QUEUES } from '../ports/jobs.js';
import type { Logger } from '../ports/logger.js';
import { silentLogger } from '../ports/logger.js';
import {
  type OrganisationSettingsPort,
  staticOrganisationSettings,
} from '../ports/organisation-settings.js';
import type { RunPlanSealer } from '../ports/run-plan-sealer.js';
import {
  type ClaudeRunner,
  type RunOutcome,
  type RunSpec,
  RunStartError,
  type RunStartHooks,
  type RunTranscriptSink,
} from '../ports/runner.js';
import { createWorkingCalendar, type WorkingCalendar } from '../scheduling/working-calendar.js';
import { createMemoryAskStore, type MemoryAskStore } from './memory-ask.js';
import {
  createMemoryHistoryBootstrapStore,
  type MemoryHistoryBootstrapStore,
} from './memory-bootstrap.js';
import { createMemoryCostStore, type MemoryCostStore } from './memory-cost.js';
import { MemoryEventing } from './memory-eventing.js';
import {
  createMemoryAuditLog,
  createMemoryIdempotencyStore,
  createVirtualTimer,
} from './memory-integrations.js';
import type { MemoryKnowledgeStore } from './memory-knowledge.js';
import { memoryKnowledgeStore } from './memory-knowledge.js';
import {
  createMemoryNotificationStore,
  type MemoryNotificationStore,
} from './memory-notifications.js';
import {
  createMemoryPersonalChannels,
  createMemoryPersonalNotificationStore,
  type MemoryPersonalChannels,
  type MemoryPersonalNotificationStore,
} from './memory-personal-notifications.js';
import {
  createMemoryPipelineStore,
  type MemoryPipelineStore,
  type MemoryPipelineStoreOptions,
} from './memory-pipeline.js';
import { createMemoryShadowStore, type MemoryShadowStore } from './memory-shadow.js';
import { createTestRunPlanSealer } from './run-plans.js';

/** Enough for the longest template plus every bounded loop; a runaway pipeline passes it. */
const MAX_DISPATCHES = 500;

/** The one organisation the harness has; `cost_rollup_daily` is keyed by one (technical/03). */
/**
 * The model ids migration 0009 seeds into `price_list` — the harness's default model list (WP-159).
 * `test/integration/server/model-list.integration.test.ts` holds the seed to the shipped defaults.
 */
export const SEEDED_MODEL_IDS: readonly string[] = [
  'claude-fable-5-1',
  'claude-haiku-4-5',
  'claude-opus-5',
  'claude-sonnet-5',
];

export const HARNESS_ORG_ID = '00000000-0000-4000-8000-00000000e001' as Id;

/** A clock a test moves by hand; ISO-8601 because that is what the domain speaks. */
export interface TestClock {
  now(): IsoDateTime;
  advance(ms: number): void;
  get epochMs(): number;
}

export const testClock = (start = '2026-06-01T09:00:00.000Z'): TestClock => {
  let at = Date.parse(start);
  return {
    now: () => new Date(at).toISOString() as IsoDateTime,
    advance: (ms) => {
      at += ms;
    },
    get epochMs() {
      return at;
    },
  };
};

/** Sequential uuids, so a failure names a stable id. */
export const testIds = (prefix = 'aaaaaaaa'): { next(): Id } => {
  let counter = 0;
  return {
    next: () => {
      counter += 1;
      return `${prefix}-0000-4000-8000-${counter.toString(16).padStart(12, '0')}` as Id;
    },
  };
};

/** The `Jobs` port as a recorder: it accepts, it remembers, it never runs anything. */
export interface RecordingJobs extends Jobs {
  /**
   * The jobs that are **pending**: enqueued and not yet taken. {@link take}, {@link takeDue} and
   * therefore {@link PipelineHarness.drain} remove what they run, so after a `drain` this holds
   * only the jobs that are not due yet or sit on a queue `drain` does not play.
   *
   * Read it for a statement about the queue's *state* ("one window is still armed", "nothing is
   * due any more"). **Never read it for "X was not enqueued" after a `drain` or a `take`**: a job
   * that was enqueued and run is gone from it, so such an absence passes whether or not the job
   * was enqueued (PROGRESS backlog 352) — read {@link history} instead, or the effect.
   */
  readonly enqueued: readonly EnqueueRequest[];
  /**
   * **Every** enqueue this instance accepted, in order, append-only — nothing takes from it
   * (WP-128, PROGRESS backlog 352). What an absence ("no stage job", "no outbound duty") is
   * asserted on; slice it at a recorded length to ask about one step.
   */
  readonly history: readonly EnqueueRequest[];
  readonly handlers: ReadonlyMap<string, JobHandler>;
  /**
   * Every worker registration as it was asked for, per queue (WP-124): the polling interval and
   * the concurrency a composition chose are part of what it composed, and a recorder that kept
   * only the handler could not hold a queue to its cadence.
   */
  readonly registrations: ReadonlyMap<string, Omit<WorkRequest, 'handler'>>;
  /**
   * Every cron schedule declared on this instance (WP-32).
   *
   * It used to be a no-op, which made "the digest tick is scheduled, in the organisation's zone"
   * an unassertable claim in this tier — a schedule nobody records is a schedule a test cannot tell
   * from an absent one (standing rule 4: ask whether the harness can even reach the state).
   */
  readonly crons: readonly CronScheduleDefinition[];
  take(queue: string): readonly EnqueueRequest[];
  /**
   * Only the jobs whose `startAfter` has passed on the test's clock — and, with `held`, not the
   * ones it answers `true` for, which stay pending (WP-184: a case that holds an outbound duty).
   */
  takeDue(
    queue: string,
    nowMs: number,
    held?: (request: EnqueueRequest) => boolean,
  ): readonly EnqueueRequest[];
}

export const recordingJobs = (): RecordingJobs => {
  const enqueued: EnqueueRequest[] = [];
  const history: EnqueueRequest[] = [];
  const handlers = new Map<string, JobHandler>();
  const registrations = new Map<string, Omit<WorkRequest, 'handler'>>();
  const crons: CronScheduleDefinition[] = [];
  return {
    defineQueue: async () => {},
    enqueue: async (request) => {
      enqueued.push(request as EnqueueRequest);
      history.push(request as EnqueueRequest);
      return { status: 'enqueued', jobId: `job-${history.length}` };
    },
    scheduleCron: async (definition) => {
      crons.push(definition);
    },
    unscheduleCron: async () => {},
    listCronSchedules: async () => crons.map((cron) => ({ ...cron, key: cron.key ?? '' })),
    work: async (request) => {
      handlers.set(request.queue, request.handler as JobHandler);
      const { handler: _handler, ...registration } = request;
      registrations.set(request.queue, registration);
      return { queue: request.queue, stop: async () => {} };
    },
    registrations,
    get enqueued() {
      return [...enqueued];
    },
    get history() {
      return [...history];
    },
    get crons() {
      return [...crons];
    },
    handlers,
    take: (queue) => {
      const taken = enqueued.filter((request) => request.queue === queue);
      for (const request of taken) {
        enqueued.splice(enqueued.indexOf(request), 1);
      }
      return taken;
    },
    takeDue: (queue, nowMs, held) => {
      const taken = enqueued.filter(
        (request) =>
          request.queue === queue &&
          (request.startAfter === undefined || request.startAfter.getTime() <= nowMs) &&
          held?.(request) !== true,
      );
      for (const request of taken) {
        enqueued.splice(enqueued.indexOf(request), 1);
      }
      return taken;
    },
  };
};

/** What the fake runner answers for one stage. */
export interface ScriptedRun {
  readonly status: RunOutcome['status'];
  readonly terminalReason: RunOutcome['terminalReason'];
  /**
   * The artifact's `data`, **parsed** against the stage's declared schema when the run completes
   * (see `checkScripted`); `unknown` here only because a test may deliberately script a bad one.
   */
  readonly structuredOutput?: unknown;
  /**
   * Why this script **deliberately** describes a run the real runner would have refused (WP-69).
   *
   * For a test of a check that sits *behind* the runner — the ask executor re-validating an
   * `AskAnswer`, say — which production reaches only if the runner's check and that one ever
   * disagree. Set, the detector skips the parse **and** insists the output really does not parse,
   * so the reason cannot outlive a fixture that has since become valid. Unset is the default for
   * every other script.
   */
  readonly deliberatelyInvalid?: string;
  readonly costUsd?: number;
  /**
   * The outcome says nothing measured its spend (WP-101 review round 1): a stop whose interrupted
   * turn sent no result — a human's, and since WP-119 a stall or a wall-clock stop. `costUsd` is then
   * ignored and the outcome carries the floor.
   */
  readonly costUnmeasured?: boolean;
  readonly error?: string | null;
  /** Written to the transcript as the `run_stopped` row's reason (WP-12). */
  readonly stopReason?: string;
  /**
   * What the workspace did with this run's unfinished work (backlog 467) — the workspace runner's
   * `RunOutcome.savedWork`. Refused for a run whose spec and ending would not have asked for the
   * export (`unfinishedWorkExportFor`), because the real runner never attaches one then.
   */
  readonly savedWork?: RunSavedWork;
  /** `RunOutcome.usageLimit` (WP-285): the session reported a usage limit. */
  readonly usageLimit?: RunOutcome['usageLimit'];
  /** `RunOutcome.numTurns`; @default 1. */
  readonly numTurns?: number;
  /**
   * The runner **throws** instead of returning a handle (WP-15c).
   *
   * A configured instance's runner does exactly this when the start fails — the launcher
   * unreachable, a spec it refuses, or a run image with no CLI at the path the platform named.
   * (Since WP-53 the refusing `unavailableClaudeRunner` is composed only by a process with no
   * launcher configuration, which does not subscribe `stage.execute`.) Before this seam existed
   * nothing in any tier could drive the branch, and the branch did not exist: a start that threw
   * escaped both of the executor's endings and left a run `running` for ever.
   */
  readonly throwsOnStart?: Error;
  /**
   * `false` scripts a run that ended **before its CLI was asked for** (WP-150): the runner never
   * calls `RunStartHooks.beforeCliSpawn` and still answers the scripted outcome — what WP-127's
   * runner answered for a shim that refused the handshake (a `crash` with nothing measured). The
   * executor's rule for a missing marker is what the case then asserts. @default true, which asks
   * for the marker before the outcome, as every shipped runner does, and refuses the run as a start
   * failure when the marker is refused.
   */
  readonly reachesCli?: boolean;
  /**
   * The runner asks for the marker, it is written, and then the run shim's adapter **withholds**
   * the `spawn` frame (WP-163, backlog 501): a stop, a kill or a lost connection landed while the
   * marker committed. The runner tells the record through `RunStartHooks.cliSpawnWithheld` and
   * answers the scripted outcome, which is what the executor's ending then reads.
   */
  readonly withholdsSpawn?: boolean;
  /**
   * The runner asks for the marker, it is written, and then the outcome **rejects** with this error
   * (WP-150 round 1): a runner that failed after the CLI may have started. The executor records it
   * through the start-failure path with **no** figure, so every cap holds it (WP-131).
   */
  readonly rejectsAfterCli?: Error;
  /**
   * The outcome **rejects** with this error and the marker is never asked for (WP-151): what
   * `claude-runner.ts` answers for a run whose transport ended before its `spawn` frame — a
   * `RunStartError` whose diagnosis names the step, here a shim protocol mismatch with both numbers.
   */
  readonly rejectsBeforeCli?: Error;
  /**
   * Whether the run **called `open_mr`** (WP-138). A completed run whose spec carries the tool and
   * whose artifact reports `mr` is taken to have opened that merge request, and the harness records
   * it the way the tool does (`tasks.recordMergeRequest`, compare-and-set) before the outcome
   * settles — because since WP-138 the platform's record, not the artifact, is what the saga reads.
   * `false` scripts a run that reported a merge request it never opened through the tool, and a
   * reference scripts one that opened **that** merge request and reported another (the WP-138
   * canary: the record wins). A shadow run records nothing, as the tool does not. @default true
   */
  readonly opensMergeRequest?: boolean | MergeRequestRef;
  /**
   * **Kinder than production, and why the case needs it.** A shadow run's `open_mr` records
   * `would_have` and no merge request (WP-138 ruling (a)), so a shadow task never has `mr_ref`. A
   * case about what follows a shadow task's merge request — the shadow report's comparison of the
   * agent's diff (WP-34) — states here why it records the reported one anyway; unset, a shadow run
   * records nothing, as production does. What production then does is PROGRESS's WP-138 notes.
   */
  readonly shadowMergeRequest?: string;
}

/**
 * A script this harness refuses because production could not have produced the run it describes
 * (WP-69, PROGRESS backlog 77).
 *
 * The runner's `start` is the wrong place to *report* one: the stage executor catches whatever
 * `start` throws and records a run that could not start (WP-15c), so a throw there alone would
 * surface as a task escalated to `needs_human` — a failure that blames the pipeline for the
 * fixture. The harness therefore records the refusal and {@link PipelineHarness.drain} throws it,
 * so the test fails with this message and the zod issue in it.
 */
export class ScriptedRunRefusedError extends Error {
  readonly key: string;
  constructor(key: string, reason: string) {
    super(`the script for "${key}" describes a run production would refuse: ${reason}`);
    this.name = 'ScriptedRunRefusedError';
    this.key = key;
  }
}

/**
 * A run the walk reached and the test scripted nothing for (PROGRESS backlog 249).
 *
 * Until WP-96 the runner's `start` threw a plain `Error` here, which the stage executor records as
 * a run that could not start — so the task escalated to `needs_human` and the case passed unless it
 * asserted the task's ending. Measured when the refusal was routed through `drain`: **71** cases in
 * **7** files had been passing over a walk that stopped at a stage they never scripted. It is now a
 * `drain` refusal like {@link ScriptedRunRefusedError}; a case that *means* the run not to start
 * says so with {@link cannotStart}.
 */
export class UnscriptedRunError extends Error {
  readonly key: string;
  constructor(key: string) {
    super(
      `the test scripted no run for "${key}": script one, or declare cannotStart(reason) on the ` +
        'script map if the case means this run not to start',
    );
    this.name = 'UnscriptedRunError';
    this.key = key;
  }
}

/**
 * A script-map entry that says the runner **cannot start** this run, and why the case wants that
 * (backlog 249) — the declared form of what an unscripted key used to do by accident.
 *
 * The runner's `start` throws {@link DeclaredCannotStartError}, which the stage executor records
 * as production records a runner that could not start: the run failed, the task escalated. Unlike
 * `ScriptedRun.throwsOnStart` (a test of that branch, with the error it wants), this is for a case
 * whose subject lies elsewhere and that needs the walk to stop at this key. A declaration no run
 * reaches is refused when the test finishes, so it cannot go stale.
 */
export interface DeclaredCannotStart {
  readonly cannotStart: string;
}

/** What one key of {@link HarnessOptions.runs} may hold. */
export type HarnessScript = ScriptedRun | DeclaredCannotStart;

/** Declares that the run under this key does not start, and why (backlog 249). */
export const cannotStart = (reason: string): DeclaredCannotStart => {
  if (reason.trim() === '') {
    throw new Error('cannotStart needs the reason the case wants this run not to start');
  }
  return { cannotStart: reason };
};

const isDeclaredCannotStart = (script: HarnessScript): script is DeclaredCannotStart =>
  'cannotStart' in script;

/** What the harness runner throws for a {@link cannotStart} key. */
export class DeclaredCannotStartError extends Error {
  readonly key: string;
  constructor(key: string, reason: string) {
    super(`the test declared that the run for "${key}" cannot start: ${reason}`);
    this.name = 'DeclaredCannotStartError';
    this.key = key;
  }
}

const hasDeclaration = (scripts: ReadonlyMap<string, HarnessScript>): boolean =>
  [...scripts.values()].some(isDeclaredCannotStart);

const staleDeclarations = (
  scripts: ReadonlyMap<string, HarnessScript>,
  started: ReadonlySet<string>,
): readonly string[] =>
  [...scripts.entries()]
    .filter(([key, script]) => isDeclaredCannotStart(script) && !started.has(key))
    .map(([key]) => key);

/**
 * Registers the end-of-test refusal of stale declarations with the running test. A harness built
 * outside a test (a `describe` body, a `beforeAll`) has no test to fail, so a declaration there is
 * refused at once rather than left unchecked.
 */
const refuseStaleDeclarationsWhenTheTestFinishes = (
  stale: () => readonly string[],
  register: ((check: () => void) => void) | undefined,
): void => {
  const check = (): void => {
    const keys = stale();
    if (keys.length > 0) {
      throw new StaleCannotStartError(keys);
    }
  };
  if (register !== undefined) {
    register(check);
    return;
  }
  if (TestRunner.getCurrentTest() === undefined) {
    throw new Error(
      'a cannotStart declaration needs a harness built inside a test, which is where its ' +
        'staleness is checked (backlog 249)',
    );
  }
  onTestFinished(check);
};

/** A {@link cannotStart} declaration no run reached, refused when the test finishes (backlog 249). */
export class StaleCannotStartError extends Error {
  readonly keys: readonly string[];
  constructor(keys: readonly string[]) {
    super(
      `the test declared cannotStart for ${keys.map((key) => `"${key}"`).join(', ')} and no ` +
        'run reached it; drop the declaration (backlog 249)',
    );
    this.name = 'StaleCannotStartError';
    this.keys = keys;
  }
}

/** `path.to.field: message`, the shape `validateStructuredOutput` reports in production. */
const describeIssues = (issues: readonly z.core.$ZodIssue[]): string =>
  issues
    .map(
      (issue) => `${issue.path.length === 0 ? '(root)' : issue.path.join('.')}: ${issue.message}`,
    )
    .join('; ');

/**
 * The detector (WP-69, backlog 77): what a script claims a run produced, parsed the way production
 * parses it.
 *
 * `ScriptedRun.structuredOutput` is `unknown`, and until WP-69 it was **cast** into the outcome —
 * so the harness was kinder than the real runner (standing rule 1) about the one thing a stage
 * exists to produce, and a fixture could claim to be a `RefinedSpec` without being one. It did,
 * for the whole of the pipeline's history: `drift: { flag: 'none' }` was written at WP-15 and
 * copied into two more files before WP-28 tripped over it. The real runner validates the answer
 * against `artifactDataSchemas[spec.artifactType]` (`packages/infrastructure/src/runner/
 * structured-output.ts`) and fails the run when it does not parse; this parses against the same
 * entry of the same table, chosen by the same field of the same spec, so every test that scripts a
 * run is checked the moment it exists and no list of fixtures has to be kept.
 *
 * Two refusals, both production's own shape:
 *  - a **completed** run of a stage that produces an artifact must carry structured output that
 *    parses (the real runner fails it with `error_max_structured_output_retries` otherwise);
 *  - a run that did **not** complete carries none (the real runner reports `null` for every
 *    ending but `success`, so a failed run's scripted artifact is data no reader could ever see).
 *
 * What it answers with is the **parsed** value, as production does, so a schema default or
 * transform is applied here too rather than being a second difference.
 */
const checkScripted = (
  spec: RunSpec,
  scripted: ScriptedRun,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string } => {
  const value = scripted.structuredOutput ?? null;
  if (scripted.savedWork !== undefined && unfinishedWorkExportFor(spec, scripted) === null) {
    return {
      ok: false,
      reason:
        `it carries saved work, and a ${spec.role} run at "${spec.stage ?? 'no stage'}" ending ` +
        `"${scripted.status}" (${scripted.terminalReason}) is one the workspace runner asks no export of`,
    };
  }
  if (scripted.status !== 'completed') {
    return value === null
      ? { ok: true, value: null }
      : {
          ok: false,
          reason:
            `it ends "${scripted.status}" and still carries structured output, which the real ` +
            'runner reports as null for every ending but success',
        };
  }
  if (spec.artifactType === null) {
    return { ok: true, value };
  }
  if (scripted.deliberatelyInvalid !== undefined) {
    return artifactDataSchemas[spec.artifactType].safeParse(value).success
      ? {
          ok: false,
          reason:
            `it is declared deliberately invalid ("${scripted.deliberatelyInvalid}") and its ` +
            `structured output parses as a ${spec.artifactType}, so the declaration is stale`,
        }
      : { ok: true, value };
  }
  if (value === null) {
    return {
      ok: false,
      reason: `it completes a ${spec.artifactType} run with no structured output, which that artifact requires`,
    };
  }
  const parsed = artifactDataSchemas[spec.artifactType].safeParse(value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : {
        ok: false,
        reason:
          `it completes a ${spec.artifactType} run with structured output the schema refuses ` +
          `(${describeIssues(parsed.error.issues)})`,
      };
};

/** The merge request a scripted `ImplementationNotes` reports, as the tool would record it. */
const reportedMergeRequestOf = (output: unknown): MergeRequestRef | null => {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) {
    return null;
  }
  const parsed = mergeRequestRefSchema.safeParse((output as { mr?: unknown }).mr);
  return parsed.success ? parsed.data : null;
};

/**
 * The CLI spawn marker, asked the way the shipped runners ask it (WP-150): once, before anything
 * the run does, and a refusal is a start failure that starts nothing. A script with
 * `reachesCli: false` skips it.
 */
const askForCli = async (scripted: ScriptedRun, hooks: RunStartHooks): Promise<void> => {
  if (scripted.reachesCli === false) {
    return;
  }
  if (!(await hooks.beforeCliSpawn())) {
    throw new RunStartError('the platform refused to record the CLI spawn; no CLI was started', {
      retryable: false,
      diagnosis: { kind: 'workspace_failed', reason: 'cli_spawn_record_refused', commit: null },
    });
  }
  if (scripted.withholdsSpawn === true) {
    hooks.cliSpawnWithheld();
  }
};

const outcomeFor = (runId: Id, scripted: ScriptedRun, structuredOutput: unknown): RunOutcome => ({
  runId,
  status: scripted.status,
  terminalReason: scripted.terminalReason,
  sessionId: `session-${runId}`,
  numTurns: scripted.numTurns ?? 1,
  // An unmeasured stop read no `result`, so it has no usage either — what the real runner reports.
  usage: {
    input_tokens: scripted.costUnmeasured === true ? 0 : 100,
    output_tokens: scripted.costUnmeasured === true ? 0 : 50,
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: 0,
    cache_read_tokens: 0,
  },
  modelUsage: [],
  cost: {
    usd: scripted.costUnmeasured === true ? 0 : (scripted.costUsd ?? 0.25),
    is_estimate: false,
    price_list_id: null,
  },
  ...(scripted.costUnmeasured === true ? { costUnmeasured: true } : {}),
  wallMs: 1000,
  // Parsed by `checkScripted` before it gets here; the cast is from `unknown` to the JSON shape
  // the parse already established, not a statement nobody checked.
  structuredOutput: structuredOutput as RunOutcome['structuredOutput'],
  error: scripted.error ?? null,
  redactionCount: 0,
  ...(scripted.savedWork === undefined ? {} : { savedWork: scripted.savedWork }),
  ...(scripted.usageLimit === undefined ? {} : { usageLimit: scripted.usageLimit }),
});

export interface HarnessOptions {
  readonly projectId?: Id;
  /**
   * The remote workers and the run credential source the store's worker claim reads (WP-281,
   * {@link MemoryPipelineStoreOptions}' divergence 13). Absent: no worker is eligible.
   */
  readonly remoteWorkers?: Pick<
    MemoryPipelineStoreOptions,
    'remoteWorkers' | 'runCredentialSource' | 'remoteRunCredential'
  >;
  /** Platform users by id → display name, for `NotificationStore.userName` (WP-73, backlog 234). */
  readonly users?: Readonly<Record<string, string>>;
  /**
   * Whether this composition subscribes `stage.execute` (TD-028 decision 5, WP-53).
   *
   * Defaults to `true`, which is what every case in this tier needs and what a process that
   * composes a runner does. `false` is the shipped `app` service: no launcher configuration, so it
   * takes no agent job it could not perform — and, as the decision's own consequence section
   * states, leaves them queued.
   */
  readonly runsAgents?: boolean;
  /**
   * The model ids the human commands' catalogue lists (WP-159). Absent is {@link SEEDED_MODEL_IDS},
   * what migration 0009 seeds.
   */
  readonly listedModels?: readonly string[];
  readonly settings?: Partial<Omit<ProjectSettings, 'projectId'>>;
  /**
   * The project's **stored** settings layer (`projects.config`), parsed at every read the way the
   * production port parses it (`projectSettingsLayerFrom`, WP-106): a document this release refuses
   * gives `config: {}` and `configRefusal` carrying the refusal's message, exactly as
   * `createProjectSettingsPort` answers (backlog 354), so every reader meets what it meets in
   * production. Its `values` replace {@link HarnessOptions.settings}' `config`. Absent, the
   * settings are the static ones.
   *
   * A function of the read, so a case can change the stored document between two reads, and may
   * answer one reader differently from another: `job` is the queue of the job doing the reading
   * (`stage.execute`, `task.ask`, …) or `null` for an event handler. A case that does so says why.
   */
  readonly storedSettings?: (read: { readonly job: string | null }) => unknown;
  /**
   * The dial the settings port answers at each read, when a case needs it to move (WP-106): the
   * production port answers the project's dial **capped by the organisation's maximum**, and drops
   * the cap while the organisation document cannot be read — which this models without modelling
   * the organisation document. Absent, the dial is {@link HarnessOptions.settings}' `autonomy`.
   */
  readonly storedAutonomy?: () => MaterialisedAutonomy | null;
  /**
   * `projects.default_branch` at each read, when a case needs it to move (WP-149): the settings
   * port answers it as `defaultBranch`, and the store's guarded insert re-reads it as the SQL insert
   * does under the project lock. Absent, both answer {@link HarnessOptions.settings}' branch.
   */
  readonly storedDefaultBranch?: () => string;
  /**
   * The binding's lifecycle at each read, when a case needs it to change under a live task
   * (S-28.24): production reads the block off the binding per firing (`settings.ticketLifecycle`),
   * so a key saved after a task entered a stage reaches it at the next read. Absent, the lifecycle is
   * {@link HarnessOptions.settings}' `ticketLifecycle`.
   */
  readonly storedTicketLifecycle?: () => BindingLifecycle | null;
  /**
   * One scripted run per key. A run the walk reaches with no script fails the test through
   * `drain` ({@link UnscriptedRunError}, PROGRESS backlog 249), and so does a script production
   * could not have produced ({@link ScriptedRunRefusedError}). A case that means a run not to start
   * declares it with {@link cannotStart}.
   *
   * The key is the **stage id** for a pipeline stage and `ask:<question>` for an ask-the-task run,
   * which has no stage — see {@link harnessScriptKey}, which reads the question out of the prompt
   * the planner actually produced (standing rule 82).
   */
  readonly runs?: Readonly<Record<string, HarnessScript>>;
  /**
   * Where the end-of-test refusal of a stale {@link cannotStart} declaration is registered —
   * vitest's `onTestFinished` when absent, which is every case but one. The seam exists so this
   * harness's own test can run the check and assert its error by type and message (WP-96 review
   * round 1), rather than an `it.fails` case that passed on any failure at all.
   */
  readonly declarationCheck?: (check: () => void) => void;
  /** The ask-the-task thread, when a test wants to read it back or seed it (WP-31). */
  readonly asks?: MemoryAskStore;
  /**
   * `user_identities`, as `{provider: {external_id: user_id}}` (WP-31, PROGRESS backlog 79).
   *
   * Empty by default, which is what a real instance has until an operator maps an account through
   * `POST /api/org/identities`: a ticket-side ask is then refused `unverified_identity`.
   */
  readonly askIdentities?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The redactor the ask's question and answer go through (TD-012). */
  readonly askRedactor?: SecretRedactor;
  /**
   * Something that commits **while an ask's prompt is being assembled** (WP-31 round 2).
   *
   * The ask executor's shape is transaction / plan / transaction and the plan phase deliberately
   * holds no transaction, which is the window TD-004's re-validate-on-fire exists for: a stage
   * running beside the ask can finish and charge `tasks.cost_actual` in it. A test has no other
   * handle inside that window — the planner is composed here, not passed in — so the harness offers
   * one. It runs immediately before **every** `AskRunPlanner.plan` call (`askPlannerWith` wraps the
   * planner, not the harness), and absent it changes nothing.
   */
  readonly whileAskPlans?: () => Promise<void>;
  /**
   * Something that commits **while a stage's run is in flight** (PROGRESS backlog 494).
   *
   * The stage executor's shape is transaction / run / transaction, and a human command answered in
   * the middle — a retry, a return, a pause — is exactly the window this harness otherwise cannot
   * reach: a scripted run settles in the same tick it starts. Awaited inside the run's `outcome`,
   * after the run row and its lease were committed and before the executor's recording
   * transaction; it is handed the run's spec. Absent, it changes nothing.
   */
  readonly whileRunning?: (spec: RunSpec) => Promise<void>;
  /**
   * What this project's maintenance chores have already spent this month (WP-36).
   *
   * The stage executor asks it at the admission of a chore **the scheduler created** and of nothing
   * else, so it changes nothing for any other task in this harness.
   */
  readonly maintenanceSpentUsd?: number;
  /**
   * How many chore runs of this project the **ledger has not recorded yet** (`../cost/pending.ts`).
   *
   * The executor's maintenance cap counts each of them at what a run of the admitting stage may
   * spend, because the ledger writes from a handler that commits after the run's own transaction —
   * so a cap that read only {@link HarnessOptions.maintenanceSpentUsd} would admit one run per
   * dispatcher lag. Defaults to **0**: nothing is in flight in a fresh harness.
   */
  readonly maintenancePendingRuns?: number;
  /**
   * The reservations of this project's chore runs that ended with **nobody measuring them**
   * (WP-131), `null` for one written before migration 0072 — held by the maintenance cap through
   * `holdOf`, the adapter's valuation. Defaults to none.
   */
  readonly maintenanceHeldRuns?: readonly (number | null)[];
  readonly git?: Partial<GitProviderPort> | null;
  /** The task duty lease's test seams (WP-184, `duty-lease.ts`); absent, production's defaults. */
  readonly dutyLease?: PipelineSagaOptions['dutyLease'];
  /**
   * The default branch's files as the platform's mirror reads them (WP-138 ruling (f)). @default a
   * repository with **no** CI file — every path absent — so a head with no pipeline still reads as
   * "no CI" in a case about anything else; a case about the gate's wait passes one that has it.
   */
  readonly repositoryFiles?: RepositoryFileSource;
  /**
   * The package-registry client the dependency gate asks for a licence (WP-38, Q84).
   *
   * Absent is **production's default** rather than a harness shortcut: `APP_DEPENDENCY_REGISTRY_HOSTS`
   * ships empty, so every package is reported `not_checked` and no request is made. A test that
   * wants the `checked` branch supplies a double.
   */
  readonly dependencyMetadata?: DependencyMetadataPort;
  readonly taskManagement?: Partial<TaskManagementPort> | null;
  /** The chat binding. **Absent by default** — see {@link HarnessCommunication} (WP-32). */
  readonly communication?: Partial<CommunicationPort> | null;
  /**
   * The **organisation's own** chat account (WP-65, backlog 80) — a second, separate stub with its
   * own integration id, so a case can tell the organisation's message from a project's. Absent by
   * default, which is an organisation with no communication account.
   */
  readonly organisationCommunication?: Partial<CommunicationPort> | null;
  /**
   * Whether a process holds the chat account's inbound connection (WP-72, PROGRESS backlog 200) —
   * the liveness row the notify duty asks before it posts buttons over a held transport. **Held by
   * default**, which is a single-process instance whose socket is open; `false` is a deployment
   * with no process serving `/webhooks/*`.
   */
  readonly chatConnectionHeld?: boolean;
  /**
   * The organisation settings document (WP-93) the notify band reads its quiet hours from. `{}` by
   * default — an organisation that states nothing, as every instance was before WP-93.
   */
  readonly organisationSettings?: OrganisationSettings;
  /** The organisation's zone, which the digest and quiet hours are read in (Q38). */
  readonly timezone?: string;
  /**
   * The organisation's working calendar (WP-56) — every question, approval and take-over deadline
   * is resolved on it. Defaults to `createWorkingCalendar()`: Monday–Friday, 09:00–17:00, UTC, no
   * holidays, which is what an instance with none of `APP_WORKING_*` set gets.
   */
  readonly calendar?: WorkingCalendar;
  /** The binding's redactor, for a test that plants a secret in a ticket (WP-15f). */
  readonly ticketRedactor?: SecretRedactor;
  /**
   * The pipeline runtime's logger (WP-178), for a case whose countable effect is a named log line —
   * a status signal at an agent stage, which TD-029 decision 7 says is logged and nothing else.
   * Absent is silent, as before.
   */
  readonly logger?: Logger;
  /**
   * Whether the planner reads the conversation through the harness's own integrations (WP-180):
   * `createConversationReader`, the production reader, over the stub ports and the executor. Off by
   * default, so every other case keeps the prompt and the `integration_actions` rows it had; a case
   * that scripts `listDiscussions`/`listComments` turns it on.
   */
  readonly readsConversation?: boolean;
  /**
   * The task-management binding's `assignPermission` (WP-177) — the provider's name for the
   * permission a ticket claim's assign needs. Absent, as for a provider that declares none.
   */
  readonly ticketAssignPermission?: string;
  /** The **chat** binding's redactor, for a test that plants a secret in a notification (WP-32). */
  readonly chatRedactor?: SecretRedactor;
  /**
   * The **git** binding's redactor, for a test that plants a secret in a merge request or in a
   * review finding (WP-24). Same default and same reasoning as {@link ticketRedactor}.
   */
  readonly gitRedactor?: SecretRedactor;
  /** The git binding's static run credential (WP-137), as the binding loader reads it. */
  readonly gitStaticRunCredential?: StaticRunCredential;
  /** WP-146: the git binding's deploy key, as the loader reads it. */
  readonly gitDeployKeyRunCredential?: DeployKeyRunCredential;
  readonly reviewCommentWindowMs?: number;
  /**
   * The knowledge index the planner's context pack is built from.
   *
   * Absent means an **unindexed** project, which is what a harness without a vault honestly is:
   * `ContextPackResult` answers `not_indexed` and the prompt says so, rather than claiming the
   * project has no knowledge (WP-16's three-outcome rule). A test that wants a real pack seeds
   * `harness.knowledge` through the indexer before it publishes.
   */
  readonly knowledge?: MemoryKnowledgeStore;
  /**
   * Compose the cost ledger too (WP-19): register `costHandlers` on the bus and give the stage
   * executor a real {@link createBudgetGuard} over this store.
   *
   * Off by default, so every pipeline test written before the ledger existed keeps the handler set
   * it was written against. When it is on, the store answers `runContext` out of **this harness's
   * own** `runs` and `tasks` rows, so a ledger test charges the runs the pipeline really made.
   */
  readonly cost?: boolean;
  /**
   * Secrets the **command** surface's redactor knows (WP-15i) — `InjectedSecret`s, as
   * `exactSecretRedactor` takes them.
   *
   * A test that plants one in an answer, an approval reason, a return reason or a piece of feedback
   * proves the redaction really happens at the command rather than being asserted about a redactor
   * nobody wired in.
   */
  readonly commandSecrets?: readonly InjectedSecret[];
  /**
   * The seal over the run plans (WP-275a). Absent is {@link createTestRunPlanSealer}'s double; a
   * test that wants a seal that will not open (a rotated key) passes one.
   */
  readonly runPlanSealer?: RunPlanSealer;
  /**
   * This process's `agentRunEnvironment` (WP-275a): the secret values the read-back spec is given
   * and settle redacts. The planners are composed with it too — production's one function — unless
   * {@link plannerEnvironment} says otherwise. Absent is none.
   */
  readonly runEnvironment?: RunSecretEnvironment;
  /** The planners' environment when it must differ from {@link runEnvironment} (a rotated secret). */
  readonly plannerEnvironment?: RunSecretEnvironment;
  /**
   * The provider mode both planners are composed with (BD-004) — production's
   * `APP_PROVIDER_MODE`. Absent is the planners' own default, `api`. A test of a `local` instance
   * sets it, which is how backlog 454's "the row says `local`" is asserted end to end.
   */
  readonly providerMode?: 'api' | 'local';
}

export interface PipelineHarness {
  readonly memory: MemoryEventing;
  readonly bus: EventBus;
  readonly store: MemoryPipelineStore;
  readonly jobs: RecordingJobs;
  readonly runtime: PipelineRuntime;
  readonly clock: TestClock;
  /** The working calendar the pipeline was composed with (WP-56). */
  readonly calendar: WorkingCalendar;
  readonly ids: { next(): Id };
  readonly projectId: Id;
  readonly settings: ProjectSettings;
  readonly integrations: PipelineIntegrations;
  /** The notification outbox the band writes to, and the chat double, when one was asked for. */
  readonly notifications: MemoryNotificationStore;
  /**
   * Personal notifications (S-31.5): the store the decision writes (seed its channels, users and
   * preferences) and the channels the `notify_personal` duty delivers through.
   */
  readonly personal: {
    readonly store: MemoryPersonalNotificationStore;
    readonly channels: MemoryPersonalChannels;
    readonly readEvent: (position: number) => Promise<StoredEvent | null>;
  };
  readonly communication: HarnessCommunication | null;
  /** The organisation's own chat account, when one was asked for (WP-65). */
  readonly organisationCommunication: HarnessCommunication | null;
  /** The port the runtime's notify band resolves it through. */
  readonly organisation: OrganisationIntegrationsPort;
  /** The liveness the notify band asks, answering {@link HarnessOptions.chatConnectionHeld}. */
  readonly heldConnections: Pick<HeldConnectionLiveness, 'isHeld'>;
  /** The organisation settings the band reads, answering {@link HarnessOptions.organisationSettings}. */
  readonly organisationSettings: OrganisationSettingsPort;
  /** The store the planner's context-pack assembler reads; seed it to get a non-empty pack. */
  readonly knowledge: MemoryKnowledgeStore;
  /** The ledger's store when `cost: true` was asked for, and `null` otherwise. */
  readonly cost: MemoryCostStore | null;
  /** Shadow mode's batches, tickets and reports (WP-34) — always composed. */
  readonly shadow: MemoryShadowStore;
  /** The history bootstrap's batches and chunks (WP-35) — always composed, for `shadow`'s reason. */
  readonly bootstrap: MemoryHistoryBootstrapStore;
  readonly audit: ReturnType<typeof createMemoryAuditLog>;
  readonly idempotency: ReturnType<typeof createMemoryIdempotencyStore>;
  /** The ask-the-task thread (WP-31) — read back to assert what an ask produced. */
  readonly asks: MemoryAskStore;
  /**
   * How many run heartbeats the compositions started and stopped (WP-47, WP-48).
   *
   * The counters the harness's `schedule` keeps, so a case can assert that a composition which
   * claims a lease also **renews** it and stops when the run ends — which is the half a lease
   * column alone cannot show. Shared by the stage executor and the ask executor, so a case reads
   * the delta across the call it is about.
   */
  readonly heartbeats: { readonly started: number; readonly stopped: number };
  /** Every spec the runner was started with, in order. */
  readonly specs: readonly RunSpec[];
  /**
   * Every spec a planner **returned** — the stage and the ask planner alike, in order (WP-275a). The
   * runner is handed the spec read back from the stored plan (`specs`); a test compares the two.
   */
  readonly plannedSpecs: readonly RunSpec[];
  /**
   * Records a `human_actions` row the store's take-over activity rule reads (WP-44, PROGRESS
   * backlog 167). The harness has no HTTP surface, so the row a command route would write is
   * written here by the case that is about it.
   */
  recordHumanAction(input: {
    readonly taskId: Id;
    readonly userId: Id;
    readonly at: IsoDateTime;
  }): void;
  /**
   * What `answerTaskQuestion` and friends need (`../pipeline/commands.js`), redactor included.
   *
   * The redactor is `exactSecretRedactor` over {@link HarnessOptions.commandSecrets} rather than a
   * do-nothing double, so a test that plants a credential in an answer, an approval reason, a
   * return reason or a piece of feedback measures the real path (standing rule 31: an optional
   * security dependency is an absent one).
   */
  readonly commands: TaskCommandDependencies;
  /** The same, plus what the HTTP command surface needs (WP-15i): the queue and the event store. */
  readonly humanCommands: HumanCommandDependencies;
  script(stage: string, run: HarnessScript): void;
  /**
   * The {@link cannotStart} declarations no run has reached yet (backlog 249). When the harness
   * was built inside a test, a non-empty answer at the test's end fails it; this is the same list,
   * for a test of the check itself.
   */
  staleDeclarations(): readonly string[];
  /** Appends the events and dispatches everything, running stage jobs until the loop is quiet. */
  publish(events: readonly DomainEvent[]): Promise<void>;
  /**
   * Runs the loop until it is quiet; rejects with the first {@link ScriptedRunRefusedError} or
   * {@link UnscriptedRunError}.
   */
  drain(): Promise<void>;
  /**
   * Holds back every `pipeline.outbound` job whose payload `predicate` answers `true` for — they
   * stay pending, and `drain` runs everything else — until it is called again with `null` (WP-184:
   * the stage job runs before the duty it races in production).
   */
  holdOutbound(predicate: ((data: Record<string, unknown>) => boolean) | null): void;
  /** Every event in the log, in position order. */
  events(): readonly DomainEvent[];
  types(): readonly string[];
}

/**
 * The ask planner, with `whileAskPlans` run once in front of it.
 *
 * Wrapped rather than branched at the call site so the unhooked composition is the real planner
 * itself and not a delegate: a harness whose default path went through an extra object would be a
 * harness whose default path is not the one production uses.
 */
const askPlannerWith = (
  planner: AskRunPlanner,
  hook: (() => Promise<void>) | undefined,
  planned: RunSpec[],
): AskRunPlanner => ({
  plan: async (input) => {
    if (hook !== undefined) {
      await hook();
    }
    const plan = await planner.plan(input);
    planned.push(structuredClone(plan.spec));
    return plan;
  },
});

/** A default branch with no file at all — the harness's "this project has no CI" (WP-138). */
const noCiRepository: RepositoryFileSource = {
  read: async (request) => ({
    status: 'ok',
    commitSha: 'c'.repeat(40),
    files: Object.fromEntries(request.paths.map((path) => [path, { kind: 'absent' }])),
  }),
};

let harnessDiscussionCounter = 0;
/** {@link stubGit}'s echo of a note the platform posted (WP-179): its own discussion, its own id. */
const harnessDiscussion = (markdown: string, path: string | null, line: number | null) => {
  harnessDiscussionCounter += 1;
  return {
    id: `harness-discussion-${String(harnessDiscussionCounter)}`,
    resolvable: true,
    resolved: false,
    notes: [
      {
        id: `harness-note-${String(harnessDiscussionCounter)}`,
        author: {
          provider: 'fake-git',
          external_id: 'agentic-bot',
          email: null,
          display_name: 'agentic-bot',
          verified: true,
        },
        body: markdown,
        created_at: '2026-01-01T00:00:00.000Z',
        path,
        line,
        system: false,
      },
    ],
  };
};

/**
 * **A provider remembers what it was told** (S-28.10): since `mr_ready` reads the merge request back
 * after marking it ready (TD-029's amendment C (3)), a scripted `getMergeRequest` that answers a
 * fixed draft flag would read as a provider that ignored the write. This overlay answers the draft
 * flag the platform last wrote for a merge request (by iid) on every later read, and the script's
 * own flag until then — what a real provider does. A case that wants AUT-6655's provider (one that
 * keeps the draft) scripts `updateMergeRequest` and `getMergeRequest` itself in a unit test.
 */
const rememberingDraft = (port: GitProviderPort | null): GitProviderPort | null => {
  if (port === null) return null;
  const written = new Map<number, boolean>();
  return {
    ...port,
    updateMergeRequest: async (ref, update) => {
      const answer = await port.updateMergeRequest(ref, update);
      if (typeof update.draft === 'boolean') written.set(ref.iid, update.draft);
      return answer;
    },
    getMergeRequest: async (ref) => {
      const answer = await port.getMergeRequest(ref);
      const draft = written.get(ref.iid);
      return draft === undefined ? answer : { ...answer, draft };
    },
  };
};

const stubGit = (overrides: Partial<GitProviderPort> | null | undefined): GitProviderPort | null =>
  overrides === null
    ? null
    : ({
        ref: {
          integrationId: '00000000-0000-4000-8000-00000000a001',
          provider: 'fake-git',
          type: 'git',
        },
        capabilities: () => ({}),
        getBranchHead: async (_project: string, branch: string) => ({
          branch,
          sha: 'a'.repeat(40),
        }),
        // WP-139: the provider's CI location — GitLab's default file, read from the mirror.
        repositorySettings: async () => ({
          defaultBranch: 'main',
          ciConfig: { kind: 'repository', path: '.gitlab-ci.yml' },
        }),
        isBranchProtected: async () => true,
        getPipelineStatus: async () => null,
        // WP-136: no poll plan, so the CI gate keeps the five-check bound a webhook binding has.
        pollPlan: () => null,
        getMergeRequest: async () => {
          throw new Error('the test did not script getMergeRequest');
        },
        listDiscussions: async () => [],
        /**
         * WP-179's writes, defaulted for WP-138's reason: the review conversation posts the code
         * review's summary note on every `code_review` completion of a task with a merge request,
         * so every walk past the review makes the call whether the case cares or not. The answer
         * is the honest echo — the note as written, by the binding's own account, in a discussion
         * of its own — and it is **not stored**: `listDiscussions` still answers what the case
         * scripted, so a case about the window is not handed the platform's own notes. A case about
         * the conversation scripts all four.
         */
        createDiscussion: async (
          _ref: unknown,
          note: {
            readonly path?: string | null;
            readonly line?: number | null;
            readonly markdown: string;
          },
        ) => harnessDiscussion(note.markdown, note.path ?? null, note.line ?? null),
        // S-28.13: the review summary is a general note — not resolvable, and not stored either.
        createMergeRequestNote: async (_ref: unknown, markdown: string) => ({
          ...harnessDiscussion(markdown, null, null),
          resolvable: false,
        }),
        replyToDiscussion: async (_ref: unknown, discussionId: string, markdown: string) => ({
          ...harnessDiscussion(markdown, null, null),
          id: discussionId,
        }),
        resolveDiscussion: async (_ref: unknown, discussionId: string) => ({
          id: discussionId,
          resolvable: true,
          resolved: true,
          notes: [],
        }),
        /**
         * WP-37's three reads, defaulted rather than left missing.
         *
         * The rebase gate now enqueues a `risk_route` duty on every entry, so every test that
         * reaches the gate makes these calls whether it cares about them or not. The defaults are
         * the honest empty answers — a repository with no `CODEOWNERS` and a handle that names
         * nobody — and, for the diff, the one ordinary file below (WP-81), so the duty classifies
         * nothing and assigns nobody unless a test scripts otherwise. A test that wants the feature exercised for real drives the e2e tier
         * against the real fake (standing rule 82).
         */
        /**
         * **One ordinary file per merge request, not an empty list** (WP-81). The CI gate's tamper
         * check reads the diff whenever the pipeline is terminal, and an empty list is *not yet
         * computed* there — it keeps the gate pending and then escalates it, which is the honest
         * answer and not what a test about anything else wants. The path is per iid so two tasks'
         * merge requests never overlap (the conflict warning compares them), and it matches no
         * default protected path, no manifest and no risk class — so the other duties still
         * classify, detect and warn about nothing unless a test scripts otherwise.
         */
        getMergeRequestDiff: async (ref: { readonly iid: number }) => [
          {
            new_path: `src/change-${ref.iid}.ts`,
            old_path: `src/change-${ref.iid}.ts`,
            diff: '@@ -1 +1 @@\n-a\n+b',
            new_file: false,
            renamed_file: false,
            deleted_file: false,
            omitted: false,
          },
        ],
        /**
         * WP-59's diff-stats read, defaulted to *"not computed"* — the honest empty answer, which
         * leaves a mined merge request sizeless rather than inventing one.
         */
        getMergeRequestDiffStats: async () => null,
        /**
         * No job log (WP-81): `not_found`, the answer a provider gives for a job whose trace it does
         * not keep — never an empty string. A failed CI gate then says in its reason that no log is
         * included; a test that wants the excerpt scripts one.
         */
        getJobLog: async () => {
          throw new IntegrationError('not_found', 'fake-git', 'this double holds no job log', {
            action: 'get_job_log',
          });
        },
        readCodeowners: async () => null,
        resolveUserId: async () => null,
        /**
         * WP-35's two reads, defaulted to *"this project has none"* for the reason above.
         *
         * `listCommits` is the port method WP-35 added; an empty list is the honest answer for a
         * repository this double holds no history for, and it is **stricter** than throwing would
         * be — a test that wants commit messages has to script them, so a collection that silently
         * produced none cannot look like one that read them.
         */
        listMergedMergeRequests: async () => [],
        listCommits: async () => [],
        /**
         * WP-138's writes and reads, defaulted: the `mr_ready` duty marks every developer merge
         * request ready at `ready_for_merge` (backlog 486), so every walk to Ready makes the
         * update, and `mr_draft` puts it back when an agent stage follows. The answer is the
         * merge request the reference names, now not a draft, at the reference's own head — the
         * honest echo, never a provider's invention of a title or a head.
         */
        updateMergeRequest: async (
          ref: {
            readonly iid: number;
            readonly url: string;
            readonly branch?: string | null;
            readonly head_sha?: string | null;
          },
          update: { readonly draft?: boolean | null },
        ) => ({
          ref,
          state: 'opened',
          draft: update.draft ?? false,
          title: '',
          description: '',
          source_branch: ref.branch ?? 'agentic/unknown',
          target_branch: 'main',
          head_sha: ref.head_sha ?? 'b'.repeat(40),
          labels: [],
          reviewers: [],
          web_url: ref.url,
        }),
        createMergeRequestPipeline: async (ref: { readonly head_sha?: string | null }) => ({
          id: 'harness-pipeline',
          head_sha: ref.head_sha ?? 'b'.repeat(40),
          status: 'pending',
          url: null,
        }),
        findOpenMergeRequest: async () => null,
        authenticatedUser: async () => ({
          provider: 'fake-git',
          external_id: 'agentic-bot',
          email: null,
          display_name: 'agentic-bot',
          verified: true,
        }),
        ...overrides,
      } as unknown as GitProviderPort);

/**
 * The chat double, and it records rather than pretends (WP-32).
 *
 * `null` by default — a harness project has **no** chat binding unless a test asks for one, which
 * is a divergence from production stated here rather than discovered later (standing rule 1, and
 * it is the *kinder* direction): every saga test would otherwise run the notify duty on every
 * `task.created`, so an assertion counting `integration_actions` rows would silently be counting
 * this file's messages too.
 *
 * It is a stub rather than `FakeCommunication` because that fake lives in `@platform/integrations`
 * and this ring may not import it (the dependency rule). The tier that drives the **real** fake
 * through the **real** registration and the **real** loader is the e2e one, which is where the
 * acceptance criterion puts it.
 */
export interface HarnessCommunication {
  readonly messages: {
    channel: string;
    thread: string | null;
    markdown: string;
    /** Set for an approval posted with its buttons (`postApproval`, WP-43). */
    approval?: string;
    /**
     * An approval only (S-25.9): the plan its Approve echoes — `null` when the duty told the port
     * the message shows none — and the task page it links.
     */
    subjectArtifactId?: string | null;
    reviewUrl?: string | null;
    /** Set for a question posted through `postQuestion` (WP-88), with the options it offered. */
    question?: string;
    options?: readonly string[];
  }[];
  /** Every `updateMessage` the port received, in order (WP-65, backlog 202). */
  readonly updates: { message_id: string; markdown: string }[];
  readonly port: CommunicationPort;
}

const stubCommunication = (
  overrides: Partial<CommunicationPort> | null | undefined,
  integrationId = '00000000-0000-4000-8000-00000000a003',
): HarnessCommunication | null => {
  if (overrides === null || overrides === undefined) {
    return null;
  }
  const messages: HarnessCommunication['messages'] = [];
  const updates: HarnessCommunication['updates'] = [];
  let counter = 0;
  const next = (): string => {
    counter += 1;
    return `m-${counter}`;
  };
  const port = {
    ref: {
      integrationId,
      provider: 'fake-chat',
      type: 'communication',
    },
    capabilities: () => ({
      threads: true,
      buttons: true,
      messageUpdate: true,
      socketMode: true,
      digest: true,
    }),
    postTaskThread: async (request: {
      channel: string;
      taskId: Id;
      body: { markdown: string };
    }) => {
      const id = next();
      messages.push({ channel: request.channel, thread: null, markdown: request.body.markdown });
      return { provider: 'fake-chat', channel: request.channel, thread_id: id, url: null };
    },
    postMessage: async (
      thread: { channel: string; thread_id: string },
      body: { markdown: string },
    ) => {
      const id = next();
      messages.push({
        channel: thread.channel,
        thread: thread.thread_id,
        markdown: body.markdown,
      });
      return {
        provider: 'fake-chat',
        channel: thread.channel,
        message_id: id,
        thread_id: thread.thread_id,
        url: null,
      };
    },
    postApproval: async (
      thread: { channel: string; thread_id: string },
      approval: { id: string; subject_artifact_id?: string | null; review_url?: string | null },
      body: { markdown: string },
    ) => {
      const id = next();
      messages.push({
        channel: thread.channel,
        thread: thread.thread_id,
        markdown: body.markdown,
        approval: approval.id,
        subjectArtifactId: approval.subject_artifact_id ?? null,
        reviewUrl: approval.review_url ?? null,
      });
      return {
        provider: 'fake-chat',
        channel: thread.channel,
        message_id: id,
        thread_id: thread.thread_id,
        url: null,
      };
    },
    postQuestion: async (
      thread: { channel: string; thread_id: string },
      question: { id: string; options?: readonly string[] | null },
      body: { markdown: string },
    ) => {
      const id = next();
      messages.push({
        channel: thread.channel,
        thread: thread.thread_id,
        markdown: body.markdown,
        question: question.id,
        options: [...(question.options ?? [])],
      });
      return {
        provider: 'fake-chat',
        channel: thread.channel,
        message_id: id,
        thread_id: thread.thread_id,
        url: null,
      };
    },
    postChannelMessage: async (channel: string, body: { markdown: string }) => {
      const id = next();
      messages.push({ channel, thread: null, markdown: body.markdown });
      return { provider: 'fake-chat', channel, message_id: id, thread_id: null, url: null };
    },
    postDigest: async (channel: string, items: readonly { title: string }[]) => {
      const id = next();
      messages.push({
        channel,
        thread: null,
        markdown: items.map((item) => item.title).join('\n'),
      });
      return { provider: 'fake-chat', channel, message_id: id, thread_id: null, url: null };
    },
    updateMessage: async (
      message: { provider: string; channel: string; message_id: string },
      body: { markdown: string },
    ) => {
      updates.push({ message_id: message.message_id, markdown: body.markdown });
      return { ...message };
    },
    ...overrides,
  } as unknown as CommunicationPort;
  return { messages, updates, port };
};

const stubTaskManagement = (
  overrides: Partial<TaskManagementPort> | null | undefined,
): TaskManagementPort | null =>
  overrides === null
    ? null
    : ({
        ref: {
          integrationId: '00000000-0000-4000-8000-00000000a002',
          provider: 'fake-jira',
          type: 'task_management',
        },
        // A case that scripts `listComments` declares the flag the readers ask (BD-017), as a real
        // adapter does; one that scripts nothing keeps the empty set it always had.
        capabilities: () => ({ commentsRead: overrides?.listComments !== undefined }),
        /**
         * A ticket with words in it, so the harness exercises the WP-15f path by default.
         *
         * **Divergence, stated (standing rule 1):** every key answers the same ticket, where the
         * real adapter answers `not_found` for one nobody created — stricter is the safe direction
         * and this is the kind one, deliberately: the harness's tests are about the pipeline's
         * transitions, and a `readTicket` that threw would make every one of them exercise the
         * fetch's *failure* path instead. A test that wants the failure overrides `readTicket`, and
         * the real refusal is asserted against `FakeTaskManagement` (which does answer
         * `not_found`) in `ticket-snapshot.test.ts`.
         */
        readTicket: async (ref: TicketRefInput) => ({
          ref,
          issue_type: 'Story',
          title: 'Show the totals in the invoice footer',
          description: 'The footer sums the visible rows rather than all of them.',
          status: 'To Do',
          priority: null,
          labels: [],
          comments: [],
          links: [],
          epic: null,
          siblings: [],
          attachments_text: [],
          assignee: null,
          reporter: null,
          updated_at: '2026-06-01T09:00:00.000Z',
        }),
        // No declared scope, as a binding with no `project_keys` (WP-122): a test that wants one
        // overrides it.
        ticketScope: () => ({ kind: 'unscoped' }),
        // BACKLOG 1611: no claim label, every provider's default; a case about it overrides both.
        claimLabel: () => null,
        // TD-031's 2026-11-26 amendment item 3: no pick-up label, so a manual start makes no label
        // call; a case about it overrides it with `setLabels`.
        pickupLabel: () => null,
        upsertWorkpad: async () => ({
          provider: 'fake-jira',
          ticket_key: 'ACME-1',
          comment_id: 'comment-1',
          url: null,
        }),
        /** WP-25's linter comment. A test that wants to read the body overrides it and records. */
        addComment: async (
          _ref: TicketRefInput,
          _markdown: string,
          commentOptions?: { readonly markerId?: string | null },
        ) => ({
          provider: 'fake-jira',
          ticket_key: 'ACME-1',
          comment_id: 'comment-2',
          url: null,
          marker_id: commentOptions?.markerId ?? null,
        }),
        transition: async (_ref: unknown, to: string) => ({ changed: true, from: 'To Do', to }),
        /**
         * WP-35's closed-ticket read, defaulted to *"this rule matches nothing"*.
         *
         * Empty rather than an answer, for `listCommits`' reason: a collection that produced
         * tickets nobody scripted would make a test about the ticket half green without one.
         */
        matchTickets: async () => [],
        /**
         * The human-return window's comment read (WP-178), defaulted to *"no comment since the
         * horizon"* for `matchTickets`' reason: a test about a ticket comment scripts it.
         */
        listComments: async () => ({ comments: [], total: 0 }),
        ...overrides,
      } as unknown as TaskManagementPort);

/**
 * A role prompt per role, for the harness.
 *
 * A **double**, and the divergence is stated (standing rule 1): it is one sentence where the
 * shipped prompt in `@platform/prompts` is a page, because the application ring may not import that
 * package. The direction is harmless for what these tests assert — the pipeline's transitions do
 * not read the prompt — and `test/contract/prompts/role-prompts.contract.test.ts` is what drives
 * the **real** prompts through the real assembler.
 */
const harnessRolePrompts = (): Readonly<Record<AgentRole, RolePromptDefinition>> =>
  Object.fromEntries(
    agentRoleSchema.options.map((role) => [
      role,
      { role, version: 'harness', text: `You are the ${role}. This is the harness's prompt.` },
    ]),
  ) as Readonly<Record<AgentRole, RolePromptDefinition>>;

/**
 * A skill catalogue for the harness — the names {@link SKILLS_BY_ROLE} uses, with stub bodies.
 *
 * Stubs rather than the shipped files because this ring may not import `@platform/prompts`
 * (`biome.json`), and because what the harness exercises is the *wiring*: that a role's list
 * reaches `RunSpec.skills` and the digest reaches `prompt_version`. What the files say is held by
 * `packages/prompts`' own tests, and whether they arrive in a workspace is the e2e's (standing rule
 * 82: `FakeClaudeRunner` would pass a run whose skills were never copied).
 */
const harnessSkills = (): Readonly<Record<string, SkillDefinition>> =>
  Object.fromEntries(
    [...new Set(Object.values(SKILLS_BY_ROLE).flat())].map((name) => [
      name,
      { name, version: 'harness', text: `# ${name}\n\nThe harness's skill.\n` },
    ]),
  );

/** A UUID from the harness's id source, as the 32 hex characters the data-block nonce must be. */
const nonceFor = (id: Id): string => id.replaceAll('-', '').padEnd(32, '0').slice(0, 32);

/** The stage planner, with every spec it returns recorded (WP-275a). */
const recordingPlans = (planned: RunSpec[], planner: StageRunPlanner): StageRunPlanner => ({
  plan: async (request) => {
    const plan = await planner.plan(request);
    planned.push(structuredClone(plan.spec));
    return plan;
  },
});

/** The planners' environment: {@link HarnessOptions.plannerEnvironment}, else the process's. */
const plannerEnvironmentOf = (options: HarnessOptions): RunSecretEnvironment | undefined =>
  options.plannerEnvironment ?? options.runEnvironment;

export const createPipelineHarness = (options: HarnessOptions = {}): PipelineHarness => {
  const projectId = options.projectId ?? '00000000-0000-4000-8000-0000000000p1'.replace('p', 'b');
  const clock = testClock();
  const calendar = options.calendar ?? createWorkingCalendar();
  const ids = testIds();
  const memory = new MemoryEventing();
  const bus = new EventBus({ unitOfWork: memory, retryDelayMs: 0, maxRetryDelayMs: 0 });
  // The event log is wired in, so `task.sequence` is derived from it exactly as PostgreSQL's
  // `TASK_COLUMNS` derives it (memory-pipeline.ts, divergence 7). Without it an event appended to a
  // task's stream by anything other than the aggregate leaves the fake's aggregate one behind, and
  // the *next* aggregate write clashes in production while this tier stays green.
  const humanActions: { taskId: Id; userId: Id; at: IsoDateTime }[] = [];
  const store = createMemoryPipelineStore({
    // WP-149: the branch the guarded insert re-reads; the harness's one project only.
    defaultBranch: (id) =>
      id === projectId ? (options.storedDefaultBranch?.() ?? settings.defaultBranch) : undefined,
    // WP-136: the database's clock is the test's, so `task_stages.entered_at` — which the CI gate's
    // wait on a poll-only binding is timed from — moves when the test moves the clock.
    now: () => clock.epochMs,
    // WP-44: the activity rule's second input, as PostgreSQL reads `human_actions`.
    humanActions: (taskId) => humanActions.filter((row) => row.taskId === taskId),
    streamSequence: (taskId) => memory._committedLastSeq('task', taskId) + 1,
    // WP-56: `takenOver` reads the task's own stream, as the SQL store does.
    taskEvents: (taskId) =>
      memory.log
        .map((row) => row.event)
        .filter((event) => event.stream_type === 'task' && event.stream_id === taskId),
    // WP-90: `bugTraces.latest` reads the project's own stream, as the SQL store does.
    projectEvents: (projectId) =>
      memory.log
        .map((row) => row.event)
        .filter((event) => event.stream_type === 'project' && event.stream_id === projectId),
    // WP-178: `ticketStatusChangesSinceEntry` orders two streams by the log's position.
    committedLog: () => memory.log,
    // S-28.17: the platform's own ticket transitions, read off the executor's audit as PostgreSQL
    // reads `integration_actions` (`audit` is declared below; the read happens later).
    integrationActions: () => audit.entries,
    // WP-281: the worker claim's eligibility facts, when a case names any.
    ...(options.remoteWorkers ?? {}),
  });
  const jobs = recordingJobs();
  const audit = createMemoryAuditLog();
  const knowledge = options.knowledge ?? memoryKnowledgeStore({ now: () => clock.now() });
  // Composed like production's (`apps/server/src/pipeline.ts` builds the PostgreSQL one), so the
  // pipeline's ticket writes are replayable in this tier too: a fake may be stricter than the real
  // adapter, never kinder (standing rule 1), and one with **no** store would be kinder.
  const idempotency = createMemoryIdempotencyStore();
  const scripts = new Map<string, HarnessScript>(Object.entries(options.runs ?? {}));
  /**
   * The ask-the-task store and the identity map its ticket door reads (WP-31).
   *
   * `askIdentities` is empty unless a test seeds it, which is production's own state until an
   * operator maps an account through `POST /api/org/identities` — so a harness that forgot to seed
   * it sees exactly what a real instance sees: every ticket-side ask refused `unverified_identity`.
   */
  const asks: MemoryAskStore = options.asks ?? createMemoryAskStore();
  /** What the lease `schedule` below counts; exposed on the harness (WP-48). */
  const heartbeats = { started: 0, stopped: 0 };
  const askIdentities = new Map<string, Map<string, Id>>(
    Object.entries(options.askIdentities ?? {}).map(([provider, map]) => [
      provider,
      new Map(Object.entries(map) as [string, Id][]),
    ]),
  );
  /**
   * The ledger's store, reading this harness's own `runs` and `tasks` (WP-19).
   *
   * The organisation id is the harness's one constant: the in-memory pipeline store has no
   * `organizations` table, and every rollup row needs one.
   */
  const cost =
    options.cost === true
      ? createMemoryCostStore({
          /**
           * The join between the two stores that are one database in production (WP-47): a run the
           * ledger has charged must be refused a second, late charge, and `runs.recordCost`'s
           * PostgreSQL predicate reads `cost_entries` for exactly that. Without this the fake would
           * be kinder than the adapter.
           */
          onEntries: (rows) => {
            for (const row of rows) {
              store.chargedRuns.add(row.runId);
            }
          },
          /**
           * The estimate's three reads and its one write, over this harness's **own** rows.
           *
           * `refinedSize` parses the `RefinedSpec` the scripted refinement really produced, and
           * `saveEstimate` writes the task row the budget gate really reads — so a gate case here
           * rests on a number the real estimator computed rather than one the test typed in
           * (standing rule 82). The history the estimator averages is still `seedHistory`'s: those
           * are other, already-finished tasks, which a harness running one task does not have.
           */
          estimates: {
            refinedSize: async (tx, taskId) => {
              const artifact = await store.artifacts.latest(tx, taskId, 'RefinedSpec');
              const parsed = refinedSpecDataSchema.safeParse(artifact?.data);
              return parsed.success ? parsed.data.size : null;
            },
            taskEstimate: async (tx, taskId) => {
              const task = await store.tasks.load(tx, taskId);
              // `size` is `null` because `StoredTask` does not carry `tasks.size` — the pipeline
              // store's SELECT never took that column, since nothing in the pipeline reads it. The
              // handler reads `estimateUsd` and nothing else off this answer (its write-once
              // guard), so the divergence is stated rather than papered over with a guess.
              return task === null
                ? null
                : {
                    size: null,
                    estimateUsd: task.estimateUsd,
                    basis: task.estimateBasis,
                    samples: task.estimateSamples,
                  };
            },
            saveEstimate: async (_tx, taskId, estimate) => {
              store.writeEstimate(taskId, estimate);
            },
          },
          runs: async (tx, runId) => {
            const run = await store.runs.load(tx, runId);
            if (run === null) {
              return null;
            }
            const task = await store.tasks.load(tx, run.taskId);
            return {
              runId: run.id,
              taskId: run.taskId,
              projectId: run.projectId,
              orgId: HARNESS_ORG_ID,
              template: task?.task.template ?? 'feature',
              stage: run.stage,
              model: run.model,
              startedAt: run.createdAt,
            };
          },
        })
      : null;
  const specs: RunSpec[] = [];
  const plannedSpecs: RunSpec[] = [];
  /** What {@link checkScripted} refused, thrown by `drain` (see {@link ScriptedRunRefusedError}). */
  const refusals: (ScriptedRunRefusedError | UnscriptedRunError)[] = [];
  const startedDeclarations = new Set<string>();
  // Backlog 249: a `cannotStart` declaration the walk never reached is refused when the test
  // finishes, so a declaration cannot outlive the case that needed it.
  let watchingDeclarations = false;
  const watchDeclarations = (): void => {
    if (watchingDeclarations || !hasDeclaration(scripts)) {
      return;
    }
    watchingDeclarations = true;
    refuseStaleDeclarationsWhenTheTestFinishes(
      () => staleDeclarations(scripts, startedDeclarations),
      options.declarationCheck,
    );
  };
  watchDeclarations();

  const gitPort = rememberingDraft(stubGit(options.git));
  const taskManagementPort = stubTaskManagement(options.taskManagement);
  const communication = stubCommunication(options.communication);
  const organisationCommunication = stubCommunication(
    options.organisationCommunication,
    '00000000-0000-4000-8000-00000000a0a9',
  );
  const notifications = createMemoryNotificationStore(options.users ?? {});
  // WP-34: the shadow batch's store. Composed unconditionally, because `createPipelineRuntime`
  // requires it — `EVENT_CONSUMPTION` declares `shadow.report.created` handled.
  const shadow = createMemoryShadowStore({ now: () => clock.now() });
  // WP-35: the history bootstrap's store, composed for the same reason — the stage executor asks it
  // at every admission of a task on the bootstrap template, so a harness without it could not drive
  // the cap at all.
  const bootstrap = createMemoryHistoryBootstrapStore({ now: () => clock.now() });
  // S-31.5: the personal notifications' channels go through the same executor as every binding of
  // this harness, so the shadow guard, the audit and the idempotency store a send meets are
  // production's.
  const harnessExecutor = createIntegrationActionExecutor({
    // Declared open on purpose (WP-51): this file is not about the egress allow-list, and an
    // omitted policy is not a thing `IntegrationActionExecutorOptions` permits.
    egress: allowAnyIntegrationHost(),
    auditLog: audit,
    redactor: exactSecretRedactor([]),
    // `autoAdvance`, or a rate-limit or backoff sleep inside the executor waits on a clock
    // nothing drives and the test hangs rather than fails.
    timer: createVirtualTimer({ autoAdvance: true }),
    clock: { now: () => clock.now() },
    idempotencyStore: idempotency,
  });
  const personalStore = createMemoryPersonalNotificationStore();
  const personalChannels = createMemoryPersonalChannels({
    executor: harnessExecutor,
    store: personalStore,
  });
  const personal = {
    store: personalStore,
    channels: personalChannels,
    readEvent: async (position: number) => memory.store.readAt(position),
  };
  const integrations: PipelineIntegrations = {
    executor: harnessExecutor,
    git:
      gitPort === null
        ? null
        : {
            port: gitPort,
            ref: gitPort.ref,
            project: 'acme/api',
            redactor: options.gitRedactor ?? exactSecretRedactor([]),
            ...(options.gitStaticRunCredential === undefined
              ? {}
              : { staticRunCredential: options.gitStaticRunCredential }),
            ...(options.gitDeployKeyRunCredential === undefined
              ? {}
              : { deployKeyRunCredential: options.gitDeployKeyRunCredential }),
          },
    taskManagement:
      taskManagementPort === null
        ? null
        : {
            port: taskManagementPort,
            ref: taskManagementPort.ref,
            // The binding's own redactor (WP-15f). A harness has no binding, so an empty exact
            // redactor is the honest double: it counts nothing and replaces nothing, which is what
            // a binding with no credentials would do. The behaviour that matters — a planted
            // secret never reaching `tasks.ticket_snapshot` — is asserted against a real one in
            // `ticket-snapshot.test.ts`, because a test whose redactor is disarmed proves nothing
            // (standing rules 31 and 35).
            redactor: options.ticketRedactor ?? exactSecretRedactor([]),
            ...(options.ticketAssignPermission === undefined
              ? {}
              : { assignPermission: options.ticketAssignPermission }),
          },
    communication:
      communication === null
        ? null
        : {
            port: communication.port,
            ref: communication.port.ref,
            channel: '#agentic',
            digestChannel: '#agentic',
            // The binding's own redactor, for the same reason the other two carry one: the notify
            // duty **stores** the text it sends. A test that plants a credential passes its own.
            redactor: options.chatRedactor ?? exactSecretRedactor([]),
          },
  };

  const heldConnections: Pick<HeldConnectionLiveness, 'isHeld'> = {
    isHeld: async () => options.chatConnectionHeld ?? true,
  };
  const organisationSettings = staticOrganisationSettings(options.organisationSettings ?? {});

  // WP-65: the organisation's own account, through the same executor as the project's, so its
  // audit rows land in the same log a case reads.
  const organisation: OrganisationIntegrationsPort = {
    forOrganisation: async () => ({
      executor: integrations.executor,
      git: null,
      taskManagement: null,
      communication:
        organisationCommunication === null
          ? null
          : {
              port: organisationCommunication.port,
              ref: organisationCommunication.port.ref,
              channel: '#org-alerts',
              digestChannel: '#org-alerts',
              redactor: options.chatRedactor ?? exactSecretRedactor([]),
            },
    }),
  };

  /** The queue of the job running now, for {@link HarnessOptions.storedSettings}; `null` between jobs. */
  let activeJob: string | null = null;
  const settings: ProjectSettings = defaultProjectSettings(projectId, {
    templates: SHIPPED_TEMPLATES as Readonly<Record<string, PipelineTemplate>>,
    ...options.settings,
  });

  const runner: ClaudeRunner = {
    start: (spec, hooks) => {
      specs.push(spec);
      const { key, scripted } = scriptFor(scripts, spec);
      if (scripted === undefined) {
        // Backlog 249: a run nobody scripted fails the **test**, through `drain`, like a script
        // production would refuse — never the escalation the executor makes of a `start` that threw.
        const refusal = new UnscriptedRunError(key);
        refusals.push(refusal);
        throw refusal;
      }
      if (isDeclaredCannotStart(scripted)) {
        startedDeclarations.add(key);
        throw new DeclaredCannotStartError(key, scripted.cannotStart);
      }
      const checked = checkScripted(spec, scripted);
      if (!checked.ok) {
        const refusal = new ScriptedRunRefusedError(key, checked.reason);
        refusals.push(refusal);
        throw refusal;
      }
      const reported =
        typeof scripted.opensMergeRequest === 'object'
          ? scripted.opensMergeRequest
          : reportedMergeRequestOf(checked.value);
      const opens =
        scripted.status === 'completed' &&
        scripted.opensMergeRequest !== false &&
        (spec.mode !== 'shadow' || (scripted.shadowMergeRequest ?? '').length > 0) &&
        spec.platformTools.includes('open_mr') &&
        reported !== null;
      return {
        runId: spec.runId,
        // The same value `outcomeFor` reports, from the start: a harness that answered `null` here
        // would be kinder than either shipped runner in the one direction a take-over reads.
        sessionId: `session-${spec.runId}`,
        // WP-138: the `open_mr` call the run made, recorded as the tool records it, before the
        // run ends — what the stage executor's final transaction then reads.
        outcome: (scripted.rejectsBeforeCli === undefined
          ? askForCli(scripted, hooks)
          : Promise.reject(scripted.rejectsBeforeCli)
        )
          .then(() => {
            if (scripted.rejectsAfterCli !== undefined) {
              throw scripted.rejectsAfterCli;
            }
          })
          .then(async () =>
            opens && reported !== null
              ? memory.transaction(async (scope) =>
                  store.tasks.recordMergeRequest(scope.tx, spec.taskId, reported),
                )
              : undefined,
          )
          .then(async () => options.whileRunning?.(spec))
          .then(() => outcomeFor(spec.runId, scripted, checked.value)),
        steer: async () => {},
        stop: async () => {},
      };
    },
  };

  const stopReasons = createRunStopReasons();
  // The composition root's own sink; the pipeline wraps it exactly as `apps/server` will.
  const sink = stopReasons.observe({ append: async () => {} });

  /** One settings port for the executor and the human commands (WP-159: a retry reads the stage's model). */
  const settingsPort: ProjectSettingsPort = {
    forProject: async (id, tx) => {
      const stored = options.storedSettings;
      const base = await staticProjectSettings(() => settings).forProject(id, tx);
      const dialled =
        options.storedAutonomy === undefined
          ? base
          : { ...base, autonomy: options.storedAutonomy() };
      const branched =
        options.storedDefaultBranch === undefined
          ? dialled
          : { ...dialled, defaultBranch: options.storedDefaultBranch() };
      const read =
        options.storedTicketLifecycle === undefined
          ? branched
          : { ...branched, ticketLifecycle: options.storedTicketLifecycle() };
      if (stored === undefined) {
        return read;
      }
      try {
        // The production reading; nothing to redact, the clauses are the harness's own.
        const layer = projectSettingsLayerFrom(id, stored({ job: activeJob }), (value) => value);
        return { ...read, config: layer.values };
      } catch (error) {
        if (!(error instanceof ProjectSettingsInvalidError)) throw error;
        return {
          ...read,
          config: {},
          configRefusal: error.message,
          wip: REFUSED_CONFIGURATION_WIP_LIMITS,
        };
      }
    },
  };

  const runtime = createPipelineRuntime({
    store,
    ...(options.dutyLease === undefined ? {} : { dutyLease: options.dutyLease }),
    repositoryFiles: options.repositoryFiles ?? noCiRepository,
    shadow,
    bootstrap,
    /**
     * The maintenance budget's spend reader (WP-36) — always composed, for `shadow`'s reason: a
     * harness that left it out would be a harness in which the executor's maintenance cap can never
     * fire, and a one-line guard whose only executioner is the e2e is an untested guard on every
     * working day (WP-35's own canary survey).
     *
     * It answers {@link HarnessOptions.maintenanceSpentUsd}, defaulting to **0** — a project whose
     * chores have cost nothing, which is what a fresh instance is — and
     * {@link HarnessOptions.maintenancePendingRuns} chore runs the ledger has not recorded, each
     * valued at the reservation the executor passes (`../cost/pending.ts`).
     */
    maintenance: {
      maintenanceSpendSince: async (_tx, _projectId, _since, reserveUsd) => ({
        spentUsd: options.maintenanceSpentUsd ?? 0,
        pendingUsd: (options.maintenancePendingRuns ?? 0) * reserveUsd,
        ...holdOf(options.maintenanceHeldRuns ?? [], reserveUsd),
      }),
    },
    settings: settingsPort,
    jobs,
    ...(options.runsAgents === undefined ? {} : { runsAgents: options.runsAgents }),
    // WP-276: `drain` plays the claimant too, so no poll claims behind a case's back.
    claimantDrivenBy: 'caller',
    notifications,
    // S-31.5: required by the runtime, as production composes it.
    personalNotifications: personal,
    timezone: options.timezone ?? 'UTC',
    organisation,
    heldConnections,
    organisationSettings,
    calendar,
    // One composed set for the harness's one project. Production reads the `bindings` table
    // through `createPipelineIntegrationsLoader` (WP-15a).
    integrations: staticPipelineIntegrations(integrations),
    ids,
    clock: { now: () => clock.now() },
    unitOfWork: memory,
    // WP-61: the project stream's sequence for the delivery-measure duties, from the same log.
    eventStore: memory.store,
    baseUrl: 'https://agentic.example.test',
    /**
     * TD-012 step 2's stand-in for the handlers that **store** untrusted text (WP-40 round 2).
     *
     * The same `exactSecretRedactor` the command surface below is armed with, and armed from the
     * same {@link HarnessOptions.commandSecrets}: production composes `patternRedactor()` here, and
     * a harness that passed a do-nothing double would make every redaction assertion on this tier a
     * statement about a fake (standing rule 31).
     */
    redactor: exactSecretRedactor(options.commandSecrets ?? []),
    ...(options.dependencyMetadata === undefined
      ? {}
      : { dependencyMetadata: options.dependencyMetadata }),
    /**
     * Ask-the-task (WP-31), on the **same** runner every other run of this harness uses — which is
     * what makes `harnessScriptKey` the one place the stage-less case is expressed.
     */
    ask: {
      asks,
      identities: { forProvider: async (provider) => askIdentities.get(provider) ?? new Map() },
      runner: wrapRunner(runner, scripts, () => clock, sink),
      planner: askPlannerWith(
        createAskRunPlanner({
          workspacePath: (taskId: Id) => `/workspaces/${taskId}`,
          prompts: harnessRolePrompts(),
          skills: harnessSkills(),
          nonce: { next: () => nonceFor(ids.next()) },
          contextPacks: createContextPackAssembler({ store: knowledge, logger: silentLogger }),
          headPaths: (projectId: Id) => knowledge.readPathWitnesses(projectId),
          clock: { now: () => clock.now() },
          ...(options.providerMode === undefined ? {} : { providerMode: options.providerMode }),
          ...(plannerEnvironmentOf(options) === undefined
            ? {}
            : {
                env: plannerEnvironmentOf(options)?.env ?? {},
                secretEnvNames: plannerEnvironmentOf(options)?.secretEnvNames ?? [],
              }),
        }),
        options.whileAskPlans,
        plannedSpecs,
      ),
      redactor: options.askRedactor ?? exactSecretRedactor([]),
      askedByLabel: async (userId: Id) => `user-${userId.slice(0, 8)}`,
      ...(cost === null ? {} : { budgets: createBudgetGuard({ store: cost }) }),
    },
    ...(options.reviewCommentWindowMs === undefined
      ? {}
      : { reviewCommentWindowMs: options.reviewCommentWindowMs }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    execution: {
      runner: wrapRunner(runner, scripts, () => clock, sink),
      // WP-275a: the run plan's seal (a reversible double that binds the run id) and this process's
      // environment — the values a read-back spec is given and a settle redacts.
      runPlans: options.runPlanSealer ?? createTestRunPlanSealer(),
      ...(options.runEnvironment === undefined ? {} : { runEnvironment: options.runEnvironment }),
      planner: recordingPlans(
        plannedSpecs,
        createStageRunPlanner({
          workspacePath: (taskId: Id) => `/workspaces/${taskId}`,
          prompts: harnessRolePrompts(),
          skills: harnessSkills(),
          // The harness's integrations are fakes whose registrations declare no agent tooling, so no
          // binding names a provider skill — which is what production answers for them too (WP-54).
          boundSkills: async () => [],
          ciConfigLocation: async () => null,
          readConversation:
            options.readsConversation === true
              ? createConversationReader({ integrations: staticPipelineIntegrations(integrations) })
              : async () => null,
          // Deterministic and distinct per run: a constant would make the delimiter predictable, and
          // the executor's own ids are already the harness's one source of "unique".
          nonce: { next: () => nonceFor(ids.next()) },
          contextPacks: createContextPackAssembler({ store: knowledge, logger: silentLogger }),
          // The production shape (WP-58): the listing the index write stored for its commit.
          headPaths: (projectId: Id) => knowledge.readPathWitnesses(projectId),
          clock: { now: () => clock.now() },
          ...(options.providerMode === undefined ? {} : { providerMode: options.providerMode }),
          ...(plannerEnvironmentOf(options) === undefined
            ? {}
            : {
                env: plannerEnvironmentOf(options)?.env ?? {},
                secretEnvNames: plannerEnvironmentOf(options)?.secretEnvNames ?? [],
              }),
        }),
      ),
      stopReasons,
      ...(cost === null ? {} : { budgets: createBudgetGuard({ store: cost }) }),
      /**
       * The lease, so a harness case can assert the executor claimed one (WP-47) and that it
       * started a heartbeat for the length of the run (WP-48). The schedule never beats: nothing
       * here waits minutes, and what a beat *decides* is `pipeline/lease.test.ts`'s subject rather
       * than this harness's — what it counts is that the heartbeat was started and stopped.
       */
      lease: {
        owner: 'harness',
        schedule: () => {
          heartbeats.started += 1;
          return () => {
            heartbeats.stopped += 1;
          };
        },
        // WP-276: the self-stop never fires here — nothing in this harness waits minutes, and what
        // the self-stop decides is `pipeline/lease.test.ts`'s and `claimant.test.ts`'s subject.
        timer: () => () => {},
      },
      /**
       * A cancelled run's spend, charged from the process that measured it (WP-47, Q70 (b)).
       * Composed only with the ledger, for the same reason `budgets` is: without a `CostStore`
       * there is nothing to charge.
       */
      ...(cost === null
        ? {}
        : {
            lateCost: createLateCostRecorder({
              store: cost,
              runs: store.runs,
              tasks: store.tasks,
              context: (correlationId, causeEventId) => ({
                ids,
                actor: { kind: 'system', component: 'cost-ledger' },
                clock: { now: () => clock.now() },
                correlationId,
                causeEventId,
              }),
            }),
          }),
      context: (correlationId) => ({
        ids,
        actor: { kind: 'system', component: 'pipeline' },
        clock: { now: () => clock.now() },
        correlationId,
        causeEventId: null,
      }),
    },
  });

  for (const handler of runtime.handlers) {
    bus.register(handler);
  }

  if (cost !== null) {
    for (const handler of costHandlers({
      store: cost,
      context: (correlationId, causeEventId) => ({
        ids,
        actor: { kind: 'system', component: 'cost-ledger' },
        clock: { now: () => clock.now() },
        correlationId,
        causeEventId,
      }),
    })) {
      bus.register(handler);
    }
  }

  const dispatchPending = async (): Promise<number> => {
    let dispatched = 0;
    for (;;) {
      // A bounded loop with a diagnostic: a pipeline that keeps dispatching is a defect, and the
      // useful thing to report is what it was dispatching, not that the test timed out.
      if (dispatched > MAX_DISPATCHES) {
        throw new Error(
          `the pipeline dispatched more than ${MAX_DISPATCHES} events without draining; log tail: ${memory.log
            .slice(-6)
            .map((row) => `${row.position}:${row.event.type}`)
            .join(', ')}`,
        );
      }
      const pending = memory.pending;
      if (pending.length === 0) {
        return dispatched;
      }
      const next = pending[0];
      if (next === undefined) {
        return dispatched;
      }
      const stored = memory.log.find((row) => row.position === next.eventPosition) ?? null;
      if (stored === null) {
        return dispatched;
      }
      const result = await bus.dispatch(stored);
      dispatched += 1;
      if (result.status === 'failed') {
        throw new Error(
          `dispatch of ${stored.event.type} failed: ${result.handlers.find((outcome) => outcome.result === 'failed')?.error ?? 'unknown'}`,
        );
      }
      if (result.status === 'blocked' || result.status === 'busy') {
        return dispatched;
      }
    }
  };

  /** WP-184: the outbound duties a case holds back, so the stage job runs before them. */
  let outboundHold: ((data: Record<string, unknown>) => boolean) | null = null;

  /**
   * Plays the worker for one queue: runs every job whose timer has come, and no others.
   *
   * A job scheduled for later is a timer, and a worker that ran it now would be a busy loop with
   * extra steps — the test moves the clock when it wants one to fire.
   */
  const runJobs = async (queue: string): Promise<number> => {
    const handler = jobs.handlers.get(queue);
    if (handler === undefined) {
      return 0;
    }
    const requests = jobs.takeDue(
      queue,
      clock.epochMs,
      queue === JOB_QUEUES.pipelineOutbound && outboundHold !== null
        ? (request) => outboundHold?.((request.data ?? {}) as Record<string, unknown>) === true
        : undefined,
    );
    for (const request of requests) {
      activeJob = queue;
      try {
        await handler({
          id: `job-${request.singletonKey ?? 'x'}`,
          queue: request.queue,
          data: (request.data ?? {}) as StageExecuteData,
          signal: AbortSignal.abort(),
        });
      } finally {
        activeJob = null;
      }
    }
    return requests.length;
  };

  let started: Promise<void> | null = null;
  const drain = async (): Promise<void> => {
    // The workers are what registers the job handlers, and `drain` is the worker here.
    started ??= runtime.start();
    await started;
    for (let round = 0; round < 200; round += 1) {
      const dispatched = await dispatchPending();
      // `pipelineOutbound` first: it is what the handlers of the dispatch just enqueued, and the
      // intake check is the job that creates the task the rest of the loop is about (WP-15d).
      const ran =
        (await runJobs(JOB_QUEUES.pipelineOutbound)) +
        (await runJobs(JOB_QUEUES.stageExecute)) +
        // WP-31: an ask is a run on a queue of its own, and it enqueues the ticket mirror back onto
        // `pipeline.outbound` — so it is drained in the same loop rather than by a second helper.
        (await runJobs(JOB_QUEUES.taskAsk)) +
        // WP-276: the jobs end at the offer; the server's claimant runs and settles what they
        // offered — every run to its settle before the loop goes round again.
        ((await runtime.claimant?.drain()) ?? 0) +
        (await runJobs(JOB_QUEUES.mrCommentDebounce)) +
        // WP-56: a deadline fires when the test has moved the clock past it, and not before.
        (await runJobs(JOB_QUEUES.deadlineSweep));
      // A refused script fails the test here, by name, rather than as the escalation the executor
      // makes of a `start` that threw (backlog 77).
      const [refused] = refusals.splice(0);
      if (refused !== undefined) {
        throw refused;
      }
      if (dispatched === 0 && ran === 0) {
        return;
      }
    }
    throw new Error(
      `the pipeline did not settle in 200 rounds; last events: ${memory.log
        .slice(-8)
        .map((row) => row.event.type)
        .join(', ')}`,
    );
  };

  const commands: TaskCommandDependencies = {
    unitOfWork: memory,
    store,
    context: (correlationId) => ({
      ids,
      actor: { kind: 'system', component: 'pipeline' },
      clock: { now: () => clock.now() },
      correlationId,
      causeEventId: null,
    }),
    // One redactor for both shapes, because `answerTaskQuestion` and `decideTaskApproval` store
    // free text too (WP-15i's pre-merge round): a harness that armed only `humanCommands` would
    // leave the two commands `saga.test.ts` drives measuring nothing.
    redactor: exactSecretRedactor(options.commandSecrets ?? []),
  };

  const humanCommands: HumanCommandDependencies = {
    ...commands,
    jobs,
    eventStore: memory.store,
    // The cap this harness's task cap reads, so a raise is compared against the same figure.
    defaultTaskCapUsd: settings.taskBudgetUsd,
    // WP-159: the seed's four ids unless a case names its own list (`listedModels`).
    models: {
      isListed: async (modelId) => (options.listedModels ?? SEEDED_MODEL_IDS).includes(modelId),
    },
    settings: settingsPort,
    logger: silentLogger,
  };

  return {
    memory,
    bus,
    store,
    jobs,
    personal,
    commands,
    humanCommands,
    runtime,
    clock,
    calendar,
    ids,
    projectId,
    settings,
    integrations,
    notifications,
    communication,
    organisationCommunication,
    organisation,
    heldConnections,
    organisationSettings,
    knowledge,
    cost,
    shadow,
    bootstrap,
    audit,
    idempotency,
    asks,
    heartbeats,
    specs,
    plannedSpecs,
    recordHumanAction: (input) => {
      humanActions.push({ ...input });
    },
    script: (stage, run) => {
      scripts.set(stage, run);
      watchDeclarations();
    },
    staleDeclarations: () => staleDeclarations(scripts, startedDeclarations),
    publish: async (events) => {
      await memory.transaction(async (scope) => scope.events.append(events));
      await drain();
    },
    drain,
    holdOutbound: (predicate) => {
      outboundHold = predicate;
    },
    events: () => memory.log.map((row) => row.event),
    types: () => memory.log.map((row) => row.event.type),
  };
};

/**
 * Which script a run gets — **read off the prompt when the run has no stage** (WP-31, standing
 * rule 82).
 *
 * A stage run is keyed by its stage slug, which is what every harness in this repository has always
 * done. An **ask** has no stage at all (`runs.task_stage_id` is null and `RunSpec.stage` is
 * `null`), so a stage-keyed harness cannot express the case — which is precisely the instrument
 * failure rule 82 records, arriving in the one work package whose deliverable has no stage to key
 * on. The ask's key is therefore the **question**, taken out of the assembled prompt's
 * `ask_question` data block by the same reader the tests parse a prompt with. A test that scripts
 * `ask:why did you choose X?` is scripting against bytes the planner actually produced: an empty
 * prompt, a missing block or a question the platform never put there all fail to find a script.
 */
/**
 * The script for one run: `<key>+merge_request` when the prompt carries a `merge_request` block and
 * the test scripted that key, else `<key>` (WP-45 review round 1).
 *
 * The shadow report's review of a human merge request runs the same `code_review` stage as the
 * shadow task's own review, so a stage-keyed table cannot make one of them fail and the other pass.
 * The variant is chosen off the prompt the planner built (standing rule 82), never off a task id.
 */
const scriptFor = (
  scripts: ReadonlyMap<string, HarnessScript>,
  spec: RunSpec,
): { readonly key: string; readonly scripted: HarnessScript | undefined } => {
  const key = harnessScriptKey(spec);
  const variant = `${key}+merge_request`;
  if (
    scripts.has(variant) &&
    readDataBlocks(spec.userPrompt).blocks.some((block) => block.kind === 'merge_request')
  ) {
    return { key: variant, scripted: scripts.get(variant) };
  }
  return { key, scripted: scripts.get(key) };
};

/**
 * The plan a plan approval is about — what the task page shows, and what a test must echo to
 * approve it (TD-035 decision 6: a plan is approved only as the plan the person was shown).
 * Throws for an approval that names none, so a test cannot approve "whatever" by accident.
 */
export const shownPlanOf = async (harness: PipelineHarness, approvalId: Id): Promise<Id> => {
  const subject = await harness.memory.transaction(async (scope) =>
    harness.store.approvals.planSubject(scope.tx, approvalId),
  );
  if (subject === null) {
    throw new Error(`approval ${approvalId} names no plan to approve`);
  }
  return subject.artifactId;
};

export const harnessScriptKey = (spec: RunSpec): string => {
  if (spec.stage !== null) {
    return spec.stage;
  }
  const block = readDataBlocks(spec.userPrompt).blocks.find(
    (candidate) => candidate.kind === 'ask_question',
  );
  return block === undefined ? 'ask:(no question in the prompt)' : `ask:${block.body.trim()}`;
};

/**
 * Writes the scripted `run_stopped` row the way WP-12's adapter does — through the sink, before
 * the outcome resolves — so the executor reads the reason from the same place production puts it.
 */
const wrapRunner = (
  runner: ClaudeRunner,
  scripts: Map<string, HarnessScript>,
  clock: () => TestClock,
  sink: RunTranscriptSink,
): ClaudeRunner => ({
  start: (spec, hooks) => {
    const found = scriptFor(scripts, spec).scripted;
    const scripted = found === undefined || isDeclaredCannotStart(found) ? undefined : found;
    if (scripted?.throwsOnStart !== undefined) {
      throw scripted.throwsOnStart;
    }
    const handle = runner.start(spec, hooks);
    if (scripted?.stopReason === undefined) {
      return handle;
    }
    const outcome = (async () => {
      await sink.append({
        run_id: spec.runId,
        seq: 1,
        created_at: clock().now(),
        redaction_count: 0,
        kind: 'system',
        subtype: 'run_stopped',
        data: { reason: scripted.stopReason },
      });
      return handle.outcome;
    })();
    return { ...handle, outcome };
  },
});
