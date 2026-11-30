/**
 * **A CI failure the Developer did not change escalates at once** — TD-040, S-32.1.
 *
 * The walks drive the real CI gate settlement, the real stage executor and the real `settleRun`
 * through the pipeline harness over the memory store, so what is asserted is the ending: the
 * `task_stages` rows, the counters, the escalation's reason and brief. The pure half — the rule's
 * conditions and the brief's words — is asserted on `unchangedHeadEscalation` directly.
 */
import type { DomainEvent, Slug } from '@platform/contracts';
import { domainEventSchemasByType } from '@platform/contracts';
import { describe, expect, it } from 'vitest';
import type { PipelineStatus } from '../ports/integrations/git-provider.js';
import { JOB_QUEUES } from '../ports/jobs.js';
import {
  createPipelineHarness,
  type HarnessOptions,
  type PipelineHarness,
} from '../testing/pipeline-harness.js';
import {
  UNCHANGED_HEAD_REASON,
  UNCHANGED_HEAD_SUMMARY_CHARS,
  unchangedHeadBrief,
  unchangedHeadEscalation,
} from './ci-unchanged-head.js';
import { handBackTaskCommand, retryStageCommand } from './commands.js';
import type { PreviousCiAttempt } from './store.js';

const PROJECT = '00000000-0000-4000-8000-0000000032a1';
const USER = '00000000-0000-4000-8000-0000000032c1';
const HEAD = 'b'.repeat(40);
const SIGNATURE = `ci:failed:test:unit@${HEAD}`;
/** An obviously fake credential the run's redactor knows (the shape `stage-executor.test.ts` plants). */
const SECRET = 'glpat-FAKEFAKEFAKEFAKEFAKE';

const REFINED_SPEC = {
  goal: 'Show the totals in the invoice footer.',
  user_value: 'Finance can read the invoice without a calculator.',
  in_scope: ['the footer'],
  out_of_scope: [],
  acceptance_criteria: [
    {
      id: 'ac1',
      given: 'an invoice with three lines',
      when: 'it is rendered',
      // biome-ignore lint/suspicious/noThenProperty: it is the published field name
      then: 'the footer shows the sum',
      validation: { kind: 'test', value: 'totals.test.ts' },
    },
  ],
  non_functional: [],
  dependencies: [],
  size: 'M',
  drift: { flag: false, justification: 'in the documented direction' },
  assumptions: [],
  questions: [],
  decision: 'proceed',
  kb_citations: [],
};

const PLAN = {
  approach: 'Sum the lines in the renderer.',
  alternatives_considered: [],
  affected_modules: ['invoices'],
  files_to_change: [{ path: 'src/totals.ts', change: 'add the sum' }],
  data_changes: [],
  api_changes: [],
  validation_contract: [{ criterion_id: 'ac1', check: { kind: 'test', value: 'totals.test.ts' } }],
  test_plan: ['totals.test.ts'],
  rollout_notes: 'none',
  risks: [],
  estimated_size: 'M',
  decisions_to_record: [],
  protected_path_changes: [],
};

const NOTES_SUMMARY =
  'The pipeline cannot pull the base image from the other project; only a person can grant that.';

const notes = (summary: string = NOTES_SUMMARY) => ({
  summary,
  deviations_from_plan: [],
  tests_added: [],
  commands_run: [{ command: 'npm test', exit_code: 0, summary: 'green' }],
  known_gaps: [],
  followup_tickets: [],
  mr: {
    url: 'https://git.example.test/acme/api/-/merge_requests/7',
    iid: 7,
    head_sha: HEAD,
    branch: 'agentic/acme-1',
  },
});

const completedRun = (structuredOutput: unknown) =>
  ({ status: 'completed', terminalReason: 'success', structuredOutput }) as const;

/** A Developer run that ends without a result, so the walk stops at Implementation. */
const FAILED_RUN = {
  status: 'failed',
  terminalReason: 'error_during_execution',
  error: 'the CLI exited with 1',
} as const;

const mergeRequest = () => ({
  ref: {
    provider: 'fake-git',
    project_path: 'acme/api',
    iid: 7,
    url: 'https://git.example.test/acme/api/-/merge_requests/7',
    branch: 'agentic/acme-1',
    head_sha: HEAD,
  },
  state: 'opened' as const,
  draft: true,
  title: 'Draft: totals',
  description: '',
  source_branch: 'agentic/acme-1',
  target_branch: 'main',
  head_sha: HEAD,
  mergeable: true,
  has_conflicts: false,
  labels: [],
  reviewers: [],
  web_url: 'https://git.example.test/acme/api/-/merge_requests/7',
});

/** The head's pipeline: failed on `jobs`, or still running while `jobs` is `null`. */
const pipelineOf = (jobs: readonly string[] | null): PipelineStatus => ({
  id: 'pipeline-1',
  head_sha: HEAD,
  status: jobs === null ? 'running' : 'failed',
  url: null,
  jobs: (jobs ?? []).map((name, index) => ({
    id: `job-${index + 1}`,
    name,
    status: 'failed' as const,
    stage: 'test',
    log_ref: `log:${index + 1}`,
    allow_failure: false,
  })),
  coverage_pct: null,
  finished_at: jobs === null ? null : '2026-06-01T09:30:00.000Z',
});

let stream = 0;

const event = <T extends DomainEvent['type']>(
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
    actor: { kind: 'integration', integration_id: PROJECT, provider: 'fake-jira' },
    occurred_at: '2026-06-01T09:00:00.000Z',
    type,
    payload,
  }) as DomainEvent;
};

const ticketMatched = () =>
  event('ticket.matched', {
    project_id: PROJECT,
    ticket: {
      provider: 'fake-jira',
      key: 'ACME-1',
      url: 'https://jira.example.test/browse/ACME-1',
    },
    rule: 'label:agentic',
    priority: 'High',
    issue_type: 'Story',
    epic: null,
    links: [],
  });

const pipelineFinished = (taskId: string) =>
  event('ci.pipeline.finished', {
    project_id: PROJECT,
    task_id: taskId,
    mr: mergeRequest().ref,
    head_sha: HEAD,
    status: 'failed',
    failed_jobs: [{ name: 'test:unit', log_ref: 'log:1' }],
    coverage_pct: null,
  });

/**
 * A harness whose CI answers `ci()` for the head that never moves — the Developer pushes nothing.
 * `runs.implementation` is the happy Developer unless a case scripts another.
 */
const harnessWith = (
  ci: () => PipelineStatus,
  options: Omit<HarnessOptions, 'git'> = {},
): PipelineHarness =>
  createPipelineHarness({
    projectId: PROJECT,
    ...options,
    runs: {
      refinement: completedRun(REFINED_SPEC),
      architecture: completedRun(PLAN),
      implementation: completedRun(notes()),
      ...options.runs,
    },
    git: {
      getPipelineStatus: async () => ci(),
      getMergeRequest: async () => mergeRequest(),
    },
  });

const taskOf = (harness: PipelineHarness) => {
  const [stored] = harness.store.snapshot();
  if (stored === undefined) throw new Error('no task was created');
  return stored;
};

const ciRows = (harness: PipelineHarness) =>
  harness.store.stageRows
    .filter((row) => row.stage === 'ci_gate')
    .map((row) => [row.attempt, row.state, row.state === 'failed' ? row.outcome : null]);

const escalations = (harness: PipelineHarness) =>
  harness.events().filter((entry) => entry.type === 'task.escalated') as Extract<
    DomainEvent,
    { type: 'task.escalated' }
  >[];

const returnsFromCi = (harness: PipelineHarness) =>
  harness
    .events()
    .filter(
      (entry) =>
        entry.type === 'task.stage.returned' &&
        (entry.payload as { from_stage: string }).from_stage === 'ci_gate',
    );

const implementationRuns = (harness: PipelineHarness) =>
  harness.specs.filter((spec) => spec.stage === 'implementation').length;

const handBackAtCi = async (harness: PipelineHarness) => {
  await handBackTaskCommand(harness.humanCommands, {
    taskId: taskOf(harness).task.id,
    userId: USER,
    stage: 'ci_gate' as Slug,
    summary: 'I re-ran the pipeline',
  });
  await harness.drain();
};

/** Fires every queued `stage.execute` job of `ci_gate`'s attempt `attempt`, moving the clock to each. */
const fireQueuedChecks = async (harness: PipelineHarness, attempt: number): Promise<number> => {
  const queued = () =>
    harness.jobs.enqueued.filter(
      (request) =>
        request.queue === JOB_QUEUES.stageExecute &&
        (request.data as { stage?: string; attempt?: number }).stage === 'ci_gate' &&
        (request.data as { attempt?: number }).attempt === attempt,
    );
  let fired = 0;
  while (queued().length > 0 && fired < 10) {
    const due = Math.min(
      ...queued().map((request) => request.startAfter?.getTime() ?? harness.clock.epochMs),
    );
    harness.clock.advance(Math.max(0, due - harness.clock.epochMs));
    await harness.drain();
    fired += 1;
  }
  return fired;
};

describe('a CI failure on a head the Developer did not change (TD-040)', () => {
  it('escalates the second identical failure at once: converged, no return, no ci_fix round', async () => {
    const harness = harnessWith(() => pipelineOf(['test:unit']));
    await harness.publish([ticketMatched()]);

    const task = taskOf(harness);
    expect(task.task.state).toBe('needs_human');
    expect(task.task.currentStage).toBe('ci_gate');
    // One Developer round after the first failure, and no more.
    expect(implementationRuns(harness)).toBe(2);
    expect(ciRows(harness)).toEqual([
      [1, 'returned', null],
      [2, 'failed', 'converged'],
    ]);
    // The second failure wrote no return and spent no ci_fix round: only the first one did.
    expect(returnsFromCi(harness)).toHaveLength(1);
    expect(task.task.iterationCounters.ci_fix).toBe(1);
    const [escalated] = escalations(harness);
    expect(escalations(harness)).toHaveLength(1);
    expect(escalated?.payload.reason).toBe(UNCHANGED_HEAD_REASON);
    // TD-040's platform text, then the Developer's stored summary.
    const brief = escalated?.payload.blocker_brief ?? '';
    expect(brief).toMatch(
      /^CI failed on bbbbbbbb with the same jobs as before \(test:unit\), and the Developer's last attempt pushed nothing\./,
    );
    expect(brief).toContain(
      're-run the pipeline in GitLab, or push a fix, before you retry the CI gate.',
    );
    expect(brief).toContain('The summary attempt 2 of implementation stored');
    expect(brief).toContain(NOTES_SUMMARY);
    // The row carries the signature it was compared on, and the escalation's reason.
    const parked = harness.store.stageRows.find(
      (row) => row.stage === 'ci_gate' && row.attempt === 2,
    );
    expect(parked?.signature).toBe(SIGNATURE);
    expect(parked?.returnReason).toBe(UNCHANGED_HEAD_REASON);
  });

  it('keeps a secret planted in the Developer’s summary out of the brief: settleRun redacted it at the write', async () => {
    const harness = harnessWith(() => pipelineOf(['test:unit']), {
      commandSecrets: [{ name: 'GIT_TOKEN', value: SECRET }],
      runs: { implementation: completedRun(notes(`${NOTES_SUMMARY} The token is ${SECRET}.`)) },
    });
    await harness.publish([ticketMatched()]);

    const brief = escalations(harness)[0]?.payload.blocker_brief ?? '';
    expect(escalations(harness)[0]?.payload.reason).toBe(UNCHANGED_HEAD_REASON);
    // The quote is there — "absent" is about the secret, not about a brief that quoted nothing.
    expect(brief).toContain(NOTES_SUMMARY);
    expect(brief).toContain('The token is [REDACTED');
    expect(brief).not.toContain(SECRET);
    expect(brief).not.toContain(SECRET.slice(0, 12));
  });

  it('does not fire for the poll and the event settling one attempt: one row, one return', async () => {
    let red = false;
    const harness = harnessWith(() => pipelineOf(red ? ['test:unit'] : null));
    await harness.publish([ticketMatched()]);
    expect(taskOf(harness).task.currentStage).toBe('ci_gate');
    // The next Developer run ends without a result, so nothing re-enters the gate behind the case.
    harness.script('implementation', FAILED_RUN);

    // The event settles attempt 1; then the check that attempt's poll had queued fires on the same
    // pipeline, and finds the attempt closed.
    red = true;
    await harness.publish([pipelineFinished(taskOf(harness).task.id)]);
    expect(await fireQueuedChecks(harness, 1)).toBeGreaterThan(0);

    expect(ciRows(harness)).toEqual([[1, 'returned', null]]);
    expect(
      harness.store.stageRows.find((row) => row.stage === 'ci_gate' && row.attempt === 1)
        ?.signature,
    ).toBe(SIGNATURE);
    expect(returnsFromCi(harness)).toHaveLength(1);
    expect(taskOf(harness).task.iterationCounters.ci_fix).toBe(1);
    // The task stopped where the Developer's run ended, not at the gate.
    expect(taskOf(harness).task.currentStage).toBe('implementation');
    expect(escalations(harness).map((entry) => entry.payload.reason)).not.toContain(
      UNCHANGED_HEAD_REASON,
    );
  });

  it('does not fire for a person’s retry of the gate with no Implementation in between: the gate returns', async () => {
    // A bound of 0 parks the first red at the gate through the loop, its row a return to
    // implementation — and nothing runs Implementation before the person's retry.
    const harness = harnessWith(() => pipelineOf(['test:unit']), {
      settings: { config: { pipeline: { limits: { ci_fix_iterations: 0 } } } },
    });
    await harness.publish([ticketMatched()]);
    expect(taskOf(harness).task.state).toBe('needs_human');
    expect(taskOf(harness).task.currentStage).toBe('ci_gate');
    expect(ciRows(harness)).toEqual([[1, 'returned', null]]);

    await retryStageCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
      stage: 'ci_gate' as Slug,
    });
    await harness.drain();

    // The retry re-read the same failed pipeline and returned, which the spent bound parked again.
    expect(ciRows(harness)).toEqual([
      [1, 'returned', null],
      [2, 'returned', null],
    ]);
    expect(implementationRuns(harness)).toBe(1);
    const reasons = escalations(harness).map((entry) => entry.payload.reason);
    expect(reasons).toHaveLength(2);
    expect(reasons).not.toContain(UNCHANGED_HEAD_REASON);
    expect(
      reasons.every((reason) => reason.startsWith('ci_fix iteration limit of 0 reached')),
    ).toBe(true);

    // WP-60 review round 3, held here since S-32.1 moved `saga.test.ts`'s case onto TD-040's
    // ending: a second retry re-reads the **same** pipeline a third time, and one red pipeline
    // counts once (`distinctPipelines`) — three observations are not the three-in-a-row streak, so
    // the gate returns again. Without the collapse attempt 3 would close `failed`/`converged`.
    await retryStageCommand(harness.humanCommands, {
      taskId: taskOf(harness).task.id,
      userId: USER,
      stage: 'ci_gate' as Slug,
    });
    await harness.drain();
    expect(ciRows(harness)).toEqual([
      [1, 'returned', null],
      [2, 'returned', null],
      [3, 'returned', null],
    ]);
    const after = escalations(harness).map((entry) => entry.payload.reason);
    expect(after).toHaveLength(3);
    expect(after.some((reason) => reason.includes('three times in a row'))).toBe(false);
    expect(after).not.toContain(UNCHANGED_HEAD_REASON);
  });

  it('does not fire for a person’s hand-back at the gate with no completed Implementation in between: the gate returns', async () => {
    let red = false;
    const harness = harnessWith(() => pipelineOf(red ? ['test:unit'] : null));
    await harness.publish([ticketMatched()]);
    harness.script('implementation', FAILED_RUN);
    red = true;
    await harness.publish([pipelineFinished(taskOf(harness).task.id)]);
    expect(taskOf(harness).task.state).toBe('needs_human');
    expect(taskOf(harness).task.currentStage).toBe('implementation');

    // A person sends it straight back to the CI gate, which re-reads the same failed pipeline.
    await handBackAtCi(harness);

    expect(ciRows(harness)).toEqual([
      [1, 'returned', null],
      [2, 'returned', null],
    ]);
    expect(returnsFromCi(harness)).toHaveLength(2);
    expect(taskOf(harness).task.iterationCounters.ci_fix).toBe(2);
    expect(escalations(harness).map((entry) => entry.payload.reason)).not.toContain(
      UNCHANGED_HEAD_REASON,
    );
  });

  it('does not fire for the same head failing with other jobs: the gate returns', async () => {
    const of: { harness?: PipelineHarness } = {};
    // The first pipeline fails on test:unit; after the first Developer round, a re-run on the same
    // head fails on lint instead — new information a return may still use.
    const harness = harnessWith(() =>
      pipelineOf(
        (of.harness === undefined ? 0 : implementationRuns(of.harness)) <= 1
          ? ['test:unit']
          : ['lint'],
      ),
    );
    of.harness = harness;
    await harness.publish([ticketMatched()]);

    // Attempt 2 (lint after test:unit) returned; attempt 3 (lint again, nothing changed) is TD-040's.
    expect(ciRows(harness)).toEqual([
      [1, 'returned', null],
      [2, 'returned', null],
      [3, 'failed', 'converged'],
    ]);
    expect(taskOf(harness).task.iterationCounters.ci_fix).toBe(2);
    expect(escalations(harness)[0]?.payload.blocker_brief).toContain('as before (lint)');
  });

  it('returns once more after a hand-back out of its own escalation, then escalates after another unchanged Developer attempt', async () => {
    const harness = harnessWith(() => pipelineOf(['test:unit']));
    await harness.publish([ticketMatched()]);
    expect(ciRows(harness)).toEqual([
      [1, 'returned', null],
      [2, 'failed', 'converged'],
    ]);

    await handBackAtCi(harness);

    // Attempt 3 compares only with attempt 2, which was parked rather than returned: it returns.
    // The Developer's next attempt changes nothing again, so attempt 4 is TD-040's ending.
    expect(ciRows(harness)).toEqual([
      [1, 'returned', null],
      [2, 'failed', 'converged'],
      [3, 'returned', null],
      [4, 'failed', 'converged'],
    ]);
    expect(implementationRuns(harness)).toBe(3);
    expect(taskOf(harness).task.iterationCounters.ci_fix).toBe(2);
    expect(escalations(harness).map((entry) => entry.payload.reason)).toEqual([
      UNCHANGED_HEAD_REASON,
      UNCHANGED_HEAD_REASON,
    ]);
    expect(escalations(harness)[1]?.payload.blocker_brief).toContain(
      'The summary attempt 3 of implementation stored',
    );
  });
});

describe('unchangedHeadEscalation (TD-040 decisions 1 and 5)', () => {
  const previous = (overrides: Partial<PreviousCiAttempt> = {}): PreviousCiAttempt => ({
    attempt: 1,
    signature: SIGNATURE,
    state: 'returned',
    returnedTo: 'implementation' as Slug,
    completedTarget: { attempt: 2, notesSummary: 'nothing to push' },
    ...overrides,
  });

  it('fires when all three conditions hold', () => {
    expect(unchangedHeadEscalation(previous(), SIGNATURE)).toEqual({
      kind: 'escalate',
      reason: UNCHANGED_HEAD_REASON,
      blockerBrief: unchangedHeadBrief('bbbbbbbb', 'test:unit', 'implementation', {
        attempt: 2,
        notesSummary: 'nothing to push',
      }),
    });
  });

  it('does not fire when any one of them fails', () => {
    // (a) another signature: other jobs on the same head, or the same jobs on a new head.
    expect(unchangedHeadEscalation(previous(), `ci:failed:lint@${HEAD}`)).toBeNull();
    expect(unchangedHeadEscalation(previous(), `ci:failed:test:unit@${'c'.repeat(40)}`)).toBeNull();
    // (b) attempt n − 1 did not close as a return.
    expect(
      unchangedHeadEscalation(previous({ state: 'failed', returnedTo: null }), SIGNATURE),
    ).toBeNull();
    // (c) no attempt of the return's target completed in between.
    expect(unchangedHeadEscalation(previous({ completedTarget: null }), SIGNATURE)).toBeNull();
    // No attempt n − 1 at all.
    expect(unchangedHeadEscalation(null, SIGNATURE)).toBeNull();
    // A signature from before WP-60's round 3 names no head, so it says nothing about one.
    expect(
      unchangedHeadEscalation(
        previous({ signature: 'ci:failed:test:unit' }),
        'ci:failed:test:unit',
      ),
    ).toBeNull();
  });

  it('quotes a summary of exactly the bound whole, and cuts a longer one with the cut announced', () => {
    const exact = 'x'.repeat(UNCHANGED_HEAD_SUMMARY_CHARS);
    const whole = unchangedHeadBrief('bbbbbbbb', 'test:unit', 'implementation', {
      attempt: 2,
      notesSummary: exact,
    });
    expect(whole.endsWith(`\n${exact}`)).toBe(true);
    expect(whole).not.toContain('The platform cut this summary');

    const long = `${'y'.repeat(UNCHANGED_HEAD_SUMMARY_CHARS)}TAIL-NOT-QUOTED`;
    const cut = unchangedHeadBrief('bbbbbbbb', 'test:unit', 'implementation', {
      attempt: 2,
      notesSummary: long,
    });
    expect(cut).toContain(`\n${'y'.repeat(UNCHANGED_HEAD_SUMMARY_CHARS)}\n`);
    expect(cut).not.toContain('TAIL-NOT-QUOTED');
    expect(cut).toContain(
      `[The platform cut this summary at ${UNCHANGED_HEAD_SUMMARY_CHARS} of its ${long.length} characters.]`,
    );
  });

  it('says so when the Developer’s attempt left no notes', () => {
    for (const notesSummary of [null, '   ']) {
      const brief = unchangedHeadBrief('bbbbbbbb', 'test:unit', 'implementation', {
        attempt: 2,
        notesSummary,
      });
      expect(brief).toContain('CI failed on bbbbbbbb with the same jobs as before (test:unit)');
      expect(
        brief.endsWith('Attempt 2 of implementation left no implementation notes to quote.'),
      ).toBe(true);
    }
  });
});
