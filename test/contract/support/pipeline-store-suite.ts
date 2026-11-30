/**
 * The `PipelineStore` contract, run against the in-memory store and against PostgreSQL.
 *
 * The saga's unit tier runs on the in-memory store, so every claim it makes rests on the two being
 * interchangeable. This suite is what makes that true — and the cases are chosen for the places
 * they are *not* obviously interchangeable: a save that matches no row, a version counter that has
 * to keep counting across attempts, and the signature channel convergence detection reads, which
 * exists precisely because another writer was overwriting it.
 *
 * What it deliberately does **not** assert is transaction isolation. The in-memory store accepts a
 * `Transaction` handle and ignores it, which is its one kind divergence; the e2e tier is where a
 * rollback means anything.
 */
import type {
  PipelineStore,
  StoredBreakdownItem,
  StoredTask,
  Transaction,
} from '@platform/application';
import { claimRunOffer, INITIAL_TASK_VERSION, unroutedOfferForTest } from '@platform/application';
import type { Id, IsoDateTime, Slug, TaskDependencies, TaskReviewers } from '@platform/contracts';
import { FEATURE_TEMPLATE } from '@platform/domain';
import { beforeEach, describe, expect, it } from 'vitest';

export interface PipelineStoreHarness {
  readonly name: string;
  /** A store, a transaction handle to pass it, and the ids the fixtures should use. */
  create(): Promise<{
    readonly store: PipelineStore;
    readonly tx: Transaction;
    readonly projectId: Id;
    /** A user the store may reference: `answered_by_user_id` and `decided_by_user_id` are FKs. */
    readonly userId: Id;
    /**
     * Appends one **committed** event to a task's stream, in the order given (WP-56) — what
     * `tasks.takenOver` reads. PostgreSQL inserts into `events` inside the case's transaction; the
     * in-memory store is built over a list this appends to, as the pipeline harness builds it over
     * `MemoryEventing`'s log.
     */
    appendTaskEvent(event: TaskStreamEvent): Promise<void>;
    /** A second user, for the case that a command by somebody else is not the holder's (WP-44). */
    readonly otherUserId: Id;
    /**
     * Records one `human_actions` row — what `tasks.takenOver`'s activity rule reads (WP-44,
     * PROGRESS backlog 167). PostgreSQL inserts it in the case's transaction; the in-memory store is
     * built over a list this appends to.
     */
    recordHumanAction(input: {
      readonly taskId: Id;
      readonly userId: Id;
      readonly at: IsoDateTime;
    }): Promise<void>;
    /**
     * Records one executor audit row of a `transition_ticket` the platform made for a task (S-28.17,
     * TD-029 Amendment F.2) — what `tasks.platformTicketTransitionsSinceEntry` reads. Stamped
     * `offsetMs` from the store's own clock now (PostgreSQL's `clock_timestamp()`, the clock
     * `task_stages.entered_at` is written by), so the case orders it against a stage entry.
     */
    recordTicketTransition(input: {
      readonly taskId: Id;
      readonly to: string;
      readonly status: 'ok' | 'failed' | 'would_have' | 'replayed';
      readonly offsetMs: number;
    }): Promise<void>;
    cleanup(): Promise<void>;
  }>;
}

/**
 * One event on a task's stream, as the contract's take-over cases write it — or, with
 * `streamType: 'project'`, on the **project** stream named by `taskId` (WP-90's defect-trace cases).
 */
export interface TaskStreamEvent {
  readonly id: Id;
  readonly taskId: Id;
  /** Absent is `task`, the take-over cases' stream. */
  readonly streamType?: 'task' | 'project';
  readonly seq: number;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: IsoDateTime;
  /** A person as the event's actor; absent is the pipeline's system actor. */
  readonly actorUserId?: Id;
}

const TICKET = (key: string) => ({
  provider: 'fake-jira',
  key,
  url: `https://jira.example.test/browse/${key}`,
});

let counter = 0;
const nextId = (): Id => {
  counter += 1;
  return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}` as Id;
};

export const runPipelineStoreContract = (harness: PipelineStoreHarness): void => {
  describe(`PipelineStore contract — ${harness.name}`, () => {
    let store: PipelineStore;
    let tx: Transaction;
    let projectId: Id;
    let userId: Id;
    let appendTaskEvent: (event: TaskStreamEvent) => Promise<void>;
    let otherUserId: Id;
    let recordHumanAction: (input: {
      readonly taskId: Id;
      readonly userId: Id;
      readonly at: IsoDateTime;
    }) => Promise<void>;
    let recordTicketTransition: Awaited<
      ReturnType<PipelineStoreHarness['create']>
    >['recordTicketTransition'];

    const task = (
      overrides: Partial<StoredTask> = {},
      key = `ACME-${counter + 1}`,
    ): StoredTask => ({
      task: {
        id: nextId(),
        projectId,
        ticket: TICKET(key),
        template: 'feature',
        mode: 'normal',
        state: 'queued',
        currentStage: null,
        stageAttempts: {},
        iterationCounters: {},
        limits: {
          code_review: 3,
          business_review: 2,
          ci_fix: 3,
          human_rounds: 3,
          refinement_questions: 2,
          architecture_revisions: 2,
          rebase: 2,
          rebase_rechecks: 10,
          dependency_policy: 2,
        },
        sequence: 1,
      },
      template: FEATURE_TEMPLATE,
      pipelineDial: null,
      qaStage: false,
      priorityRank: 2,
      createdAt: '2026-06-01T09:00:00.000Z',
      branch: null,
      mr: null,
      workpad: null,
      costActualUsd: 0,
      estimateUsd: null,
      estimateBasis: null,
      estimateSamples: null,
      ticketSnapshot: null,
      ticketSnapshotAt: null,
      ticketSignalAt: null,
      reviewSubject: null,
      historySample: null,
      riskClasses: [],
      coverage: null,
      dependencies: null,
      requiredReviewers: null,
      reviewThreads: null,
      readyHeadSha: null,
      ciHeadSha: null,
      ciExcusedPaths: [],
      requestedByUserId: null,
      version: INITIAL_TASK_VERSION,
      ...overrides,
    });

    beforeEach(async () => {
      const context = await harness.create();
      store = context.store;
      tx = context.tx;
      projectId = context.projectId;
      userId = context.userId;
      appendTaskEvent = context.appendTaskEvent;
      otherUserId = context.otherUserId;
      recordHumanAction = context.recordHumanAction;
      recordTicketTransition = context.recordTicketTransition;
      return async () => {
        await context.cleanup();
      };
    });

    describe('tasks', () => {
      it('round-trips everything the interpreter reads back', async () => {
        const stored = task({
          branch: 'agentic/acme-1',
          mr: {
            provider: 'fake-git',
            project_path: 'acme/api',
            iid: 7,
            url: 'https://git.example.test/acme/api/-/merge_requests/7',
            branch: 'agentic/acme-1',
            head_sha: 'b'.repeat(40),
          },
          costActualUsd: 1.25,
          priorityRank: 1,
        });
        await store.tasks.insert(tx, stored);
        const loaded = await store.tasks.load(tx, stored.task.id);

        expect(loaded?.task).toMatchObject({
          id: stored.task.id,
          template: 'feature',
          state: 'queued',
          limits: stored.task.limits,
        });
        expect(loaded?.mr?.iid).toBe(7);
        expect(loaded?.branch).toBe('agentic/acme-1');
        expect(loaded?.costActualUsd).toBeCloseTo(1.25, 6);
        expect(loaded?.priorityRank).toBe(1);
        // The template snapshot is the task's own, not the shipped one it was copied from.
        expect(loaded?.template.stages.map((stage) => stage.id)).toEqual(
          FEATURE_TEMPLATE.stages.map((stage) => stage.id),
        );
      });

      it('round-trips the dial the insert froze, and a whole-row save never moves it (WP-62)', async () => {
        // `tasks.pipeline_dial` is written by the insert and by `refreezeSettings` (WP-106) only: every later compile of
        // this task reads the copy, so a save that carried the caller's value would let a dial
        // moved mid-task move the task after all.
        const dial = {
          level: 'assist',
          preset_version: 1,
          business_review: false,
          stop_after_stage: 'architecture',
        } as const;
        const stored = task({ pipelineDial: dial });
        await store.tasks.insert(tx, stored);
        const loaded = await store.tasks.load(tx, stored.task.id);
        expect(loaded?.pipelineDial).toEqual(dial);

        await store.tasks.save(tx, { ...(loaded as StoredTask), pipelineDial: null });
        expect((await store.tasks.load(tx, stored.task.id))?.pipelineDial).toEqual(dial);

        const none = task({}, 'ACME-NO-DIAL');
        await store.tasks.insert(tx, none);
        expect((await store.tasks.load(tx, none.task.id))?.pipelineDial).toBeNull();
      });

      /**
       * WP-177 (TD-029 decision 9, migration 0088): `tasks.qa_stage` is frozen by the insert and
       * written by nothing else — a lifecycle mapping changed mid-task must not reshape the task.
       */
      it('round-trips the qa_stage the insert froze, and a whole-row save never moves it (WP-177)', async () => {
        const stored = task({ qaStage: true }, 'ACME-QA');
        await store.tasks.insert(tx, stored);
        const loaded = await store.tasks.load(tx, stored.task.id);
        expect(loaded?.qaStage).toBe(true);
        await store.tasks.save(tx, { ...(loaded as StoredTask), qaStage: false });
        expect((await store.tasks.load(tx, stored.task.id))?.qaStage).toBe(true);

        const none = task({}, 'ACME-NO-QA');
        await store.tasks.insert(tx, none);
        expect((await store.tasks.load(tx, none.task.id))?.qaStage).toBe(false);
      });

      /**
       * WP-177 (TD-029 decision 5, migration 0088): `tasks.ticket_claim` has one writer,
       * `saveTicketClaim`, which writes the whole record and nothing else; the insert and `save`
       * never touch it, and a record the published shape refuses is refused at the write.
       */
      it('writes the ticket claim narrowly, round-trips it, and never by the insert or save (WP-177)', async () => {
        const stored = task({}, 'ACME-CLAIM');
        await store.tasks.insert(tx, stored);
        expect(await store.tasks.ticketClaim(tx, stored.task.id)).toBeNull();

        const claim = {
          account_id: 'agentic-bot',
          claimed_at: '2026-06-01T09:00:00.000Z' as IsoDateTime,
          status: 'confirmed' as const,
          in_progress_written: true,
          stale: false,
          released_at: null,
          release_cause: null,
        };
        await store.tasks.saveTicketClaim(tx, stored.task.id, claim);
        expect(await store.tasks.ticketClaim(tx, stored.task.id)).toEqual(claim);

        // A whole-row save over a snapshot read before the claim does not put `null` back.
        const loaded = (await store.tasks.load(tx, stored.task.id)) as StoredTask;
        await store.tasks.save(tx, { ...loaded, branch: 'agentic/acme-claim' });
        expect(await store.tasks.ticketClaim(tx, stored.task.id)).toEqual(claim);

        const released = {
          ...claim,
          stale: true,
          released_at: '2026-06-01T10:00:00.000Z' as IsoDateTime,
          release_cause: 'rework' as const,
        };
        await store.tasks.saveTicketClaim(tx, stored.task.id, released);
        expect(await store.tasks.ticketClaim(tx, stored.task.id)).toEqual(released);

        await expect(
          store.tasks.saveTicketClaim(tx, stored.task.id, {
            ...claim,
            status: 'pending' as never,
          }),
        ).rejects.toThrow();
        expect(await store.tasks.ticketClaim(tx, stored.task.id)).toEqual(released);
        await expect(store.tasks.saveTicketClaim(tx, nextId(), claim)).rejects.toThrow();
        await expect(store.tasks.ticketClaim(tx, nextId())).rejects.toThrow();
      });

      /**
       * S-26.1 (migration 0104, TD-031's 2026-11-06 amendment item 1): the four ownership columns
       * have one writer, `saveOwner`, a compare-and-set on the owner **and** the stored assignee
       * the decision was made over; the insert and `save` never touch them. `unownedLiveByAssignee`
       * is what a newly linked identity adopts (the hook S-26.6 calls).
       */
      it('writes the owner narrowly, as a compare-and-set, and never by the insert or save (S-26.1)', async () => {
        const stored = task({}, 'ACME-OWNER');
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        const unowned = {
          ownerUserId: null,
          ownerSource: null,
          ownerChangedAt: null,
          ticketAssignee: null,
        };
        expect(await store.tasks.ownership(tx, id)).toEqual(unowned);

        const identity = { provider: 'fake-jira', externalId: `acct-${id}` };
        const assignee = {
          provider: identity.provider,
          external_id: identity.externalId,
          display_name: 'Dev Example',
          platform: false,
        };
        const owned = {
          ownerUserId: userId,
          ownerSource: 'tracker' as const,
          ownerChangedAt: '2026-06-01T09:00:00.000Z' as IsoDateTime,
          ticketAssignee: assignee,
        };
        expect(
          await store.tasks.saveOwner(tx, id, {
            expected: { ownerUserId: null, ticketAssignee: null },
            next: owned,
          }),
        ).toBe(true);
        expect(await store.tasks.ownership(tx, id)).toEqual(owned);

        // A decision made over a stale owner, or over a stale assignee, writes nothing.
        expect(
          await store.tasks.saveOwner(tx, id, {
            expected: { ownerUserId: null, ticketAssignee: assignee },
            next: { ...owned, ownerUserId: otherUserId },
          }),
        ).toBe(false);
        expect(
          await store.tasks.saveOwner(tx, id, {
            expected: { ownerUserId: userId, ticketAssignee: null },
            next: { ...owned, ownerUserId: otherUserId },
          }),
        ).toBe(false);
        expect(await store.tasks.ownership(tx, id)).toEqual(owned);

        // A whole-row save over a snapshot read before it does not put the old owner back.
        const loaded = (await store.tasks.load(tx, id)) as StoredTask;
        await store.tasks.save(tx, { ...loaded, branch: 'agentic/acme-owner' });
        expect(await store.tasks.ownership(tx, id)).toEqual(owned);

        // Owned: nothing to adopt. Released (the assignee kept): adoptable.
        expect(await store.tasks.unownedLiveByAssignee(tx, identity)).toEqual([]);
        const released = {
          ...owned,
          ownerUserId: null,
          ownerSource: 'platform' as const,
          ownerChangedAt: '2026-06-01T10:00:00.000Z' as IsoDateTime,
        };
        expect(
          await store.tasks.saveOwner(tx, id, {
            expected: { ownerUserId: userId, ticketAssignee: assignee },
            next: released,
          }),
        ).toBe(true);
        expect(await store.tasks.ownership(tx, id)).toEqual(released);
        expect(await store.tasks.unownedLiveByAssignee(tx, identity)).toEqual([
          { taskId: id, projectId },
        ]);
        expect(
          await store.tasks.unownedLiveByAssignee(tx, { ...identity, provider: 'gitlab' }),
        ).toEqual([]);

        // An assignee the published shape refuses is refused at the write.
        await expect(
          store.tasks.saveOwner(tx, id, {
            expected: { ownerUserId: null, ticketAssignee: assignee },
            next: { ...released, ticketAssignee: { ...assignee, platform: 'yes' as never } },
          }),
        ).rejects.toThrow();
        await expect(store.tasks.ownership(tx, nextId())).rejects.toThrow();
        await expect(
          store.tasks.saveOwner(tx, nextId(), {
            expected: { ownerUserId: null, ticketAssignee: null },
            next: unowned,
          }),
        ).rejects.toThrow();
      });

      /**
       * BACKLOG 1510/1511 (migration 0110): the owner backfill's query, its claim and its settle.
       * Due is live, `normal`, no stored assignee, unsettled, under the cap, past its retry time and
       * created before `olderThan`; the claim is a compare-and-set on the count, the settle writes
       * only while unsettled. The PostgreSQL store sets `created_at` itself and the in-memory one keeps
       * the fixture's, so `olderThan` is far on either side of both; and other suites' rows may
       * share the database, so only this case's own tasks are compared.
       */
      it('finds the tasks owed an owner-backfill read, claims each attempt once and settles once (BACKLOG 1510, 1511)', async () => {
        const due = task({}, 'ACME-BACKFILL-1');
        const dueToo = task({}, 'ACME-BACKFILL-2');
        const assigned = task({}, 'ACME-BACKFILL-3');
        const finished = task({}, 'ACME-BACKFILL-4');
        const shadowBase = task({}, 'ACME-BACKFILL-5');
        const shadow: StoredTask = { ...shadowBase, task: { ...shadowBase.task, mode: 'shadow' } };
        for (const stored of [due, dueToo, assigned, finished, shadow]) {
          await store.tasks.insert(tx, stored);
        }
        const mine = new Set([due, dueToo, assigned, finished, shadow].map((s) => s.task.id));
        expect(
          await store.tasks.saveOwner(tx, assigned.task.id, {
            expected: { ownerUserId: null, ticketAssignee: null },
            next: {
              ownerUserId: null,
              ownerSource: null,
              ownerChangedAt: null,
              ticketAssignee: {
                provider: 'fake-jira',
                external_id: 'acct-someone',
                display_name: 'Someone Example',
                platform: false,
              },
            },
          }),
        ).toBe(true);
        const loadedFinished = (await store.tasks.load(tx, finished.task.id)) as StoredTask;
        await store.tasks.save(tx, {
          ...loadedFinished,
          task: { ...loadedFinished.task, state: 'cancelled' },
        });

        const future = '2999-01-01T00:00:00.000Z' as IsoDateTime;
        const now = '2026-06-02T09:00:00.000Z' as IsoDateTime;
        const owed = async (olderThan: IsoDateTime, at: IsoDateTime = now, limit = 10_000) =>
          (await store.tasks.ownerBackfillDue(tx, { olderThan, now: at, maxAttempts: 3, limit }))
            .filter((row) => mine.has(row.taskId))
            .map((row) => ({ taskId: row.taskId, attempts: row.attempts }));
        // Inserted and touched in the same order and instant: the order is by id in both stores.
        expect(await owed(future)).toEqual(
          [due, dueToo]
            .map((stored) => ({ taskId: stored.task.id, attempts: 0 }))
            .sort((a, b) => a.taskId.localeCompare(b.taskId)),
        );
        // Created after `olderThan`: not yet.
        expect(await owed('2000-01-01T00:00:00.000Z' as IsoDateTime)).toEqual([]);

        // A claim is a compare-and-set on the count: the second claim of the same attempt loses.
        const retryAt = '2026-06-02T09:15:00.000Z' as IsoDateTime;
        const claim = (expectedAttempts: number, at: IsoDateTime = now) =>
          store.tasks.claimOwnerBackfillAttempt(tx, due.task.id, {
            now: at,
            expectedAttempts,
            retryAt,
          });
        expect(await claim(0)).toBe(1);
        expect(await claim(0)).toBeNull();
        // Before its retry time the task is not due and cannot be claimed; at it, it is both.
        expect(await owed(future)).toEqual([{ taskId: dueToo.task.id, attempts: 0 }]);
        expect(await claim(1)).toBeNull();
        expect(await owed(future, retryAt)).toContainEqual({ taskId: due.task.id, attempts: 1 });
        expect(await claim(1, retryAt)).toBe(2);
        // At the cap it is never due again.
        expect(
          (
            await store.tasks.ownerBackfillDue(tx, {
              olderThan: future,
              now: future,
              maxAttempts: 2,
              limit: 10_000,
            })
          ).map((row) => row.taskId),
        ).not.toContain(due.task.id);
        expect(
          await store.tasks.claimOwnerBackfillAttempt(tx, nextId(), {
            now,
            expectedAttempts: 0,
            retryAt,
          }),
        ).toBeNull();

        // Settled: never due, never claimed, settled once.
        expect(await store.tasks.settleOwnerBackfill(tx, dueToo.task.id, now)).toBe(true);
        expect(await store.tasks.settleOwnerBackfill(tx, dueToo.task.id, now)).toBe(false);
        expect(await owed(future, future)).toEqual([{ taskId: due.task.id, attempts: 2 }]);
        expect(
          await store.tasks.claimOwnerBackfillAttempt(tx, dueToo.task.id, {
            now: future,
            expectedAttempts: 0,
            retryAt,
          }),
        ).toBeNull();
        expect(await store.tasks.settleOwnerBackfill(tx, nextId(), now)).toBe(false);
        // The columns are not the aggregate's: a whole-row save over an older snapshot keeps them.
        const loadedToo = (await store.tasks.load(tx, dueToo.task.id)) as StoredTask;
        await store.tasks.save(tx, { ...loadedToo, branch: 'agentic/acme-backfill-2' });
        expect(await owed(future, future)).toEqual([{ taskId: due.task.id, attempts: 2 }]);
      });

      it('finds the live tasks the ticket-status sweep has not read, claims each once, and stops at its own first record (S-28.5)', async () => {
        const first = task({}, 'ACME-SWEEP-1');
        const second = task({}, 'ACME-SWEEP-2');
        const third = task({}, 'ACME-SWEEP-3');
        const finishedBase = task({}, 'ACME-SWEEP-4');
        for (const stored of [first, second, third, finishedBase]) {
          await store.tasks.insert(tx, stored);
        }
        const loadedFinished = (await store.tasks.load(tx, finishedBase.task.id)) as StoredTask;
        await store.tasks.save(tx, {
          ...loadedFinished,
          task: { ...loadedFinished.task, state: 'cancelled' },
        });
        const mine = new Set([first, second, third, finishedBase].map((s) => s.task.id));
        const future = '2999-01-01T00:00:00.000Z' as IsoDateTime;
        const early = '2026-06-01T00:00:00.000Z' as IsoDateTime;
        const revision = '2998-01-01T00:00:00.000Z' as IsoDateTime;
        const due = async (revisionAt: IsoDateTime = revision) =>
          (
            await store.tasks.ticketStatusSweepDue(tx, {
              olderThan: future,
              limit: 10_000,
              revisionAt,
            })
          )
            .map((row) => row.taskId)
            .filter((id) => mine.has(id))
            .sort();
        expect(await due()).toEqual([first, second, third].map((s) => s.task.id).sort());
        // Claimed once per revision: the second claim loses, and the task is not due again in it.
        expect(await store.tasks.claimTicketStatusSweep(tx, first.task.id, early, revision)).toBe(
          true,
        );
        expect(await store.tasks.claimTicketStatusSweep(tx, first.task.id, early, revision)).toBe(
          false,
        );
        expect(await due()).toEqual([second, third].map((s) => s.task.id).sort());
        // S-28.11: a later revision re-judges a task an earlier one recorded, once.
        const next = '2998-06-01T00:00:00.000Z' as IsoDateTime;
        expect(await due(next)).toEqual([first, second, third].map((s) => s.task.id).sort());
        expect(await store.tasks.claimTicketStatusSweep(tx, first.task.id, early, next)).toBe(true);
        expect(await due(next)).toEqual([second, third].map((s) => s.task.id).sort());
        // A revision before every task's creation sweeps none of them.
        expect(await due('2000-01-01T00:00:00.000Z' as IsoDateTime)).toEqual([]);
      });

      /**
       * S-28.13 (M28 ruling R3b (3)): a task at Ready with no merge check is due once; a check
       * that read "not mergeable" is due again after its claim goes stale; a mergeable one never.
       */
      it('finds the tasks at Ready whose merge check is due, claims each once, and records the read (S-28.13)', async () => {
        const mr = (iid: number) => ({
          provider: 'fake-git',
          project_path: 'acme/api',
          iid,
          url: `https://git.example.test/acme/api/-/merge_requests/${iid}`,
          branch: `agentic/acme-${iid}`,
          head_sha: 'b'.repeat(40),
        });
        const ready = async (stored: StoredTask) => {
          await store.tasks.insert(tx, stored);
          const loaded = (await store.tasks.load(tx, stored.task.id)) as StoredTask;
          await store.tasks.save(tx, {
            ...loaded,
            task: {
              ...loaded.task,
              state: 'ready_for_merge',
              currentStage: 'ready_for_merge' as Slug,
            },
          });
        };
        const waiting = task({ mr: mr(31) }, 'ACME-MERGE-1');
        const clean = task({ mr: mr(32) }, 'ACME-MERGE-2');
        const queued = task({ mr: mr(33) }, 'ACME-MERGE-3');
        await ready(waiting);
        await ready(clean);
        await store.tasks.insert(tx, queued);
        const mine = new Set([waiting, clean, queued].map((s) => s.task.id));
        const at = '2026-06-02T09:00:00.000Z' as IsoDateTime;
        const due = async (staleBefore: IsoDateTime) =>
          (await store.tasks.readyMergeCheckDue(tx, { staleBefore, limit: 10_000 }))
            .map((row) => row.taskId)
            .filter((id) => mine.has(id))
            .sort();
        expect(await due(at)).toEqual([waiting, clean].map((s) => s.task.id).sort());
        expect(await store.tasks.readyMergeCheckOf(tx, waiting.task.id)).toBeNull();
        // Claimed once: the second claim within the window loses.
        expect(await store.tasks.claimReadyMergeCheck(tx, waiting.task.id, at, at)).toBe(true);
        expect(await store.tasks.claimReadyMergeCheck(tx, waiting.task.id, at, at)).toBe(false);
        expect(await store.tasks.readyMergeCheckOf(tx, waiting.task.id)).toBeNull();
        const blocked = {
          checkedAt: at,
          mergeable: false,
          reason: 'unresolved_threads' as const,
          providerStatus: 'discussions_not_resolved',
          unresolvedThreads: 2,
        };
        await store.tasks.recordReadyMergeCheck(tx, waiting.task.id, blocked);
        await store.tasks.recordReadyMergeCheck(tx, clean.task.id, {
          checkedAt: at,
          mergeable: true,
          reason: null,
          providerStatus: null,
          unresolvedThreads: null,
        });
        expect(await store.tasks.readyMergeCheckOf(tx, waiting.task.id)).toEqual(blocked);
        // Neither is due inside the window; the blocked one is due again after it, the clean never.
        expect(await due(at)).toEqual([]);
        const later = '2026-06-02T09:10:00.000Z' as IsoDateTime;
        expect(await due(later)).toEqual([waiting.task.id]);
        expect(await store.tasks.claimReadyMergeCheck(tx, clean.task.id, later, later)).toBe(false);
        expect(await store.tasks.claimReadyMergeCheck(tx, waiting.task.id, later, later)).toBe(
          true,
        );
        expect(await due(later)).toEqual([]);
      });

      /**
       * S-28.18 (BACKLOG 1616): a task that passed QA with no reviewed head but a head CI passed is
       * due again although its check read mergeable — the check records the head once — and is not
       * once a head is recorded; a task without `qa_stage`, or with no CI head, is never due for it.
       */
      it('finds a task that passed QA with no reviewed head until one is recorded (S-28.18)', async () => {
        const ready = async (
          stored: StoredTask,
          ciHead: string | null,
          excusedPaths: readonly string[] = [],
        ) => {
          await store.tasks.insert(tx, stored);
          const loaded = (await store.tasks.load(tx, stored.task.id)) as StoredTask;
          await store.tasks.save(tx, {
            ...loaded,
            task: {
              ...loaded.task,
              state: 'ready_for_merge',
              currentStage: 'ready_for_merge' as Slug,
            },
          });
          await store.tasks.saveCiSettlement(tx, stored.task.id, {
            headSha: ciHead,
            excusedPaths: [...excusedPaths],
          });
          await store.tasks.recordReadyMergeCheck(tx, stored.task.id, {
            checkedAt: '2026-06-02T09:00:00.000Z' as IsoDateTime,
            mergeable: true,
            reason: null,
            providerStatus: null,
            unresolvedThreads: null,
          });
        };
        const mr = (iid: number) => ({
          provider: 'fake-git',
          project_path: 'acme/api',
          iid,
          url: `https://git.example.test/acme/api/-/merge_requests/${iid}`,
          branch: `agentic/acme-${iid}`,
          head_sha: 'b'.repeat(40),
        });
        const passedQa = task({ mr: mr(51), qaStage: true }, 'ACME-QA-1');
        const noQa = task({ mr: mr(52) }, 'ACME-QA-2');
        const noCi = task({ mr: mr(53), qaStage: true }, 'ACME-QA-3');
        const excused = task({ mr: mr(54), qaStage: true }, 'ACME-QA-4');
        await ready(passedQa, 'b'.repeat(40));
        await ready(noQa, 'b'.repeat(40));
        await ready(noCi, null);
        // A path CI excused needs the review's confirmation, which the row cannot read: not due.
        await ready(excused, 'b'.repeat(40), ['.gitlab-ci.yml']);
        const mine = new Set([passedQa, noQa, noCi, excused].map((s) => s.task.id));
        const later = '2026-06-02T09:10:00.000Z' as IsoDateTime;
        const due = async () =>
          (await store.tasks.readyMergeCheckDue(tx, { staleBefore: later, limit: 10_000 }))
            .map((row) => row.taskId)
            .filter((id) => mine.has(id));
        expect(await due()).toEqual([passedQa.task.id]);
        // The recovery's write is conditional in the statement: it never replaces a recorded head.
        expect(
          await store.tasks.saveReadyHead(tx, passedQa.task.id, 'b'.repeat(40), {
            onlyIfUnset: true,
          }),
        ).toBe(true);
        expect(
          await store.tasks.saveReadyHead(tx, passedQa.task.id, 'c'.repeat(40), {
            onlyIfUnset: true,
          }),
        ).toBe(false);
        expect((await store.tasks.load(tx, passedQa.task.id))?.readyHeadSha).toBe('b'.repeat(40));
        expect(await due()).toEqual([]);
      });

      /**
       * S-28.15 (TD-038 decisions 5–6, amendment A): one decisive attempt per task and head; a
       * rebase row settles once; signal passes count only on a `merged` row; and a task the
       * platform merges with no decisive attempt for its reviewed head is due again.
       */
      it('records one merge attempt per head, settles a rebase once, counts signal passes, and re-asks a platform merge that waited (S-28.15)', async () => {
        const head = 'b'.repeat(40);
        const stored = task(
          {
            mr: {
              provider: 'fake-git',
              project_path: 'acme/api',
              iid: 41,
              url: 'https://git.example.test/acme/api/-/merge_requests/41',
              branch: 'agentic/acme-41',
              head_sha: head,
            },
          },
          'ACME-MERGE-41',
        );
        await store.tasks.insert(tx, stored);
        const loaded = (await store.tasks.load(tx, stored.task.id)) as StoredTask;
        await store.tasks.save(tx, {
          ...loaded,
          task: {
            ...loaded.task,
            state: 'ready_for_merge',
            currentStage: 'ready_for_merge' as Slug,
          },
        });
        await store.tasks.saveReadyHead(tx, stored.task.id, head);
        const at = '2026-06-02T09:00:00.000Z' as IsoDateTime;
        const later = '2026-06-02T09:20:00.000Z' as IsoDateTime;
        const due = async (staleBefore: IsoDateTime) =>
          (await store.tasks.readyMergeCheckDue(tx, { staleBefore, limit: 10_000 }))
            .map((row) => row.taskId)
            .includes(stored.task.id);
        // Mergeable, claimed: not due — until the platform is the one merging with no attempt.
        expect(await store.tasks.claimReadyMergeCheck(tx, stored.task.id, at, at)).toBe(true);
        await store.tasks.recordReadyMergeCheck(tx, stored.task.id, {
          checkedAt: at,
          mergeable: true,
          reason: null,
          providerStatus: null,
          unresolvedThreads: null,
        });
        await store.tasks.recordMergeDecision(tx, stored.task.id, {
          mergeBy: 'person',
          wait: null,
        });
        expect(await due(later)).toBe(false);
        await store.tasks.recordMergeDecision(tx, stored.task.id, {
          mergeBy: 'platform',
          wait: 'person_words',
        });
        expect(await due(later)).toBe(true);
        expect(await store.tasks.claimReadyMergeCheck(tx, stored.task.id, later, later)).toBe(true);
        const attempt = {
          taskId: stored.task.id,
          headSha: head,
          outcome: 'rebased' as const,
          providerStatus: null,
          mergeCommitSha: null,
          planDecision: 'not_required' as const,
          planApprovalId: null,
          changeDigest: 'a'.repeat(64),
          commitCount: 2,
          rebasedTo: null,
          attemptedAt: at,
          signalPasses: 0,
        };
        expect(await store.tasks.recordMerge(tx, attempt)).toBe(true);
        // One row per (task, head, kind): a second rebase row for the head is refused; a merge row
        // for it would be its own kind (a head may carry a settled rebase and then its merge).
        expect(await store.tasks.recordMerge(tx, { ...attempt, outcome: 'rebase_refused' })).toBe(
          false,
        );
        expect((await store.tasks.mergeFor(tx, stored.task.id, head))?.outcome).toBe('rebased');
        // A rebase in flight is not decisive: still due.
        expect(await due('2026-06-02T09:40:00.000Z' as IsoDateTime)).toBe(true);
        expect(
          await store.tasks.settleRebase(tx, stored.task.id, head, {
            outcome: 'rebase_changed',
            providerStatus: 'digest_changed',
            rebasedTo: 'c'.repeat(40),
          }),
        ).toBe(true);
        expect(
          await store.tasks.settleRebase(tx, stored.task.id, head, {
            outcome: 'rebase_conflict',
            providerStatus: null,
            rebasedTo: null,
          }),
        ).toBe(false);
        expect(await store.tasks.mergeFor(tx, stored.task.id, head)).toMatchObject({
          outcome: 'rebase_changed',
          providerStatus: 'digest_changed',
          rebasedTo: 'c'.repeat(40),
          changeDigest: 'a'.repeat(64),
          commitCount: 2,
        });
        expect(await store.tasks.countMergeSignalPass(tx, stored.task.id, head)).toBe(0);
        const merged = 'e'.repeat(40);
        await store.tasks.recordMerge(tx, {
          ...attempt,
          headSha: merged,
          outcome: 'merged',
          mergeCommitSha: 'd'.repeat(40),
          changeDigest: null,
          commitCount: null,
          attemptedAt: later,
        });
        expect(await store.tasks.countMergeSignalPass(tx, stored.task.id, merged)).toBe(1);
        expect(await store.tasks.countMergeSignalPass(tx, stored.task.id, merged)).toBe(2);
        expect((await store.tasks.latestMerge(tx, stored.task.id))?.headSha).toBe(merged);
        expect((await store.tasks.mergesOf(tx, stored.task.id)).map((m) => m.headSha)).toEqual([
          merged,
          head,
        ]);
      });

      it('records the status a reverse-sync stop acted on, and replaces it (S-28.5 review)', async () => {
        const stored = task({}, 'ACME-STOP-1');
        await store.tasks.insert(tx, stored);
        const at = '2026-06-02T09:00:00.000Z' as IsoDateTime;
        expect(await store.tasks.ticketStatusStopOf(tx, stored.task.id)).toBeNull();
        await store.tasks.recordTicketStatusStop(tx, stored.task.id, 'Released', at);
        expect(await store.tasks.ticketStatusStopOf(tx, stored.task.id)).toBe('Released');
        await store.tasks.recordTicketStatusStop(tx, stored.task.id, 'Review', at);
        expect(await store.tasks.ticketStatusStopOf(tx, stored.task.id)).toBe('Review');
      });

      /**
       * WP-79: the insert names `requested_by_user_id`. Until then the PostgreSQL statement did not,
       * so WP-67's three writers (discovery, a shadow batch, a bootstrap's chunk tasks) wrote the
       * requester only in the in-memory store — a fake kinder than the database (standing rule 1),
       * and nothing here asked.
       */
      it('round-trips the requester the creating site named, and null when it named nobody', async () => {
        const asked = task({ requestedByUserId: userId }, 'ACME-REQUESTED');
        await store.tasks.insert(tx, asked);
        expect((await store.tasks.load(tx, asked.task.id))?.requestedByUserId).toBe(userId);
        const nobody = task({}, 'ACME-NOBODY');
        await store.tasks.insert(tx, nobody);
        expect((await store.tasks.load(tx, nobody.task.id))?.requestedByUserId).toBeNull();
      });

      it('fills a missing requester and never overwrites one (WP-79, saveRequester)', async () => {
        const unnamed = task({}, 'ACME-FILL');
        await store.tasks.insert(tx, unnamed);
        await expect(store.tasks.saveRequester(tx, unnamed.task.id, userId)).resolves.toBe(true);
        expect((await store.tasks.load(tx, unnamed.task.id))?.requestedByUserId).toBe(userId);
        // A second fill, by somebody else, moves nothing.
        await expect(store.tasks.saveRequester(tx, unnamed.task.id, otherUserId)).resolves.toBe(
          false,
        );
        expect((await store.tasks.load(tx, unnamed.task.id))?.requestedByUserId).toBe(userId);
        // …and a requester the insert wrote is kept the same way.
        const named = task({ requestedByUserId: otherUserId }, 'ACME-KEEP');
        await store.tasks.insert(tx, named);
        await expect(store.tasks.saveRequester(tx, named.task.id, userId)).resolves.toBe(false);
        expect((await store.tasks.load(tx, named.task.id))?.requestedByUserId).toBe(otherUserId);
        await expect(store.tasks.saveRequester(tx, nextId(), userId)).rejects.toThrow();
      });

      it('writes the ready head narrowly: never by the insert, never by save (WP-79)', async () => {
        const HEAD = 'b'.repeat(40);
        const stored = task({ readyHeadSha: 'f'.repeat(40) }, 'ACME-READY-HEAD');
        await store.tasks.insert(tx, stored);
        // A row is born with none, whatever the caller's snapshot carried.
        expect((await store.tasks.load(tx, stored.task.id))?.readyHeadSha).toBeNull();
        await store.tasks.saveReadyHead(tx, stored.task.id, HEAD);
        const loaded = await store.tasks.load(tx, stored.task.id);
        expect(loaded?.readyHeadSha).toBe(HEAD);
        // No version bump: `save` does not name the column, so a snapshot read before it still saves.
        expect(loaded?.version).toBe(stored.version);
        // …and a whole-row save carrying another value does not move it.
        await store.tasks.save(tx, { ...stored, readyHeadSha: 'e'.repeat(40) });
        expect((await store.tasks.load(tx, stored.task.id))?.readyHeadSha).toBe(HEAD);
        await store.tasks.saveReadyHead(tx, stored.task.id, null);
        expect((await store.tasks.load(tx, stored.task.id))?.readyHeadSha).toBeNull();
        await expect(store.tasks.saveReadyHead(tx, nextId(), HEAD)).rejects.toThrow();
      });

      it('writes the CI settlement narrowly: its head and its excused paths together, never by the insert or save (WP-102)', async () => {
        const HEAD = 'c'.repeat(40);
        const stored = task(
          { ciHeadSha: 'f'.repeat(40), ciExcusedPaths: ['src/planted.test.ts'] },
          'ACME-CI-SETTLEMENT',
        );
        await store.tasks.insert(tx, stored);
        // A row is born with neither, whatever the caller's snapshot carried.
        const born = await store.tasks.load(tx, stored.task.id);
        expect(born?.ciHeadSha).toBeNull();
        expect(born?.ciExcusedPaths).toEqual([]);
        await store.tasks.saveCiSettlement(tx, stored.task.id, {
          headSha: HEAD,
          excusedPaths: ['src/legacy.test.ts', 'src/a.spec.ts'],
        });
        const loaded = await store.tasks.load(tx, stored.task.id);
        expect(loaded?.ciHeadSha).toBe(HEAD);
        expect(loaded?.ciExcusedPaths).toEqual(['src/legacy.test.ts', 'src/a.spec.ts']);
        // No version bump: `save` names neither column…
        expect(loaded?.version).toBe(stored.version);
        // …so a whole-row save carrying other values moves neither.
        await store.tasks.save(tx, { ...stored, ciHeadSha: null, ciExcusedPaths: [] });
        const saved = await store.tasks.load(tx, stored.task.id);
        expect(saved?.ciHeadSha).toBe(HEAD);
        expect(saved?.ciExcusedPaths).toEqual(['src/legacy.test.ts', 'src/a.spec.ts']);
        // The next settlement replaces both — a list never outlives the settlement that wrote it.
        await store.tasks.saveCiSettlement(tx, stored.task.id, { headSha: null, excusedPaths: [] });
        const cleared = await store.tasks.load(tx, stored.task.id);
        expect(cleared?.ciHeadSha).toBeNull();
        expect(cleared?.ciExcusedPaths).toEqual([]);
        await expect(
          store.tasks.saveCiSettlement(tx, nextId(), { headSha: HEAD, excusedPaths: [] }),
        ).rejects.toThrow();
      });

      it('re-takes a refused configuration’s frozen limits and dial narrowly, and clears the mark (WP-106)', async () => {
        const stored = task(
          {
            settingsRefreezePending: true,
            refreezeRouting: { issueType: 'Spike', canCreateTickets: false },
          },
          'ACME-REFREEZE',
        );
        await store.tasks.insert(tx, stored);
        const born = await store.tasks.load(tx, stored.task.id);
        expect(born?.settingsRefreezePending).toBe(true);
        expect(born?.refreezeRouting).toEqual({ issueType: 'Spike', canCreateTickets: false });
        const dial = {
          level: 'supervised',
          preset_version: 1,
          business_review: true,
          stop_after_stage: null,
        } as const;
        const limits = { ...stored.task.limits, code_review: 1, human_rounds: 1 };
        const spike = { ...stored.template, stages: stored.template.stages.slice(0, 1) };
        await store.tasks.refreezeSettings(tx, stored.task.id, {
          limits,
          pipelineDial: dial,
          templateId: 'spike',
          template: spike,
        });
        const loaded = await store.tasks.load(tx, stored.task.id);
        expect(loaded?.settingsRefreezePending).toBe(false);
        expect(loaded?.refreezeRouting ?? null).toBeNull();
        expect(loaded?.task.template).toBe('spike');
        expect(loaded?.template).toEqual(spike);
        expect(loaded?.task.limits).toEqual(limits);
        expect(loaded?.pipelineDial).toEqual(dial);
        // No version bump, and a whole-row save carrying the old values moves none of the three.
        expect(loaded?.version).toBe(stored.version);
        await store.tasks.save(tx, { ...stored, settingsRefreezePending: true });
        const saved = await store.tasks.load(tx, stored.task.id);
        expect(saved?.settingsRefreezePending).toBe(false);
        expect(saved?.pipelineDial).toEqual(dial);
        // A task created from a readable configuration is born unmarked.
        const plain = task({}, 'ACME-PLAIN');
        await store.tasks.insert(tx, plain);
        expect((await store.tasks.load(tx, plain.task.id))?.settingsRefreezePending).toBe(false);
        await expect(
          store.tasks.refreezeSettings(tx, nextId(), {
            limits,
            pipelineDial: null,
            templateId: 'feature',
            template: stored.template,
          }),
        ).rejects.toThrow();
      });

      it('saves the state, the stage, the attempts and the counters', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await store.tasks.save(tx, {
          ...stored,
          task: {
            ...stored.task,
            state: 'active',
            currentStage: 'implementation',
            stageAttempts: { refinement: 1, implementation: 2 },
            iterationCounters: { ci_fix: 1 },
          },
        });
        const loaded = await store.tasks.load(tx, stored.task.id);
        expect(loaded?.task.state).toBe('active');
        expect(loaded?.task.currentStage).toBe('implementation');
        expect(loaded?.task.stageAttempts).toEqual({ refinement: 1, implementation: 2 });
        expect(loaded?.task.iterationCounters).toEqual({ ci_fix: 1 });
      });

      it('adds a run’s spend without touching anything else', async () => {
        // `cost_actual` left `save`'s column list at WP-31: the ask executor adds to it from a
        // process that runs beside the stage executor, so it is an **increment** the store performs
        // rather than a value a caller computed from a snapshot it read earlier. Two calls, so the
        // second is asserted to add rather than to replace — which is the whole difference.
        const stored = task();
        await store.tasks.insert(tx, stored);
        await store.tasks.addSpend(tx, stored.task.id, 0.4);
        await store.tasks.addSpend(tx, stored.task.id, 3.1);
        const loaded = await store.tasks.load(tx, stored.task.id);
        expect(loaded?.costActualUsd).toBeCloseTo(3.5, 6);
        // …and nothing else moved: the state is the one `insert` wrote.
        expect(loaded?.task.state).toBe(stored.task.state);
        expect(loaded?.task.currentStage).toBe(stored.task.currentStage);
      });

      /**
       * WP-131 review round 1: a task's own cap — absent until a maintainer raises it, only ever
       * raised, compared against the default while there is no override, and never touched by
       * `save` (the version is not moved and a whole-row write leaves it standing).
       */
      it('raises a task’s own cap, refuses a figure not above the one in force, and keeps it through save (WP-131)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        expect(await store.tasks.budgetCap(tx, stored.task.id)).toBeNull();
        expect(
          await store.tasks.raiseBudgetCap(tx, {
            taskId: stored.task.id,
            capUsd: 50,
            defaultCapUsd: 50,
          }),
        ).toEqual({ raised: false, previousCapUsd: 50 });
        expect(await store.tasks.budgetCap(tx, stored.task.id)).toBeNull();
        expect(
          await store.tasks.raiseBudgetCap(tx, {
            taskId: stored.task.id,
            capUsd: 80,
            defaultCapUsd: 50,
          }),
        ).toEqual({ raised: true, previousCapUsd: 50 });
        expect(await store.tasks.budgetCap(tx, stored.task.id)).toBe(80);
        // Compared against the override now, not the default: nothing lowers it.
        expect(
          await store.tasks.raiseBudgetCap(tx, {
            taskId: stored.task.id,
            capUsd: 60,
            defaultCapUsd: 50,
          }),
        ).toEqual({ raised: false, previousCapUsd: 80 });
        const loaded = await store.tasks.load(tx, stored.task.id);
        if (loaded === null) throw new Error('the task vanished');
        await store.tasks.save(tx, loaded);
        expect(await store.tasks.budgetCap(tx, stored.task.id)).toBe(80);
        await expect(store.tasks.budgetCap(tx, nextId())).rejects.toThrow();
      });

      it('refuses a spend that is not a finite, non-negative number', async () => {
        // Money only ever goes one way here; a caller that computed a negative has a defect the
        // ledger must not absorb (standing rule 20). Both stores refuse with the same sentence.
        const stored = task();
        await store.tasks.insert(tx, stored);
        await expect(store.tasks.addSpend(tx, stored.task.id, -1)).rejects.toThrow(/non-negative/);
        await expect(store.tasks.addSpend(tx, stored.task.id, Number.NaN)).rejects.toThrow(
          /non-negative/,
        );
        expect((await store.tasks.load(tx, stored.task.id))?.costActualUsd).toBe(0);
      });

      it('refuses to add spend to a task it has never seen', async () => {
        await expect(store.tasks.addSpend(tx, task().task.id, 0.4)).rejects.toThrow();
      });

      it('refuses to save a task it has never seen', async () => {
        // A save that writes nothing is how a state machine silently stops advancing.
        await expect(store.tasks.save(tx, task())).rejects.toThrow();
      });

      it('writes the workpad without writing anything else, so a concurrent cost survives', async () => {
        // WP-15d. The workpad is rendered by a `pipeline.outbound` job that runs beside the stage
        // executor's own transactions, so it holds a snapshot of the row that is already stale by
        // the time the provider answers. A whole-row `save` from there puts the stale cost, state
        // and stage back: measured as a bug ticket finishing with 2.40 USD of recorded spend after
        // seven runs of 0.40. `saveWorkpad` is the narrow write that cannot.
        const stored = task();
        await store.tasks.insert(tx, stored);
        const stale = await store.tasks.load(tx, stored.task.id);
        // Somebody else moves the task on, exactly as the stage executor does.
        await store.tasks.save(tx, {
          ...(stale as NonNullable<typeof stale>),
          task: { ...stored.task, state: 'active', currentStage: 'implementation' },
        });
        await store.tasks.addSpend(tx, stored.task.id, 4.25);
        await store.tasks.saveWorkpad(tx, stored.task.id, {
          provider: 'fake-jira',
          ticket_key: stored.task.ticket.key,
          comment_id: 'comment-1',
          url: null,
        });

        const loaded = await store.tasks.load(tx, stored.task.id);
        expect(loaded?.workpad?.comment_id).toBe('comment-1');
        expect(loaded?.costActualUsd).toBeCloseTo(4.25, 6);
        expect(loaded?.task.state).toBe('active');
        expect(loaded?.task.currentStage).toBe('implementation');
      });

      /**
       * WP-37's write, held to the same property the other two narrow writes are — and to one
       * more, which is what makes it worth its own case rather than a line in theirs.
       *
       * `risk_classes` is computed in the `risk_route` duty at the rebase gate, beside the stage
       * executor's transactions, so the assertion is again on a **derived total** rather than on
       * the column (standing rule 79). The extra property is **replacement**: the gate is
       * re-entered on every default-branch move, so a second write with fewer classes must leave
       * fewer classes on the row. A merging implementation passes the first half of this case and
       * fails the second.
       */
      it('writes the risk classes whole, without writing anything else', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const stale = await store.tasks.load(tx, stored.task.id);
        expect(stale?.riskClasses).toEqual([]);
        await store.tasks.save(tx, {
          ...(stale as NonNullable<typeof stale>),
          task: { ...stored.task, state: 'active', currentStage: 'rebase_gate' },
        });
        await store.tasks.addSpend(tx, stored.task.id, 1.5);
        await store.tasks.saveRiskClasses(tx, stored.task.id, ['data', 'auth']);

        const first = await store.tasks.load(tx, stored.task.id);
        expect(first?.riskClasses).toEqual(['data', 'auth']);
        expect(first?.costActualUsd).toBeCloseTo(1.5, 6);
        expect(first?.task.state).toBe('active');
        expect(first?.task.currentStage).toBe('rebase_gate');

        // The default branch moved and the merge request no longer touches an `auth` path.
        await store.tasks.saveRiskClasses(tx, stored.task.id, ['data']);
        expect((await store.tasks.load(tx, stored.task.id))?.riskClasses).toEqual(['data']);

        // …and the empty list is a write like any other, not "leave it alone".
        await store.tasks.saveRiskClasses(tx, stored.task.id, []);
        expect((await store.tasks.load(tx, stored.task.id))?.riskClasses).toEqual([]);
      });

      it('refuses to write risk classes for a task that does not exist', async () => {
        await expect(store.tasks.saveRiskClasses(tx, nextId(), ['data'])).rejects.toThrow();
      });

      /**
       * WP-59 review round 1: `bumpVersion` moves the token and nothing else, so a `save` over a
       * snapshot taken before it refuses with the error every owner retries — which is how an
       * out-of-band append on a live stream (the conflict warning's peer half) stops being a
       * `StreamConflictError` nobody retries.
       */
      it('bumps the version alone, so a save over an older snapshot refuses and a fresh one lands', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const before = (await store.tasks.load(tx, stored.task.id)) as StoredTask;
        await store.tasks.bumpVersion(tx, stored.task.id);

        const after = (await store.tasks.load(tx, stored.task.id)) as StoredTask;
        expect(after.version).toBe(before.version + 1);
        expect(after.task.state).toBe(before.task.state);
        expect(after.costActualUsd).toBe(before.costActualUsd);
        await expect(
          store.tasks.save(tx, { ...before, task: { ...before.task, state: 'active' } }),
        ).rejects.toMatchObject({ concurrencyConflict: true });
        const saved = await store.tasks.save(tx, {
          ...after,
          task: { ...after.task, state: 'active' },
        });
        expect(saved.version).toBe(after.version + 1);
      });

      it('refuses to bump the version of a task that does not exist', async () => {
        await expect(store.tasks.bumpVersion(tx, nextId())).rejects.toThrow();
      });

      /**
       * WP-60, Q61 (b): the task's last provider signal. One statement over every **live** task of
       * the ticket, forward only, no version bump — each property asserted on both stores, because
       * a fake that moved the token or went backwards would certify a writer PostgreSQL does not
       * have (rule 23).
       */
      it('records a ticket signal on the live tasks of that ticket, forward only, and nothing else', async () => {
        const key = `SIG-${counter + 1}`;
        const live = task({}, key);
        const shadow = task({ task: { ...task().task, mode: 'shadow' } }, key);
        const finished = {
          ...shadow,
          task: { ...shadow.task, ticket: TICKET(key), state: 'done' as const },
        };
        const other = task();
        await store.tasks.insert(tx, live);
        await store.tasks.insert(tx, finished);
        await store.tasks.insert(tx, other);
        // The insert never writes the signal, whatever the snapshot carried.
        await store.tasks.insert(tx, { ...task(), ticketSignalAt: '2026-06-01T08:00:00.000Z' });

        const signal = {
          projectId,
          provider: 'fake-jira',
          ticketKey: key,
          at: '2026-06-01T09:10:00.000Z' as IsoDateTime,
        };
        expect(await store.tasks.recordTicketSignal(tx, signal)).toBe(1);
        const loaded = (await store.tasks.load(tx, live.task.id)) as StoredTask;
        expect(loaded.ticketSignalAt).toBe('2026-06-01T09:10:00.000Z');
        expect(loaded.version).toBe(live.version);
        expect((await store.tasks.load(tx, finished.task.id))?.ticketSignalAt).toBeNull();
        expect((await store.tasks.load(tx, other.task.id))?.ticketSignalAt).toBeNull();

        // Older: the row keeps the later instant. Newer: it moves.
        await store.tasks.recordTicketSignal(tx, {
          ...signal,
          at: '2026-06-01T09:00:00.000Z' as IsoDateTime,
        });
        expect((await store.tasks.load(tx, live.task.id))?.ticketSignalAt).toBe(
          '2026-06-01T09:10:00.000Z',
        );
        await store.tasks.recordTicketSignal(tx, {
          ...signal,
          at: '2026-06-01T09:20:00.000Z' as IsoDateTime,
        });
        expect((await store.tasks.load(tx, live.task.id))?.ticketSignalAt).toBe(
          '2026-06-01T09:20:00.000Z',
        );
        expect(await store.tasks.recordTicketSignal(tx, { ...signal, ticketKey: 'NOBODY-1' })).toBe(
          0,
        );
      });

      /**
       * WP-60, PROGRESS backlog 182: the head's narrow writer, which bumps the token — asserted on
       * both stores with the stale save it was written to refuse (since WP-138 `save` no longer
       * names `mr_ref`, and the bump still refuses a snapshot read before the head moved).
       */
      it('moves only the recorded head of the merge request it names, and refuses a stale save after it', async () => {
        const mr = {
          provider: 'fake-git',
          project_path: 'acme/api',
          iid: 7,
          url: 'https://git.example.test/acme/api/-/merge_requests/7',
          branch: 'agentic/acme-7',
          head_sha: 'a'.repeat(40),
        };
        const stored = task({
          task: { ...task().task, state: 'active' },
          mr,
          branch: 'agentic/acme-7',
        });
        await store.tasks.insert(tx, stored);
        const before = (await store.tasks.load(tx, stored.task.id)) as StoredTask;

        expect(
          await store.tasks.saveMergeRequestHead(tx, stored.task.id, {
            iid: 7,
            headSha: 'e'.repeat(40),
            at: '2026-06-01T09:10:00.000Z' as IsoDateTime,
          }),
        ).toBe(true);
        const after = (await store.tasks.load(tx, stored.task.id)) as StoredTask;
        expect(after.mr).toEqual({ ...mr, head_sha: 'e'.repeat(40) });
        expect(after.branch).toBe('agentic/acme-7');
        expect(after.version).toBe(before.version + 1);
        await expect(store.tasks.save(tx, before)).rejects.toMatchObject({
          concurrencyConflict: true,
        });

        // The same revision, another merge request: nothing moves, and the token stays.
        expect(
          await store.tasks.saveMergeRequestHead(tx, stored.task.id, {
            iid: 7,
            headSha: 'e'.repeat(40),
            at: '2026-06-01T09:20:00.000Z' as IsoDateTime,
          }),
        ).toBe(false);
        expect(
          await store.tasks.saveMergeRequestHead(tx, stored.task.id, {
            iid: 8,
            headSha: 'f'.repeat(40),
            at: '2026-06-01T09:30:00.000Z' as IsoDateTime,
          }),
        ).toBe(false);
        expect((await store.tasks.load(tx, stored.task.id))?.version).toBe(after.version);
        await expect(
          store.tasks.saveMergeRequestHead(tx, nextId(), {
            iid: 7,
            headSha: 'f'.repeat(40),
            at: '2026-06-01T09:30:00.000Z' as IsoDateTime,
          }),
        ).rejects.toThrow();
      });

      /**
       * WP-138 ruling (e): the developer's merge request is recorded by a **compare-and-set** writer
       * — only while the row holds none or the same iid, and only on the task's own branch — and a
       * whole-row `save` never moves it, whatever its snapshot carries. The rework's let-go is the
       * other narrow writer. Both stores, so the in-memory one cannot be kinder than PostgreSQL.
       */
      it('records the merge request compare-and-set, never by save, and lets go of it only by its iid (WP-138)', async () => {
        const ref = (iid: number, branch = 'agentic/acme-11') => ({
          provider: 'fake-git',
          project_path: 'acme/api',
          iid,
          url: `https://git.example.test/acme/api/-/merge_requests/${iid}`,
          branch,
          head_sha: 'a'.repeat(40),
        });
        const stored = task({ task: { ...task().task, state: 'active' } });
        await store.tasks.insert(tx, stored);
        const load = async () => (await store.tasks.load(tx, stored.task.id)) as StoredTask;

        expect(await store.tasks.recordMergeRequest(tx, stored.task.id, ref(11))).toEqual({
          kind: 'recorded',
        });
        expect((await load()).mr).toEqual(ref(11));
        // The same iid again: recorded — but the stored head stays, because only
        // `saveMergeRequestHead` moves it, forward by the provider's instant (review round 1).
        expect(
          await store.tasks.recordMergeRequest(tx, stored.task.id, {
            ...ref(11),
            url: 'https://git.example.test/acme/api/-/merge_requests/11#again',
            head_sha: 'b'.repeat(40),
          }),
        ).toEqual({ kind: 'recorded' });
        expect((await load()).mr).toEqual({
          ...ref(11),
          url: 'https://git.example.test/acme/api/-/merge_requests/11#again',
        });
        // Another iid: refused, and the row names what it holds.
        expect(await store.tasks.recordMergeRequest(tx, stored.task.id, ref(12))).toMatchObject({
          kind: 'refused',
          recorded: { iid: 11, head_sha: 'a'.repeat(40) },
        });
        // A whole-row save over a snapshot that names nothing leaves the record alone.
        const current = await load();
        await store.tasks.save(tx, { ...current, mr: null });
        expect((await load()).mr?.iid).toBe(11);

        // The let-go: only by the iid the row names.
        expect(await store.tasks.releaseMergeRequest(tx, stored.task.id, 12)).toBe(false);
        expect(await store.tasks.releaseMergeRequest(tx, stored.task.id, 11)).toBe(true);
        expect((await load()).mr).toBeNull();

        // On a task already on another branch (a rework moved it), a merge request from the old
        // branch is refused even with no record.
        const moved = await load();
        await store.tasks.save(tx, { ...moved, branch: 'agentic/acme-11-r2' });
        expect(await store.tasks.recordMergeRequest(tx, stored.task.id, ref(11))).toEqual({
          kind: 'refused',
          recorded: null,
        });
        await expect(store.tasks.recordMergeRequest(tx, nextId(), ref(13))).rejects.toThrow();
        await expect(store.tasks.releaseMergeRequest(tx, nextId(), 13)).rejects.toThrow();
      });

      /**
       * WP-60 review round 1 (measured by the reviewer: `c…` then `b…` left the head at `b…`). The
       * head is what the CI gate asks the pipeline status of, so a late delivery for an older push
       * must not move it back — on both stores. Equal instants move nothing; the same sha still
       * advances the instant, so a stale delivery after it is refused.
       */
      it('moves the recorded head forward only by the provider’s instant, whatever order deliveries arrive in', async () => {
        const mr = {
          provider: 'fake-git',
          project_path: 'acme/api',
          iid: 9,
          url: 'https://git.example.test/acme/api/-/merge_requests/9',
          branch: 'agentic/acme-9',
          head_sha: 'a'.repeat(40),
        };
        const stored = task({ task: { ...task().task, state: 'active' }, mr });
        await store.tasks.insert(tx, stored);
        const at = (minute: number) =>
          `2026-06-01T09:${String(minute).padStart(2, '0')}:00.000Z` as IsoDateTime;
        const head = async () => (await store.tasks.load(tx, stored.task.id))?.mr?.head_sha;
        const move = (headSha: string, minute: number) =>
          store.tasks.saveMergeRequestHead(tx, stored.task.id, { iid: 9, headSha, at: at(minute) });

        expect(await move('c'.repeat(40), 20)).toBe(true);
        // The older push, delivered late: refused.
        expect(await move('b'.repeat(40), 10)).toBe(false);
        expect(await head()).toBe('c'.repeat(40));
        // The same instant, another sha: refused — the first applied stands.
        expect(await move('d'.repeat(40), 20)).toBe(false);
        expect(await head()).toBe('c'.repeat(40));
        // The recorded sha at a later instant advances only the instant, and the token stays…
        const version = (await store.tasks.load(tx, stored.task.id))?.version;
        expect(await move('c'.repeat(40), 30)).toBe(false);
        expect((await store.tasks.load(tx, stored.task.id))?.version).toBe(version);
        // …so a stale delivery between the two is refused too.
        expect(await move('b'.repeat(40), 25)).toBe(false);
        expect(await head()).toBe('c'.repeat(40));
        expect(await move('e'.repeat(40), 31)).toBe(true);
        expect(await head()).toBe('e'.repeat(40));
      });

      /**
       * WP-39's write, and the two properties that are this one's rather than the others' (rule 23:
       * a new port obligation lands in the shared suite in the same change, or it is a
       * provider-local promise).
       *
       * The first is the one every narrow write owes — a concurrent `addSpend` survives it, because
       * the `coverage` duty fires on `ci.pipeline.finished` and runs beside the stage executor
       * (standing rule 79). The second is **that the record comes back as it went in, nulls
       * included**: the column is `jsonb` and every field inside it is how a *missing* number is
       * spelled, so a store that dropped a `null` key, or that answered `0` for one, would publish
       * "the agent added no coverage" on a task nobody measured (standing rule 16). An
       * implementation that stored only the delta passes nothing here.
       */
      it('writes the coverage record whole, nulls and all, without writing anything else', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const stale = await store.tasks.load(tx, stored.task.id);
        expect(stale?.coverage).toBeNull();
        await store.tasks.save(tx, {
          ...(stale as NonNullable<typeof stale>),
          task: { ...stored.task, state: 'active', currentStage: 'ready_for_merge' },
        });
        await store.tasks.addSpend(tx, stored.task.id, 2.25);
        const measured = {
          head_sha: 'b'.repeat(40),
          head_pct: 81.5,
          base_branch: 'main',
          base_sha: 'a'.repeat(40),
          base_pct: 79,
          delta_pct: 2.5,
          measured_at: '2026-06-01T09:00:00.000Z',
        } as const;
        await store.tasks.saveCoverage(tx, stored.task.id, measured);

        const first = await store.tasks.load(tx, stored.task.id);
        expect(first?.coverage).toEqual(measured);
        expect(first?.costActualUsd).toBeCloseTo(2.25, 6);
        expect(first?.task.state).toBe('active');
        expect(first?.task.currentStage).toBe('ready_for_merge');

        // A second pipeline reported nothing at all: the record is replaced whole, so the previous
        // measurement's numbers must not survive underneath it.
        const reportedNothing = {
          head_sha: 'c'.repeat(40),
          head_pct: null,
          base_branch: null,
          base_sha: null,
          base_pct: null,
          delta_pct: null,
          measured_at: '2026-06-01T10:00:00.000Z',
        } as const;
        await store.tasks.saveCoverage(tx, stored.task.id, reportedNothing);
        expect((await store.tasks.load(tx, stored.task.id))?.coverage).toEqual(reportedNothing);
      });

      it('refuses a coverage record the published shape cannot describe', async () => {
        // Same reason as the workpad case below: `jsonb` accepts any document, so the refusal has
        // to be at the write, where the stack trace still names the caller (WP-15h).
        const stored = task();
        await store.tasks.insert(tx, stored);
        await expect(
          store.tasks.saveCoverage(tx, stored.task.id, {
            head_sha: 'b'.repeat(40),
            head_pct: 120,
            base_branch: null,
            base_sha: null,
            base_pct: null,
            delta_pct: null,
            measured_at: '2026-06-01T09:00:00.000Z',
          }),
        ).rejects.toThrow();
      });

      /**
       * WP-38's two records, held to the same property every narrow writer here is held to.
       *
       * The dependency gate's `ask` ending writes the **aggregate** in the same transaction as this
       * record (the task moves to `waiting_answers`), which is exactly the arrangement that makes a
       * whole-row write wrong: the record must survive its own transaction's aggregate write *and*
       * a concurrent spend from another writer (standing rule 79 — assert a derived total).
       */
      it('writes the dependency record whole, beside an aggregate write and a concurrent spend', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const stale = await store.tasks.load(tx, stored.task.id);
        expect(stale?.dependencies).toBeNull();
        const saved = await store.tasks.save(tx, {
          ...(stale as NonNullable<typeof stale>),
          task: { ...stored.task, state: 'waiting_answers', currentStage: 'ci_gate' },
        });
        await store.tasks.addSpend(tx, stored.task.id, 1.5);
        const found = {
          head_sha: 'b'.repeat(40),
          decision: 'ask',
          added: [
            {
              ecosystem: 'npm',
              name: 'lodash',
              from: 'manifest',
              path: 'package.json',
              policy: 'ask',
              allowlisted: false,
              metadata: {
                status: 'checked',
                license: 'MIT',
                last_published_at: '2026-04-02T11:00:00.000Z',
                deprecated: false,
                source_url: 'https://www.npmjs.com/package/lodash',
              },
            },
          ],
          unread: [{ ecosystem: 'maven', path: 'pom.xml' }],
          truncated: false,
          question_id: nextId(),
          checked_at: '2026-06-01T09:00:00.000Z',
        } satisfies TaskDependencies;
        await store.tasks.saveDependencies(tx, stored.task.id, found);

        const first = await store.tasks.load(tx, stored.task.id);
        expect(first?.dependencies).toEqual(found);
        expect(first?.costActualUsd).toBeCloseTo(1.5, 6);
        expect(first?.task.state).toBe('waiting_answers');
        expect(first?.version).toBe(saved.version);

        // The next implementation run is a new diff: the record is replaced whole, so a package the
        // change no longer adds has to leave the row.
        const clean = {
          head_sha: 'c'.repeat(40),
          decision: 'none',
          added: [],
          unread: [],
          truncated: false,
          question_id: null,
          checked_at: '2026-06-01T10:00:00.000Z',
        } satisfies TaskDependencies;
        await store.tasks.saveDependencies(tx, stored.task.id, clean);
        expect((await store.tasks.load(tx, stored.task.id))?.dependencies).toEqual(clean);
      });

      it('refuses a dependency record the published shape cannot describe', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await expect(
          store.tasks.saveDependencies(tx, stored.task.id, {
            head_sha: 'b'.repeat(40),
            // Not one of the four decisions the panel can render.
            decision: 'maybe',
            added: [],
            unread: [],
            truncated: false,
            question_id: null,
            checked_at: '2026-06-01T09:00:00.000Z',
          } as never),
        ).rejects.toThrow();
        expect((await store.tasks.load(tx, stored.task.id))?.dependencies).toBeNull();
      });

      it('writes the routed reviewers whole, including the handles that resolved to nobody', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const routed = {
          source: 'codeowners',
          handles: ['@billing-team', '@ana'],
          assigned: ['4242'],
          unresolved: ['@billing-team'],
          truncated: false,
          routed_at: '2026-06-01T09:00:00.000Z',
        } satisfies TaskReviewers;
        await store.tasks.saveRequiredReviewers(tx, stored.task.id, routed);
        expect((await store.tasks.load(tx, stored.task.id))?.requiredReviewers).toEqual(routed);

        // The gate is re-entered on every default-branch move, so a reviewer the change no longer
        // needs leaves the row — the same replacement rule `saveRiskClasses` has.
        const none = {
          source: 'none',
          handles: [],
          assigned: [],
          unresolved: [],
          truncated: false,
          routed_at: '2026-06-01T10:00:00.000Z',
        } satisfies TaskReviewers;
        await store.tasks.saveRequiredReviewers(tx, stored.task.id, none);
        expect((await store.tasks.load(tx, stored.task.id))?.requiredReviewers).toEqual(none);
      });

      it('refuses to write either WP-38 record for a task that does not exist', async () => {
        await expect(
          store.tasks.saveDependencies(tx, nextId(), {
            head_sha: null,
            decision: 'none',
            added: [],
            unread: [],
            truncated: false,
            question_id: null,
            checked_at: '2026-06-01T09:00:00.000Z',
          }),
        ).rejects.toThrow();
        await expect(
          store.tasks.saveRequiredReviewers(tx, nextId(), {
            source: 'none',
            handles: [],
            assigned: [],
            unresolved: [],
            truncated: false,
            routed_at: '2026-06-01T09:00:00.000Z',
          }),
        ).rejects.toThrow();
      });

      it('writes the review window’s thread counts whole, and a new task has none (WP-46)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        // `null` is "the window has not read the threads", and a row is born with it.
        expect((await store.tasks.load(tx, stored.task.id))?.reviewThreads).toBeNull();
        const first = { open: 2, resolved: 1, checked_at: '2026-06-01T09:00:00.000Z' };
        await store.tasks.saveReviewThreads(tx, stored.task.id, first);
        expect((await store.tasks.load(tx, stored.task.id))?.reviewThreads).toEqual(first);
        // Each window is a new reading: the counts and the instant move together.
        const later = { open: 0, resolved: 3, checked_at: '2026-06-01T10:00:00.000Z' };
        await store.tasks.saveReviewThreads(tx, stored.task.id, later);
        expect((await store.tasks.load(tx, stored.task.id))?.reviewThreads).toEqual(later);
        // Narrow: it is not a `save`, so the version token does not move.
        expect((await store.tasks.load(tx, stored.task.id))?.version).toBe(stored.version);
        await expect(
          store.tasks.saveReviewThreads(tx, stored.task.id, {
            open: -1,
            resolved: 0,
            checked_at: '2026-06-01T10:00:00.000Z',
          }),
        ).rejects.toThrow();
        await expect(store.tasks.saveReviewThreads(tx, nextId(), later)).rejects.toThrow();
      });

      it('refuses to write coverage for a task that does not exist', async () => {
        await expect(
          store.tasks.saveCoverage(tx, nextId(), {
            head_sha: 'b'.repeat(40),
            head_pct: 81.5,
            base_branch: 'main',
            base_sha: 'a'.repeat(40),
            base_pct: 79,
            delta_pct: 2.5,
            measured_at: '2026-06-01T09:00:00.000Z',
          }),
        ).rejects.toThrow();
      });

      /**
       * The column is `jsonb`, so it accepts anything and the disagreement surfaces only when
       * something **reads** it — which nothing did for nine work packages (WP-15h).
       *
       * `upsertWorkpad` returns a `CommentRef`, which is `workpadRefSchema.extend({ marker_id })`.
       * TypeScript passes it through this method's `WorkpadRef` parameter structurally, the adapter
       * stringified it whole, and `GET /api/tasks/:id` — the first reader — answered **500** on
       * `Unrecognized key: "marker_id"` for every task that had a workpad. Both stores now refuse at
       * the write (standing rule 20: fail closed on a mutation), which is where the stack trace
       * still names the caller.
       */
      it('refuses a workpad reference the published shape cannot describe', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await expect(
          store.tasks.saveWorkpad(tx, stored.task.id, {
            provider: 'fake-jira',
            ticket_key: stored.task.ticket.key,
            comment_id: 'comment-1',
            url: null,
            // The `CommentRef` field that reached the column.
            marker_id: 'agentic:workpad',
          } as never),
        ).rejects.toThrow(/marker_id/);
        // …and nothing was written, so a refusal is not a half-write.
        expect((await store.tasks.load(tx, stored.task.id))?.workpad).toBeNull();
      });

      /**
       * WP-15f's write, held to the same property `saveWorkpad` is held to — and the assertion is
       * on a **derived total**, never on the column that was written (standing rule 79).
       *
       * `ticket_snapshot` is written from the `stage.execute` job, which runs beside the stage
       * executor's own transactions. A whole-row `save` from there is PROGRESS backlog 18: it put a
       * task's `cost_actual` back to 2.40 where 2.80 was owed, and the only reason anybody noticed
       * was an assertion that summed a total.
       */
      it('writes the ticket snapshot without writing anything else, so a concurrent cost survives', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const stale = await store.tasks.load(tx, stored.task.id);
        // Somebody else moves the task on, exactly as the stage executor does.
        await store.tasks.save(tx, {
          ...(stale as NonNullable<typeof stale>),
          task: { ...stored.task, state: 'active', currentStage: 'implementation' },
        });
        await store.tasks.addSpend(tx, stored.task.id, 4.25);
        await store.tasks.saveTicketSnapshot(
          tx,
          stored.task.id,
          {
            title: 'rollback sessions after a failed migration',
            description: 'the session table keeps the half-written rows',
            comments: [],
            truncated: false,
            comment_count: 0,
            redaction_count: 0,
            ticket_updated_at: '2026-06-02T09:00:00.000Z',
          },
          '2026-06-02T09:05:00.000Z' as IsoDateTime,
        );

        const loaded = await store.tasks.load(tx, stored.task.id);
        expect(loaded?.ticketSnapshot?.title).toBe('rollback sessions after a failed migration');
        expect(loaded?.ticketSnapshotAt).toBe('2026-06-02T09:05:00.000Z');
        // The derived total, and the two columns WP-15d watched go stale with it.
        expect(loaded?.costActualUsd).toBeCloseTo(4.25, 6);
        expect(loaded?.task.state).toBe('active');
        expect(loaded?.task.currentStage).toBe('implementation');
      });

      it('round-trips a ticket snapshot written by the insert that created the task', async () => {
        // Intake's path: the snapshot is part of the row from the moment it exists, so there is no
        // window for a concurrent writer to lose it (WP-15f).
        const stored = task({
          ticketSnapshot: {
            title: 'rollback sessions after a failed migration',
            description: '',
            comments: [
              {
                id: 'c1',
                author: 'Dana',
                created_at: '2026-06-01T09:00:00.000Z' as IsoDateTime,
                body: 'only on an interrupted migration',
                truncated: true,
              },
            ],
            truncated: true,
            comment_count: 9,
            redaction_count: 2,
            ticket_updated_at: null,
          },
          ticketSnapshotAt: '2026-06-01T09:10:00.000Z' as IsoDateTime,
          ticketSignalAt: null,
        });
        await store.tasks.insert(tx, stored);
        const loaded = await store.tasks.load(tx, stored.task.id);
        expect(loaded?.ticketSnapshot).toEqual(stored.ticketSnapshot);
        expect(loaded?.ticketSnapshotAt).toBe('2026-06-01T09:10:00.000Z');
        // A task nobody read the ticket for is spelled `null`, never an empty snapshot.
        const unread = task();
        await store.tasks.insert(tx, unread);
        expect((await store.tasks.load(tx, unread.task.id))?.ticketSnapshot).toBeNull();
        expect((await store.tasks.load(tx, unread.task.id))?.ticketSnapshotAt).toBeNull();
      });

      it('refuses a ticket snapshot for a task it has never seen', async () => {
        await expect(
          store.tasks.saveTicketSnapshot(
            tx,
            nextId(),
            {
              title: 'nobody',
              description: '',
              comments: [],
              truncated: false,
              comment_count: 0,
              redaction_count: 0,
              ticket_updated_at: null,
            },
            '2026-06-02T09:05:00.000Z' as IsoDateTime,
          ),
        ).rejects.toThrow();
      });

      it('refuses a workpad for a task it has never seen', async () => {
        await expect(
          store.tasks.saveWorkpad(tx, nextId(), {
            provider: 'fake-jira',
            ticket_key: 'ACME-1',
            comment_id: 'comment-1',
            url: null,
          }),
        ).rejects.toThrow();
      });

      it('answers null for a task that does not exist, rather than throwing', async () => {
        expect(await store.tasks.load(tx, nextId())).toBeNull();
      });

      it('finds a task by its ticket and by its merge request', async () => {
        const stored = task(
          {
            mr: {
              provider: 'fake-git',
              project_path: 'acme/api',
              iid: 42,
              url: 'https://git.example.test/acme/api/-/merge_requests/42',
              branch: null,
              head_sha: null,
            },
          },
          'ACME-MR',
        );
        await store.tasks.insert(tx, stored);
        expect(
          (
            await store.tasks.findByTicket(tx, {
              projectId,
              provider: 'fake-jira',
              ticketKey: 'ACME-MR',
              mode: 'normal',
            })
          )?.task.id,
        ).toBe(stored.task.id);
        expect((await store.tasks.findByMergeRequest(tx, { projectId, iid: 42 }))?.task.id).toBe(
          stored.task.id,
        );
        expect(await store.tasks.findByMergeRequest(tx, { projectId, iid: 999 })).toBeNull();
      });

      /**
       * WP-134 (PROGRESS backlog 418): a Jira issue moved to another project answers under a new key
       * and keeps its numeric id, so one task per ticket is asked by the id where the provider sent
       * one. Both directions (rule 42): the id finds the task under another key, the id round-trips
       * on load, and neither a different id nor a key-only query finds it.
       */
      it('finds a task by the ticket’s stable id under another key, and only by that id (WP-134)', async () => {
        const base = task({}, 'OLD-1');
        const stored: StoredTask = {
          ...base,
          task: { ...base.task, ticket: { ...base.task.ticket, id: '10001' } },
        };
        await store.tasks.insert(tx, stored);
        expect((await store.tasks.load(tx, stored.task.id))?.task.ticket.id).toBe('10001');

        const query = { projectId, provider: 'fake-jira', mode: 'normal' as const };
        expect(
          (await store.tasks.findByTicket(tx, { ...query, ticketKey: 'NEW-5', ticketId: '10001' }))
            ?.task.id,
        ).toBe(stored.task.id);
        expect(
          await store.tasks.findByTicket(tx, { ...query, ticketKey: 'NEW-5', ticketId: '10002' }),
        ).toBeNull();
        expect(await store.tasks.findByTicket(tx, { ...query, ticketKey: 'NEW-5' })).toBeNull();
        // The key still answers on its own, as it always did.
        expect(
          (await store.tasks.findByTicket(tx, { ...query, ticketKey: 'OLD-1', ticketId: null }))
            ?.task.id,
        ).toBe(stored.task.id);
        // A task that recorded no id loads with none — the shape of every task before 0077.
        const plain = task({}, 'PLAIN-1');
        await store.tasks.insert(tx, plain);
        expect((await store.tasks.load(tx, plain.task.id))?.task.ticket).not.toHaveProperty('id');
      });

      /**
       * WP-157 (e), PROGRESS backlog 434: both unique indexes, on both stores — the key per
       * `(project, key, mode)` and migration 0077's id per `(project, provider, id, mode)` where the
       * id is not null. Positives first (another mode, another provider, two tasks with no id),
       * because PostgreSQL's refusal aborts the case's transaction; each refusal is its own case.
       */
      it('admits the same ticket id in another mode or of another provider, and two tasks with no id (WP-157)', async () => {
        const withId = (
          key: string,
          id: string | null,
          extra: Partial<StoredTask['task']> = {},
        ) => {
          const base = task({}, key);
          return {
            ...base,
            task: {
              ...base.task,
              ...extra,
              ticket: { ...base.task.ticket, ...(id === null ? {} : { id }), ...extra.ticket },
            },
          } as StoredTask;
        };
        await store.tasks.insert(tx, withId('DUP-1', '70001'));
        await store.tasks.insert(tx, withId('DUP-2', '70001', { mode: 'shadow' }));
        await store.tasks.insert(
          tx,
          withId('DUP-3', '70001', {
            ticket: {
              provider: 'fake-other',
              key: 'DUP-3',
              url: 'https://other.example.test/DUP-3',
            },
          }),
        );
        await store.tasks.insert(tx, withId('NOID-1', null));
        await store.tasks.insert(tx, withId('NOID-2', null));
      });

      it('refuses a second task for the same ticket key (WP-157)', async () => {
        await store.tasks.insert(tx, task({}, 'SAME-KEY'));
        await expect(store.tasks.insert(tx, task({}, 'SAME-KEY'))).rejects.toThrow();
      });

      it('refuses a second task for the same ticket id under another key (WP-157)', async () => {
        const withId = (key: string): StoredTask => {
          const base = task({}, key);
          return { ...base, task: { ...base.task, ticket: { ...base.task.ticket, id: '80001' } } };
        };
        await store.tasks.insert(tx, withId('MOVED-1'));
        await expect(store.tasks.insert(tx, withId('MOVED-2'))).rejects.toThrow();
      });

      /**
       * WP-145 (PROGRESS backlog 437): a `ticket.updated` reaches its task by the issue's stable id
       * first, and by the key only for a task that recorded none — on both stores, because a fake
       * that matched by key alone would certify the defect this closes (rule 23).
       */
      it('records a ticket signal by the stable id first, and by the key only for a task with no id (WP-145)', async () => {
        const withId = (key: string, id: string): StoredTask => {
          const base = task({}, key);
          return { ...base, task: { ...base.task, ticket: { ...base.task.ticket, id } } };
        };
        const moved = withId('SIGOLD-1', '30001');
        const plain = task({}, 'SIGPLAIN-1');
        await store.tasks.insert(tx, moved);
        await store.tasks.insert(tx, plain);
        const at = '2026-06-01T09:10:00.000Z' as IsoDateTime;
        const signal = { projectId, provider: 'fake-jira', at };

        // The moved issue's edit, under its new key: reaches the task by id.
        expect(
          await store.tasks.recordTicketSignal(tx, {
            ...signal,
            ticketKey: 'SIGNEW-5',
            ticketId: '30001',
          }),
        ).toBe(1);
        expect((await store.tasks.load(tx, moved.task.id))?.ticketSignalAt).toBe(at);
        // Canary: an unrelated issue that holds the old key now reaches no task that knows its id.
        const later = '2026-06-01T09:20:00.000Z' as IsoDateTime;
        expect(
          await store.tasks.recordTicketSignal(tx, {
            ...signal,
            at: later,
            ticketKey: 'SIGOLD-1',
            ticketId: '30999',
          }),
        ).toBe(0);
        expect((await store.tasks.load(tx, moved.task.id))?.ticketSignalAt).toBe(at);
        // Canary: a task with no id still matches by key, whatever id the signal carries.
        expect(
          await store.tasks.recordTicketSignal(tx, {
            ...signal,
            ticketKey: 'SIGPLAIN-1',
            ticketId: '30002',
          }),
        ).toBe(1);
        expect((await store.tasks.load(tx, plain.task.id))?.ticketSignalAt).toBe(at);
      });

      /**
       * WP-148: the same rule as a read, for a signal that asks a task (a ticket comment). Both
       * stores, so a memory store that matched by key or id would not certify a Postgres one that
       * does otherwise (rule 23).
       */
      it('finds a task for a ticket signal by the stable id first, and by the key only for a task with no id (WP-148)', async () => {
        const base = task({}, 'ASKOLD-1');
        const moved: StoredTask = {
          ...base,
          task: { ...base.task, ticket: { ...base.task.ticket, id: '50001' } },
        };
        const plain = task({}, 'ASKPLAIN-1');
        await store.tasks.insert(tx, moved);
        await store.tasks.insert(tx, plain);
        const query = { projectId, provider: 'fake-jira', mode: 'normal' as const };

        // The moved issue's comment, under its new key: its task, by id.
        expect(
          (
            await store.tasks.findByTicketSignal(tx, {
              ...query,
              ticketKey: 'ASKNEW-5',
              ticketId: '50001',
            })
          )?.task.id,
        ).toBe(moved.task.id);
        // Canary: an unrelated issue holding the old key finds no task that knows its own id —
        // where `findByTicket`'s *key or id* answers it.
        expect(
          await store.tasks.findByTicketSignal(tx, {
            ...query,
            ticketKey: 'ASKOLD-1',
            ticketId: '50999',
          }),
        ).toBeNull();
        expect(
          (
            await store.tasks.findByTicket(tx, {
              ...query,
              ticketKey: 'ASKOLD-1',
              ticketId: '50999',
            })
          )?.task.id,
        ).toBe(moved.task.id);
        // A task with no id answers by key, whatever id the signal carries; no id answers by key.
        expect(
          (
            await store.tasks.findByTicketSignal(tx, {
              ...query,
              ticketKey: 'ASKPLAIN-1',
              ticketId: '50002',
            })
          )?.task.id,
        ).toBe(plain.task.id);
        expect(
          (
            await store.tasks.findByTicketSignal(tx, {
              ...query,
              ticketKey: 'ASKOLD-1',
              ticketId: null,
            })
          )?.task.id,
        ).toBe(moved.task.id);
        expect(
          await store.tasks.findByTicketSignal(tx, {
            ...query,
            ticketKey: 'ASKOLD-1',
            ticketId: '50001',
            mode: 'shadow',
          }),
        ).toBeNull();
      });

      it('lists the live tasks of an issue id, and re-keys one compare-and-set, pinning a missing branch (WP-145)', async () => {
        const base = task({}, 'MOVOLD-1');
        const moved: StoredTask = {
          ...base,
          branch: null,
          task: { ...base.task, ticket: { ...base.task.ticket, id: '40001' } },
        };
        await store.tasks.insert(tx, moved);
        const query = { projectId, provider: 'fake-jira', ticketId: '40001' };
        expect((await store.tasks.listLiveByTicketId(tx, query)).map((row) => row.task.id)).toEqual(
          [moved.task.id],
        );
        const before = (await store.tasks.load(tx, moved.task.id)) as StoredTask;

        const change = {
          fromKey: 'MOVOLD-1',
          ticketKey: 'MOVNEW-5',
          ticketUrl: 'https://jira.example.test/browse/MOVNEW-5',
          pinBranch: 'agentic/MOVOLD-1',
        };
        expect(await store.tasks.rekeyTicket(tx, moved.task.id, change)).toBe(true);
        const after = (await store.tasks.load(tx, moved.task.id)) as StoredTask;
        expect(after.task.ticket).toMatchObject({
          key: 'MOVNEW-5',
          url: 'https://jira.example.test/browse/MOVNEW-5',
          id: '40001',
        });
        expect(after.branch).toBe('agentic/MOVOLD-1');
        expect(after.version).toBe(before.version + 1);
        // A whole-row save over the snapshot read before it is refused (rule 79).
        await expect(store.tasks.save(tx, before)).rejects.toThrow();
        // Compare-and-set: the old key no longer matches, so a replay moves nothing.
        expect(await store.tasks.rekeyTicket(tx, moved.task.id, change)).toBe(false);
        // A branch already set is kept.
        expect(
          await store.tasks.rekeyTicket(tx, moved.task.id, {
            fromKey: 'MOVNEW-5',
            ticketKey: 'MOVNEWER-9',
            ticketUrl: 'https://jira.example.test/browse/MOVNEWER-9',
            pinBranch: 'agentic/MOVNEW-5',
          }),
        ).toBe(true);
        expect((await store.tasks.load(tx, moved.task.id))?.branch).toBe('agentic/MOVOLD-1');
        // Another task of the project already holds the key: refused, not raised.
        const holder = task({}, 'MOVHELD-1');
        await store.tasks.insert(tx, holder);
        expect(
          await store.tasks.rekeyTicket(tx, moved.task.id, {
            fromKey: 'MOVNEWER-9',
            ticketKey: 'MOVHELD-1',
            ticketUrl: 'https://jira.example.test/browse/MOVHELD-1',
            pinBranch: null,
          }),
        ).toBe(false);
        expect((await store.tasks.load(tx, moved.task.id))?.task.ticket.key).toBe('MOVNEWER-9');
        // A task with no id is never listed by one.
        expect(await store.tasks.listLiveByTicketId(tx, { ...query, ticketId: '49999' })).toEqual(
          [],
        );
      });

      it('counts the WIP slots by state, not by row', async () => {
        const queued = task({}, 'ACME-Q');
        const active = task({}, 'ACME-A');
        const done = task({}, 'ACME-D');
        await store.tasks.insert(tx, queued);
        await store.tasks.insert(tx, active);
        await store.tasks.insert(tx, done);
        await store.tasks.save(tx, { ...active, task: { ...active.task, state: 'active' } });
        await store.tasks.save(tx, { ...done, task: { ...done.task, state: 'done' } });

        const counts = await store.tasks.counts(tx, projectId);
        // `queued` and `done` are out of the pipeline; only `active` holds both slots.
        expect(counts).toEqual({ activeTasks: 1, tasksInPipeline: 1 });
        expect((await store.tasks.queued(tx, projectId)).map((entry) => entry.id)).toEqual([
          queued.task.id,
        ]);
      });

      it('lists the tasks sitting at a stage', async () => {
        const waiting = task({}, 'ACME-W');
        await store.tasks.insert(tx, waiting);
        await store.tasks.save(tx, {
          ...waiting,
          task: { ...waiting.task, state: 'ready_for_merge', currentStage: 'ready_for_merge' },
        });
        expect(
          (await store.tasks.listAtStage(tx, projectId, 'ready_for_merge')).map(
            (entry) => entry.task.id,
          ),
        ).toEqual([waiting.task.id]);
        expect(await store.tasks.listAtStage(tx, projectId, 'code_review')).toEqual([]);
      });

      /**
       * WP-26's conflict warnings ask the store a question no other caller asks: *which other tasks
       * of this project are working through a merge request right now?* The three clauses are
       * asserted separately because each one is a way for the answer to be silently wrong — a task
       * with no merge request, a task that has finished, and the asking task itself.
       */
      it('lists the project’s other live tasks that have a merge request', async () => {
        const withMr = (key: string, state: StoredTask['task']['state'], iid: number): StoredTask =>
          task(
            {
              mr: {
                provider: 'fake-git',
                project_path: 'acme/api',
                iid,
                url: `https://git.example.test/acme/api/-/merge_requests/${iid}`,
                branch: `agentic/${key.toLowerCase()}`,
                head_sha: 'b'.repeat(40),
              },
              task: { ...task({}, key).task, state, currentStage: 'ready_for_merge' },
            },
            key,
          );
        const asking = withMr('ACME-M1', 'ready_for_merge', 101);
        const peer = withMr('ACME-M2', 'needs_human', 102);
        const finished = withMr('ACME-M3', 'done', 103);
        const noMergeRequest = task({}, 'ACME-M4');
        for (const row of [asking, peer, finished, noMergeRequest]) {
          await store.tasks.insert(tx, row);
        }

        const found = await store.tasks.listWithMergeRequest(tx, projectId, {
          excludeTaskId: asking.task.id,
          limit: 10,
        });
        // `needs_human` counts — its merge request is still open and still conflicts — while `done`
        // does not, and a task with no merge request cannot overlap with anything.
        expect(found.map((entry) => entry.task.ticket.key)).toEqual(['ACME-M2']);
        // The asking task is excluded by the store rather than by the caller: a task overlaps
        // itself completely, and every caller would have to remember.
        expect(found.map((entry) => entry.task.id)).not.toContain(asking.task.id);
        // And the limit is honoured, which is what bounds the provider reads the caller then makes.
        expect(
          await store.tasks.listWithMergeRequest(tx, projectId, {
            excludeTaskId: asking.task.id,
            limit: 0,
          }),
        ).toEqual([]);
      });

      /**
       * BD-006's probation — "the first 5 tasks" — asked of the store by WP-30's plan-approval gate.
       *
       * Asserted from **both** sides (standing rule 42), and each assertion kills a different wrong
       * answer: a store that counted every task whatever its state would answer 4, one that returned
       * a constant would fail the first (zero) case, and one that ignored `projectId` would answer 2
       * for a project with no rows at all. The zero case is the one the gate leans on hardest,
       * because probation is exactly a project's first tasks.
       */
      it('counts only this project’s completed tasks, and answers zero for a project with none', async () => {
        const inState = (key: string, state: StoredTask['task']['state']): StoredTask =>
          task({ task: { ...task({}, key).task, state } }, key);
        expect(await store.tasks.countCompleted(tx, projectId)).toBe(0);
        for (const row of [
          inState('ACME-P1', 'done'),
          inState('ACME-P2', 'done'),
          inState('ACME-P3', 'cancelled'),
          inState('ACME-P4', 'active'),
        ]) {
          await store.tasks.insert(tx, row);
        }
        expect(await store.tasks.countCompleted(tx, projectId)).toBe(2);
        // A project id with no rows of its own is zero, not "whatever the table holds". A fresh id
        // rather than a second seeded project: nothing is inserted under it, so no foreign key is
        // involved and both stores are asked the same question.
        expect(await store.tasks.countCompleted(tx, nextId())).toBe(0);
      });
    });

    describe('stage bookkeeping', () => {
      it('keeps the signature separate from the outcome the transition writes', async () => {
        // The defect this column exists for: the transition closes the row with `returned`, and a
        // signature stored in `outcome` would be gone before the next round could compare it.
        const stored = task();
        await store.tasks.insert(tx, stored);
        for (const attempt of [1, 2, 3]) {
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: 'ci_gate',
            attempt,
            causedByEventId: null,
          });
          await store.tasks.recordStageSignature(tx, {
            taskId: stored.task.id,
            stage: 'ci_gate',
            attempt,
            signature: 'ci:failed:test:unit',
          });
          await store.tasks.recordStageExited(tx, {
            taskId: stored.task.id,
            stage: 'ci_gate',
            attempt,
            state: 'returned',
            outcome: 'returned',
            returnReason: `pipeline for sha-${attempt} failed`,
            returnedTo: 'implementation',
          });
        }

        expect(await store.tasks.recentStageSignatures(tx, stored.task.id, 'ci_gate', 3)).toEqual([
          'ci:failed:test:unit',
          'ci:failed:test:unit',
          'ci:failed:test:unit',
        ]);
        // Oldest first, and bounded by the limit.
        expect(
          await store.tasks.recentStageSignatures(tx, stored.task.id, 'ci_gate', 2),
        ).toHaveLength(2);
        // WP-55: this line used to expect `'pipeline for sha-3 failed'` — the gate's own complaint,
        // served back to the gate. The reason is for the stage the return targeted.
        expect(await store.tasks.lastReturnReason(tx, stored.task.id, 'ci_gate', 4)).toBeNull();
        expect(await store.tasks.lastReturnReason(tx, stored.task.id, 'implementation', 2)).toEqual(
          {
            reason: 'pipeline for sha-3 failed',
            originalChars: null,
          },
        );
      });

      /**
       * WP-81 (migration 0058): a return reason its writer cut carries the uncut length, and the
       * next run's feedback read hands both back — which is what lets the prompt's marker announce
       * a cut the assembler did not make. `null` for every reason nothing cut.
       */
      it('hands back the uncut length of a return reason its writer cut', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        for (const [attempt, originalChars] of [
          [1, 9_000],
          [2, null],
        ] as const) {
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: 'ci_gate',
            attempt,
            causedByEventId: null,
          });
          await store.tasks.recordStageExited(tx, {
            taskId: stored.task.id,
            stage: 'ci_gate',
            attempt,
            state: 'returned',
            outcome: attempt === 1 ? 'protected_paths_changed' : 'returned',
            returnReason: `round ${attempt}`,
            returnedTo: 'implementation',
            returnReasonOriginalChars: originalChars,
          });
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: 'implementation',
            attempt: attempt + 1,
            causedByEventId: null,
          });
          expect(
            await store.tasks.lastReturnReason(tx, stored.task.id, 'implementation', attempt + 1),
          ).toEqual({ reason: `round ${attempt}`, originalChars });
        }
      });

      it('refuses a cut length that is not a positive length beside a reason', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          causedByEventId: null,
        });
        // The last statement of the case: a refused write aborts a PostgreSQL transaction.
        await expect(
          store.tasks.recordStageExited(tx, {
            taskId: stored.task.id,
            stage: 'ci_gate',
            attempt: 1,
            state: 'returned',
            outcome: 'returned',
            returnReason: 'round 1',
            returnedTo: 'implementation',
            returnReasonOriginalChars: 0,
          }),
        ).rejects.toThrow();
      });

      /**
       * WP-46 (backlog 160): an escalation closes only a row nothing closed first. Observable
       * through the port as the return reason a row carries: a return the escalation came after
       * is still the finding the target is served, and the escalation's own reason on an open row
       * is never served as feedback to anybody.
       */
      it('closes a parked stage only while it is open, and never as a return', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'code_review',
          attempt: 1,
          causedByEventId: null,
        });
        await store.tasks.recordStageExited(tx, {
          taskId: stored.task.id,
          stage: 'code_review',
          attempt: 1,
          state: 'returned',
          outcome: 'returned',
          returnReason: 'the footer rounds twice',
          returnedTo: 'implementation',
        });
        // Already closed: the escalation leaves it as it was.
        await store.tasks.closeOpenStage(tx, {
          taskId: stored.task.id,
          stage: 'code_review',
          attempt: 1,
          outcome: 'escalated',
          reason: 'the loop is spent',
        });
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'implementation',
          attempt: 2,
          causedByEventId: null,
        });
        expect(await store.tasks.lastReturnReason(tx, stored.task.id, 'implementation', 2)).toEqual(
          {
            reason: 'the footer rounds twice',
            originalChars: null,
          },
        );

        // Open: closed `failed` with the escalation's reason — which is not a return.
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          causedByEventId: null,
        });
        await store.tasks.closeOpenStage(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          outcome: 'undecided',
          reason: 'the gate could not be decided',
        });
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 2,
          causedByEventId: null,
        });
        expect(await store.tasks.lastReturnReason(tx, stored.task.id, 'ci_gate', 2)).toBeNull();
      });

      it('answers a stage attempt’s entry instant and whether it is open, and nothing for an attempt with no row (WP-136)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        expect(await store.tasks.stageAttemptEntry(tx, stored.task.id, 'ci_gate', 1)).toBeNull();
        const before = Date.now();
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          causedByEventId: null,
        });
        const open = await store.tasks.stageAttemptEntry(tx, stored.task.id, 'ci_gate', 1);
        expect(open?.open).toBe(true);
        // The database's clock (`clock_timestamp()`; the memory store's `now`, `Date.now` here):
        // an instant, near this test's, which is all the CI gate's wait reads off it.
        const entered = Date.parse(open?.enteredAt ?? '');
        expect(Math.abs(entered - before)).toBeLessThan(60_000);
        expect(new Date(entered).toISOString()).toBe(open?.enteredAt);

        await store.tasks.closeOpenStage(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          outcome: 'undecided',
          reason: 'the gate could not be decided',
        });
        expect(await store.tasks.stageAttemptEntry(tx, stored.task.id, 'ci_gate', 1)).toEqual({
          open: false,
          enteredAt: open?.enteredAt,
          ciEnding: null,
        });
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 2,
          causedByEventId: null,
        });
        expect((await store.tasks.stageAttemptEntry(tx, stored.task.id, 'ci_gate', 2))?.open).toBe(
          true,
        );
        expect((await store.tasks.stageAttemptEntry(tx, stored.task.id, 'ci_gate', 1))?.open).toBe(
          false,
        );
      });

      /**
       * S-28.10 (TD-029's amendment C): one row per subject while it is out of sync — a second
       * failure replaces the figures and counts one more attempt; a success clears it.
       */
      it('records, re-records and clears a subject out of sync (S-28.10)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const failure = {
          subject: 'ticket_status' as const,
          slot: 'in_review',
          target: 'In Review',
          observed: 'Doing',
          available: ['Ready for Merge', 'Finished'],
          reason: 'no transition to "In Review" exists in this workflow',
          reason_code: 'invalid_request',
          failed_at: '2026-06-01T09:00:00.000Z',
        };
        expect(await store.tasks.providerSync(tx, stored.task.id)).toEqual([]);
        await store.tasks.recordProviderSyncFailure(tx, stored.task.id, failure);
        await store.tasks.recordProviderSyncFailure(tx, stored.task.id, {
          ...failure,
          observed: 'Ready for Merge',
          failed_at: '2026-06-01T09:05:00.000Z',
        });
        expect(await store.tasks.providerSync(tx, stored.task.id)).toEqual([
          {
            ...failure,
            observed: 'Ready for Merge',
            failed_at: '2026-06-01T09:05:00.000Z',
            attempts: 2,
          },
        ]);
        expect(await store.tasks.clearProviderSync(tx, stored.task.id, 'merge_request_draft')).toBe(
          false,
        );
        expect(await store.tasks.clearProviderSync(tx, stored.task.id, 'ticket_status')).toBe(true);
        expect(await store.tasks.providerSync(tx, stored.task.id)).toEqual([]);
      });

      /**
       * S-28.1 (M28 ruling 4): a resume re-enters a paused attempt in place only when it has **no**
       * run, and moves the open row's entry instant; a closed row is never re-opened.
       */
      it('counts an attempt’s runs, and re-enters an open row only (S-28.1)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const stage = 'implementation' as Slug;
        expect(await store.tasks.stageAttemptRuns(tx, stored.task.id, stage, 1)).toBe(0);
        expect(
          await store.tasks.reenterOpenStage(tx, {
            taskId: stored.task.id,
            stage,
            attempt: 1,
            causedByEventId: null,
          }),
        ).toBe(false);
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage,
          attempt: 1,
          causedByEventId: null,
        });
        expect(await store.tasks.stageAttemptRuns(tx, stored.task.id, stage, 1)).toBe(0);
        expect(
          await store.tasks.reenterOpenStage(tx, {
            taskId: stored.task.id,
            stage,
            attempt: 1,
            causedByEventId: null,
          }),
        ).toBe(true);
        expect((await store.tasks.stageAttemptEntry(tx, stored.task.id, stage, 1))?.open).toBe(
          true,
        );
        await store.runs.insert(tx, {
          id: nextId(),
          taskId: stored.task.id,
          projectId,
          stage,
          role: 'developer',
          mode: 'normal',
          attempt: 1,
          model: 'claude-opus-5',
          effort: 'medium',
          promptVersion: 'basic@1+developer',
          systemPrompt: null,
          userPrompt: null,
          redactionCount: 0,
          contextPack: null,
          settings: null,
          reserveUsd: null,
          promptsWithheld: null,
          providerMode: 'api',
          status: 'cancelled',
          terminalReason: 'cancelled',
          sessionId: null,
          numTurns: 0,
          usage: null,
          cost: null,
          wallMs: 0,
          createdAt: '2026-06-01T09:00:00.000Z',
          startedAt: null,
        });
        // Any run counts, a cancelled one that never started included; another attempt has none.
        expect(await store.tasks.stageAttemptRuns(tx, stored.task.id, stage, 1)).toBe(1);
        expect(await store.tasks.stageAttemptRuns(tx, stored.task.id, stage, 2)).toBe(0);
        await store.tasks.closeOpenStage(tx, {
          taskId: stored.task.id,
          stage,
          attempt: 1,
          outcome: 'escalated',
          reason: 'stopped for a person',
        });
        expect(
          await store.tasks.reenterOpenStage(tx, {
            taskId: stored.task.id,
            stage,
            attempt: 1,
            causedByEventId: null,
          }),
        ).toBe(false);
        expect((await store.tasks.stageAttemptEntry(tx, stored.task.id, stage, 1))?.open).toBe(
          false,
        );
      });

      /**
       * Backlog 1078: `ci_pending_read` has one writer, which writes **only an open row**, and a
       * closed attempt keeps its last read for the next attempt's first read to compare with.
       */
      it('records a CI gate attempt’s pending read on its open row only, and answers the previous attempt’s last read (backlog 1078)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const read = {
          pipeline_id: '3038234623',
          pipeline_url: 'https://gitlab.example.test/acme/api/-/pipelines/3038234623',
          head_sha: '1'.repeat(40),
          status: 'manual' as const,
          held_job: 'sentry-release-commit',
          held_job_url: 'https://gitlab.example.test/acme/api/-/jobs/9003',
          draft: true,
          checked_at: '2026-11-06T19:58:00.000Z',
          timeout_minutes: 60,
        };
        const key = (attempt: number) => ({ taskId: stored.task.id, stage: 'ci_gate', attempt });
        // No row: nothing written, nothing to compare with.
        expect(await store.tasks.recordCiPendingRead(tx, key(1), read)).toBe(false);
        expect(await store.tasks.ciPendingReadOf(tx, stored.task.id, 'ci_gate', 1)).toBeNull();
        expect(await store.tasks.recordCiEnding(tx, key(1), 'ci_timed_out')).toBe(false);
        expect(
          await store.tasks.previousCiPendingRead(tx, stored.task.id, 'ci_gate', 2),
        ).toBeNull();

        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          causedByEventId: null,
        });
        expect(await store.tasks.recordCiPendingRead(tx, key(1), null)).toBe(true);
        expect(
          await store.tasks.previousCiPendingRead(tx, stored.task.id, 'ci_gate', 2),
        ).toBeNull();
        expect(await store.tasks.recordCiPendingRead(tx, key(1), read)).toBe(true);
        const later = { ...read, checked_at: '2026-11-06T20:27:30.000Z' };
        expect(await store.tasks.recordCiPendingRead(tx, key(1), later)).toBe(true);
        // A read never answers for its own attempt, only for a later one: its own is ciPendingReadOf.
        expect(
          await store.tasks.previousCiPendingRead(tx, stored.task.id, 'ci_gate', 1),
        ).toBeNull();
        expect(await store.tasks.ciPendingReadOf(tx, stored.task.id, 'ci_gate', 1)).toEqual(later);
        // The wait's ending is written while the row is open (the settlement, before it closes).
        expect(await store.tasks.recordCiEnding(tx, key(1), 'ci_timed_out')).toBe(true);
        expect(await store.tasks.previousCiPendingRead(tx, stored.task.id, 'ci_gate', 2)).toEqual(
          later,
        );

        await store.tasks.closeOpenStage(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          outcome: 'undecided',
          reason: 'the gate timed out',
        });
        // Closed: a stale job's write is refused and the last read is kept.
        expect(
          await store.tasks.recordCiPendingRead(tx, key(1), { ...read, status: 'running' }),
        ).toBe(false);
        expect(await store.tasks.recordCiEnding(tx, key(1), 'ci_held_unchanged')).toBe(false);
        expect(await store.tasks.ciPendingReadOf(tx, stored.task.id, 'ci_gate', 1)).toEqual(later);
        // BACKLOG 1658: the closed attempt answers how the wait ended it — what a late pipeline
        // result asks before it resumes the task — and an attempt with no ending answers null.
        expect(
          (await store.tasks.stageAttemptEntry(tx, stored.task.id, 'ci_gate', 1))?.ciEnding,
        ).toBe('ci_timed_out');
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 2,
          causedByEventId: null,
        });
        expect(await store.tasks.previousCiPendingRead(tx, stored.task.id, 'ci_gate', 2)).toEqual(
          later,
        );
        // Attempt 2's own read does not touch attempt 1's, and another stage's rows are not read.
        expect(
          await store.tasks.recordCiPendingRead(tx, key(2), { ...read, pipeline_id: '3038234624' }),
        ).toBe(true);
        expect(await store.tasks.previousCiPendingRead(tx, stored.task.id, 'ci_gate', 2)).toEqual(
          later,
        );
        expect(await store.tasks.previousCiPendingRead(tx, stored.task.id, 'ci_gate', 3)).toEqual({
          ...read,
          pipeline_id: '3038234624',
        });
        expect(
          await store.tasks.previousCiPendingRead(tx, stored.task.id, 'rebase_gate', 3),
        ).toBeNull();
      });

      /**
       * S-27.2 (TD-036 decision 5): `ci_manual_not_run` has one writer, which writes only the
       * stage's open row — of the named attempt, or whichever is open for a pipeline's event — and
       * the read answers the latest **passed** attempt's value.
       */
      it('records what a CI pass left unstarted on the open row only, and reads the latest passed attempt’s (S-27.2)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const value = {
          pipeline_id: '3038234623',
          pipeline_url: 'https://gitlab.example.test/acme/api/-/pipelines/3038234623',
          pipeline_status: 'manual' as const,
          jobs: [
            {
              name: 'sentry-release-commit',
              stage: 'release',
              url: 'https://gitlab.example.test/acme/api/-/jobs/9003',
            },
          ],
          checked_at: '2026-11-07T09:00:00.000Z',
        };
        const entry = (attempt?: number) => ({
          taskId: stored.task.id,
          stage: 'ci_gate',
          ...(attempt === undefined ? {} : { attempt }),
        });
        // No row: nothing written, nothing read.
        expect(await store.tasks.recordCiManualNotRun(tx, entry(1), value)).toBe(false);
        expect(await store.tasks.latestCiManualNotRun(tx, stored.task.id, 'ci_gate')).toBeNull();

        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          causedByEventId: null,
        });
        // Another attempt's number does not reach the open row; no attempt (an event) does.
        expect(await store.tasks.recordCiManualNotRun(tx, entry(2), value)).toBe(false);
        expect(await store.tasks.recordCiManualNotRun(tx, entry(), value)).toBe(true);
        // Open: not a passed attempt yet.
        expect(await store.tasks.latestCiManualNotRun(tx, stored.task.id, 'ci_gate')).toBeNull();
        await store.tasks.recordStageExited(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          state: 'completed',
          outcome: 'protected_paths_clean',
          returnReason: null,
          returnedTo: null,
        });
        expect(await store.tasks.latestCiManualNotRun(tx, stored.task.id, 'ci_gate')).toEqual(
          value,
        );
        // Closed: a late write is refused and the value kept.
        expect(
          await store.tasks.recordCiManualNotRun(tx, entry(1), { ...value, pipeline_id: '1' }),
        ).toBe(false);

        // A send-back after the pass (the code review returned the task): the pass is no longer
        // the task's current one, so the workpad says nothing about it (the security review of #114).
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'code_review',
          attempt: 1,
          causedByEventId: null,
        });
        expect(await store.tasks.latestCiManualNotRun(tx, stored.task.id, 'ci_gate')).toEqual(
          value,
        );
        await store.tasks.recordStageExited(tx, {
          taskId: stored.task.id,
          stage: 'code_review',
          attempt: 1,
          state: 'returned',
          outcome: 'returned',
          returnReason: 'requested changes',
          returnedTo: 'implementation',
        });
        expect(await store.tasks.latestCiManualNotRun(tx, stored.task.id, 'ci_gate')).toBeNull();
        // A later attempt that is open: not the pass either; then it passes with nothing left.
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 2,
          causedByEventId: null,
        });
        expect(await store.tasks.latestCiManualNotRun(tx, stored.task.id, 'ci_gate')).toBeNull();
        const second = { ...value, pipeline_id: '3038234624' };
        expect(await store.tasks.recordCiManualNotRun(tx, entry(2), second)).toBe(true);
        await store.tasks.recordStageExited(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 2,
          state: 'completed',
          outcome: 'protected_paths_clean',
          returnReason: null,
          returnedTo: null,
        });
        // The new pass, after the send-back, is the current one again.
        expect(await store.tasks.latestCiManualNotRun(tx, stored.task.id, 'ci_gate')).toEqual(
          second,
        );
        // A value outside the schema is refused at the write.
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 3,
          causedByEventId: null,
        });
        await expect(
          store.tasks.recordCiManualNotRun(tx, entry(3), {
            ...value,
            pipeline_url: 'javascript:alert(1)',
          }),
        ).rejects.toThrow();
      });

      /**
       * S-28.7 (migration 0112): `ci_manual_started` has one writer, the `ci_play_manual` duty —
       * one entry per job id on the attempt's open row, replaced by a later write for the same id,
       * refused on a closed row and refused (never cut) outside the schema.
       */
      it('records the manual jobs the platform started, one entry per job id, on the open row only (S-28.7)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const entry = (attempt: number) => ({ taskId: stored.task.id, stage: 'ci_gate', attempt });
        const started = {
          job_id: '9071',
          pipeline_id: '907',
          name: 'build_composer',
          url: 'https://gitlab.example.test/acme/api/-/jobs/9071',
          at: '2026-11-10T09:00:00.000Z',
          outcome: 'started' as const,
        };
        expect(await store.tasks.recordCiManualStarted(tx, entry(1), started)).toBe(false);
        expect(await store.tasks.ciManualStartedOf(tx, stored.task.id, 'ci_gate', 1)).toBeNull();
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          causedByEventId: null,
        });
        expect(await store.tasks.recordCiManualStarted(tx, entry(2), started)).toBe(false);
        expect(await store.tasks.recordCiManualStarted(tx, entry(1), started)).toBe(true);
        const refused = {
          ...started,
          job_id: '9074',
          name: 'codeception',
          outcome: 'refused' as const,
        };
        expect(await store.tasks.recordCiManualStarted(tx, entry(1), refused)).toBe(true);
        // The same job id again replaces its entry rather than adding a second.
        const again = { ...started, at: '2026-11-10T09:01:00.000Z' };
        expect(await store.tasks.recordCiManualStarted(tx, entry(1), again)).toBe(true);
        expect(await store.tasks.ciManualStartedOf(tx, stored.task.id, 'ci_gate', 1)).toEqual([
          refused,
          again,
        ]);
        // Outside the schema — a name of provider text where an id goes — is refused at the write.
        await expect(
          store.tasks.recordCiManualStarted(tx, entry(1), { ...started, job_id: 'build_composer' }),
        ).rejects.toThrow();
        await store.tasks.recordStageExited(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          state: 'completed',
          outcome: 'protected_paths_clean',
          returnReason: null,
          returnedTo: null,
        });
        // Closed: a late write is refused and the value kept, and still read.
        expect(
          await store.tasks.recordCiManualStarted(tx, entry(1), { ...started, job_id: '1' }),
        ).toBe(false);
        expect(await store.tasks.ciManualStartedOf(tx, stored.task.id, 'ci_gate', 1)).toEqual([
          refused,
          again,
        ]);
      });

      it('refuses to record a CI read its schema does not admit (backlog 1078)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'ci_gate',
          attempt: 1,
          causedByEventId: null,
        });
        const hostile = {
          pipeline_id: '1',
          pipeline_url: 'javascript:alert(1)',
          head_sha: '1'.repeat(40),
          status: 'manual' as const,
          held_job: null,
          held_job_url: null,
          draft: false,
          checked_at: '2026-11-06T19:58:00.000Z',
          timeout_minutes: null,
        };
        await expect(
          store.tasks.recordCiPendingRead(
            tx,
            { taskId: stored.task.id, stage: 'ci_gate', attempt: 1 },
            hostile,
          ),
        ).rejects.toThrow();
        expect(
          await store.tasks.previousCiPendingRead(tx, stored.task.id, 'ci_gate', 2),
        ).toBeNull();
        // …nor an ending outside the vocabulary, which the task read would refuse.
        await expect(
          store.tasks.recordCiEnding(
            tx,
            { taskId: stored.task.id, stage: 'ci_gate', attempt: 1 },
            'ci_gave_up' as never,
          ),
        ).rejects.toThrow();
      });

      it('has no signatures and no reason for a stage that has not run', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        expect(
          await store.tasks.recentStageSignatures(tx, stored.task.id, 'code_review', 3),
        ).toEqual([]);
        expect(await store.tasks.lastReturnReason(tx, stored.task.id, 'code_review', 1)).toBeNull();
      });
    });

    /**
     * WP-55 (PROGRESS backlog 67): **which** reason a re-run stage is given.
     *
     * Every case is written as the pipeline writes rows — the returning stage's attempt closed with
     * its target, then the target's next attempt entered — so the read is asked the question the
     * stage executor asks: *the finding attempt `n` of this stage was sent back to fix*.
     */
    describe('the return reason a re-run stage is served', () => {
      const enter = (taskId: Id, stage: string, attempt: number) =>
        store.tasks.recordStageEntered(tx, { taskId, stage, attempt, causedByEventId: null });
      const complete = (taskId: Id, stage: string, attempt: number) =>
        store.tasks.recordStageExited(tx, {
          taskId,
          stage,
          attempt,
          state: 'completed',
          outcome: 'approve',
          returnReason: null,
          returnedTo: null,
        });
      const returnFrom = (taskId: Id, stage: string, attempt: number, to: string, reason: string) =>
        store.tasks.recordStageExited(tx, {
          taskId,
          stage,
          attempt,
          state: 'returned',
          outcome: 'returned',
          returnReason: reason,
          returnedTo: to,
        });

      it('is the finding of the stage that returned, not this stage’s own last complaint', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'architecture', 1);
        await complete(id, 'architecture', 1);
        await enter(id, 'implementation', 1);
        // Implementation complains about the plan: its own sentence, on its own row.
        await returnFrom(id, 'implementation', 1, 'architecture', 'the plan names no migration');
        await enter(id, 'architecture', 2);
        expect(await store.tasks.lastReturnReason(tx, id, 'architecture', 2)).toEqual({
          reason: 'the plan names no migration',
          originalChars: null,
        });
        await complete(id, 'architecture', 2);
        await enter(id, 'implementation', 2);
        await complete(id, 'implementation', 2);
        await enter(id, 'code_review', 1);
        await returnFrom(id, 'code_review', 1, 'implementation', 'the footer rounds twice');
        await enter(id, 'implementation', 3);

        // Before WP-55 this answered `'the plan names no migration'`: implementation's own words.
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 3)).toEqual({
          reason: 'the footer rounds twice',
          originalChars: null,
        });
        expect(await store.tasks.lastReturnReason(tx, id, 'code_review', 2)).toBeNull();
      });

      /**
       * WP-152 (PROGRESS backlog 491, migration 0086): a person's return out of an escalation at a
       * gate closes **the same row** the gate's spent loop closed, so `recordStageExited` writes the
       * person's note over the gate's excerpt. `attachReturnReason` moves the excerpt aside first,
       * and the next attempt is served both — on both stores alike (rule 1).
       */
      it('keeps a gate’s last failure through a person’s return on the same row (WP-152)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'implementation', 1);
        await complete(id, 'implementation', 1);
        await enter(id, 'ci_gate', 1);
        // Nothing to move from an open row.
        expect(
          await store.tasks.attachReturnReason(tx, {
            taskId: id,
            stage: 'ci_gate',
            attempt: 1,
            send: true,
          }),
        ).toBe(false);
        // The spent `ci_fix` loop: the gate's excerpt, cut by the gate, on its own attempt.
        await store.tasks.recordStageExited(tx, {
          taskId: id,
          stage: 'ci_gate',
          attempt: 1,
          state: 'returned',
          outcome: 'returned',
          returnReason:
            'pipeline p-1 failed: phpstan\nLog of the failing job phpstan, redacted:\nerror',
          returnedTo: 'implementation',
          returnReasonOriginalChars: 20_657,
        });
        expect(
          await store.tasks.attachReturnReason(tx, {
            taskId: id,
            stage: 'ci_gate',
            attempt: 1,
            send: true,
          }),
        ).toBe(true);
        // The person's return: the same `(task, stage, attempt)`, their note as the reason.
        await store.tasks.recordStageExited(tx, {
          taskId: id,
          stage: 'ci_gate',
          attempt: 1,
          state: 'returned',
          outcome: 'escalated',
          returnReason: 'fix phpstan and open the merge request',
          returnedTo: 'implementation',
        });
        await enter(id, 'implementation', 2);
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 2)).toEqual({
          reason: 'fix phpstan and open the merge request',
          originalChars: null,
          attached: {
            reason:
              'pipeline p-1 failed: phpstan\nLog of the failing job phpstan, redacted:\nerror',
            originalChars: 20_657,
          },
        });
      });

      /**
       * WP-152 round 1 (the orchestrator's ruling on ruling (a)): the excerpt is kept whatever the
       * person chose, and the box decides only whether the next attempt is served it. An empty
       * reason is no reason — nothing moves, as the read projection publishes nothing for one.
       */
      it('keeps an unticked gate’s failure without serving it, and moves no empty reason (WP-152)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'implementation', 1);
        await complete(id, 'implementation', 1);
        await enter(id, 'ci_gate', 1);
        await returnFrom(id, 'ci_gate', 1, 'implementation', '');
        expect(
          await store.tasks.attachReturnReason(tx, {
            taskId: id,
            stage: 'ci_gate',
            attempt: 1,
            send: true,
          }),
        ).toBe(false);
        await enter(id, 'ci_gate', 2);
        await returnFrom(id, 'ci_gate', 2, 'implementation', 'pipeline p-2 failed: test:unit');
        expect(
          await store.tasks.attachReturnReason(tx, {
            taskId: id,
            stage: 'ci_gate',
            attempt: 2,
            send: false,
          }),
        ).toBe(true);
        await returnFrom(id, 'ci_gate', 2, 'implementation', 'the person’s note, alone');
        await enter(id, 'implementation', 2);
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 2)).toEqual({
          reason: 'the person’s note, alone',
          originalChars: null,
        });
      });

      it('moves nothing from a row a return did not close, and attaches nothing unasked (WP-152)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'implementation', 1);
        await complete(id, 'implementation', 1);
        await enter(id, 'ci_gate', 1);
        // An escalation's close: `failed`, the escalation's sentence, no target.
        await store.tasks.closeOpenStage(tx, {
          taskId: id,
          stage: 'ci_gate',
          attempt: 1,
          outcome: 'undecided',
          reason: 'the CI gate could not decide',
        });
        expect(
          await store.tasks.attachReturnReason(tx, {
            taskId: id,
            stage: 'ci_gate',
            attempt: 1,
            send: true,
          }),
        ).toBe(false);
        // A row that does not exist moves nothing either.
        expect(
          await store.tasks.attachReturnReason(tx, {
            taskId: id,
            stage: 'ci_gate',
            attempt: 9,
            send: true,
          }),
        ).toBe(false);
        // Without the move, a person's note over a gate's return is all the next attempt is served.
        await enter(id, 'ci_gate', 2);
        await returnFrom(id, 'ci_gate', 2, 'implementation', 'pipeline p-2 failed: test:unit');
        await returnFrom(id, 'ci_gate', 2, 'implementation', 'the person’s note');
        await enter(id, 'implementation', 2);
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 2)).toEqual({
          reason: 'the person’s note',
          originalChars: null,
        });
      });

      it('is nothing for an attempt entered forward, after the loop that carried a finding', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'implementation', 1);
        await complete(id, 'implementation', 1);
        await enter(id, 'ci_gate', 1);
        await returnFrom(id, 'ci_gate', 1, 'implementation', 'pipeline p-1 failed: test:unit');
        await enter(id, 'implementation', 2);
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 2)).toEqual({
          reason: 'pipeline p-1 failed: test:unit',
          originalChars: null,
        });
        // Implementation now sends the task back to architecture, and architecture advances: the
        // third implementation attempt is entered **forward**, and the CI finding was answered.
        await returnFrom(id, 'implementation', 2, 'architecture', 'the plan names no migration');
        await enter(id, 'architecture', 1);
        await complete(id, 'architecture', 1);
        await enter(id, 'implementation', 3);
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 3)).toBeNull();
      });

      it('is the newest return when two loops targeted the same stage', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'implementation', 1);
        await complete(id, 'implementation', 1);
        await enter(id, 'ci_gate', 1);
        await returnFrom(id, 'ci_gate', 1, 'implementation', 'pipeline p-1 failed: test:unit');
        await enter(id, 'implementation', 2);
        await complete(id, 'implementation', 2);
        await enter(id, 'code_review', 1);
        await returnFrom(id, 'code_review', 1, 'implementation', 'the footer rounds twice');
        await enter(id, 'implementation', 3);
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 3)).toEqual({
          reason: 'the footer rounds twice',
          originalChars: null,
        });
        // And the second attempt's question is still answered the way it was when it ran.
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 2)).toEqual({
          reason: 'pipeline p-1 failed: test:unit',
          originalChars: null,
        });
      });

      it('is the human’s note when the task is returned to the stage it is at', async () => {
        // `returnToStageCommand`/`reworkStageCommand` take the current stage as `from`, and nothing
        // refuses `to === from`: a task escalated at implementation, reworked there with a note.
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'implementation', 1);
        await returnFrom(id, 'implementation', 1, 'implementation', 'use the existing helper');
        await enter(id, 'implementation', 2);
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 2)).toEqual({
          reason: 'use the existing helper',
          originalChars: null,
        });
        // And it is not resurrected by a later forward entry.
        await complete(id, 'implementation', 2);
        await enter(id, 'implementation', 3);
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 3)).toBeNull();
      });

      /**
       * WP-83 (backlog 159's stale-artifact half): the return names the artifact **the returning
       * attempt produced**, by link — which is the verdict that caused it — and nothing for a return
       * no artifact caused, however many verdicts the task carries.
       */
      it('names the artifact the returning attempt produced, and none for a return nothing produced', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        const runOf = async (stage: string, attempt: number, role: 'reviewer' | 'developer') => {
          const runId = nextId();
          await store.runs.insert(tx, {
            id: runId,
            taskId: id,
            projectId,
            stage,
            role,
            mode: 'normal',
            attempt,
            model: 'claude-opus-5',
            effort: 'medium',
            promptVersion: `basic@1+${role}`,
            systemPrompt: null,
            userPrompt: null,
            redactionCount: 0,
            contextPack: null,
            settings: null,
            reserveUsd: null,
            promptsWithheld: null,
            providerMode: 'api',
            status: 'running',
            terminalReason: null,
            sessionId: null,
            numTurns: 0,
            usage: null,
            cost: null,
            wallMs: 0,
            createdAt: '2026-06-01T09:00:00.000Z',
            startedAt: '2026-06-01T09:00:01.000Z',
          });
          return runId;
        };
        const verdict = async (
          version: number,
          runId: Id,
          type: 'ReviewVerdict' | 'ImplementationNotes' = 'ReviewVerdict',
        ) =>
          store.artifacts.insert(tx, {
            id: nextId(),
            taskId: id,
            type,
            version,
            markdown: null,
            data: { verdict: 'request_changes', summary: `round ${version}`, findings: [] },
            schemaVersion: '1',
            producedByRunId: runId,
            redactionCount: 0,
            createdAt: '2026-06-01T09:00:02.000Z',
          });

        await enter(id, 'implementation', 1);
        await complete(id, 'implementation', 1);
        await enter(id, 'code_review', 1);
        const reviewRun = await runOf('code_review', 1, 'reviewer');
        await verdict(1, reviewRun);
        // Review round 1: the same attempt also produced another type at a higher version, which
        // is not a cause — the read is of verdicts only.
        await verdict(5, reviewRun, 'ImplementationNotes');
        await returnFrom(id, 'code_review', 1, 'implementation', '[summary] round 1');
        await enter(id, 'implementation', 2);
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 2)).toEqual({
          reason: '[summary] round 1',
          originalChars: null,
          cause: { type: 'ReviewVerdict', version: 1 },
        });

        // A CI return: the gate produced nothing, so the return names nothing — the review's
        // verdict is still the task's latest `ReviewVerdict`, and it is not this return's cause.
        await complete(id, 'implementation', 2);
        await enter(id, 'ci_gate', 1);
        await returnFrom(id, 'ci_gate', 1, 'implementation', 'pipeline p-2 failed: test:unit');
        await enter(id, 'implementation', 3);
        const ci = await store.tasks.lastReturnReason(tx, id, 'implementation', 3);
        expect(ci).toEqual({ reason: 'pipeline p-2 failed: test:unit', originalChars: null });
        expect(ci?.cause).toBeUndefined();

        // A human's return from a review attempt that has produced nothing yet names nothing
        // either, although an earlier attempt of the same stage did produce a verdict.
        await complete(id, 'implementation', 3);
        await enter(id, 'code_review', 2);
        await runOf('code_review', 2, 'reviewer');
        await returnFrom(id, 'code_review', 2, 'implementation', 'a human: split the PR');
        await enter(id, 'implementation', 4);
        expect(
          (await store.tasks.lastReturnReason(tx, id, 'implementation', 4))?.cause,
        ).toBeUndefined();
        // …and the second attempt's question is still answered the way it was when it ran.
        expect((await store.tasks.lastReturnReason(tx, id, 'implementation', 2))?.cause).toEqual({
          type: 'ReviewVerdict',
          version: 1,
        });
      });

      it('is never the reason an attempt failed with — that is an escalation, not feedback', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'implementation', 1);
        await store.tasks.recordStageExited(tx, {
          taskId: id,
          stage: 'implementation',
          attempt: 1,
          state: 'failed',
          outcome: 'failed',
          returnReason: 'the run could not be started (LauncherUnavailable)',
          returnedTo: null,
        });
        await enter(id, 'implementation', 2);
        expect(await store.tasks.lastReturnReason(tx, id, 'implementation', 2)).toBeNull();
      });

      it('refuses a return with no target, and a target on a row that is not a return', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'code_review', 1);
        await expect(
          store.tasks.recordStageExited(tx, {
            taskId: id,
            stage: 'code_review',
            attempt: 1,
            state: 'returned',
            outcome: 'returned',
            returnReason: 'the footer rounds twice',
            returnedTo: null,
          }),
        ).rejects.toThrow(/a return names its target/);
        await expect(
          store.tasks.recordStageExited(tx, {
            taskId: id,
            stage: 'code_review',
            attempt: 1,
            state: 'completed',
            outcome: 'approve',
            returnReason: null,
            returnedTo: 'implementation',
          }),
        ).rejects.toThrow(/a return names its target/);
      });

      it('refuses a state outside the contracts’ vocabulary', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await enter(stored.task.id, 'code_review', 1);
        await expect(
          store.tasks.recordStageExited(tx, {
            taskId: stored.task.id,
            stage: 'code_review',
            attempt: 1,
            state: 'exited' as never,
            outcome: 'approve',
            returnReason: null,
            returnedTo: null,
          }),
        ).rejects.toThrow();
      });

      it('refuses an outcome outside the contracts’ vocabulary, on both writes (WP-73, backlog 213)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await enter(stored.task.id, 'code_review', 1);
        await expect(
          store.tasks.recordStageExited(tx, {
            taskId: stored.task.id,
            stage: 'code_review',
            attempt: 1,
            state: 'completed',
            outcome: 'looks good to me' as never,
            returnReason: null,
            returnedTo: null,
          }),
        ).rejects.toThrow();
        await expect(
          store.tasks.closeOpenStage(tx, {
            taskId: stored.task.id,
            stage: 'code_review',
            attempt: 1,
            outcome: 'looks good to me' as never,
            reason: 'x',
          }),
        ).rejects.toThrow();
        // The other side: a word of the vocabulary is written.
        await store.tasks.closeOpenStage(tx, {
          taskId: stored.task.id,
          stage: 'code_review',
          attempt: 1,
          outcome: 'escalated',
          reason: 'x',
        });
      });
    });

    /**
     * TD-040 decision 4 (S-32.1): the narrow read of attempt `n − 1` the CI gate's convergence asks
     * before the streak — the same answer from both stores, ordered by the write stamps (WP-55).
     */
    describe('the CI attempt before this one (TD-040)', () => {
      const SIGNATURE = `ci:failed:test:unit@${'b'.repeat(40)}`;
      const enter = (taskId: Id, stage: string, attempt: number) =>
        store.tasks.recordStageEntered(tx, { taskId, stage, attempt, causedByEventId: null });
      const sign = (taskId: Id, attempt: number, signature = SIGNATURE) =>
        store.tasks.recordStageSignature(tx, { taskId, stage: 'ci_gate', attempt, signature });
      const close = (
        taskId: Id,
        stage: string,
        attempt: number,
        state: 'completed' | 'returned' | 'failed',
      ) =>
        store.tasks.recordStageExited(tx, {
          taskId,
          stage,
          attempt,
          state,
          outcome: state === 'completed' ? 'approve' : state === 'returned' ? 'returned' : 'failed',
          returnReason: state === 'completed' ? null : `the ${stage} attempt ${attempt} ended`,
          returnedTo: state === 'returned' ? 'implementation' : null,
        });
      const developerRun = async (taskId: Id, attempt: number) => {
        const runId = nextId();
        await store.runs.insert(tx, {
          id: runId,
          taskId,
          projectId,
          stage: 'implementation',
          role: 'developer',
          mode: 'normal',
          attempt,
          model: 'claude-opus-5',
          effort: 'medium',
          promptVersion: 'basic@1+developer',
          systemPrompt: null,
          userPrompt: null,
          redactionCount: 0,
          contextPack: null,
          settings: null,
          reserveUsd: null,
          promptsWithheld: null,
          providerMode: 'api',
          status: 'running',
          terminalReason: null,
          sessionId: null,
          numTurns: 0,
          usage: null,
          cost: null,
          wallMs: 0,
          createdAt: '2026-06-01T09:00:00.000Z',
          startedAt: '2026-06-01T09:00:01.000Z',
        });
        return runId;
      };
      const notes = (taskId: Id, version: number, runId: Id, summary: unknown) =>
        store.artifacts.insert(tx, {
          id: nextId(),
          taskId,
          type: 'ImplementationNotes',
          version,
          markdown: null,
          data: { summary, deviations_from_plan: [] } as never,
          schemaVersion: '1',
          producedByRunId: runId,
          redactionCount: 0,
          createdAt: '2026-06-01T09:00:02.000Z',
        });

      it('answers attempt n − 1, the Implementation attempt completed in between and its own notes', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'implementation', 1);
        await notes(id, 1, await developerRun(id, 1), 'the first attempt');
        await close(id, 'implementation', 1, 'completed');
        await enter(id, 'ci_gate', 1);
        await sign(id, 1);
        await close(id, 'ci_gate', 1, 'returned');
        await enter(id, 'implementation', 2);
        const second = await developerRun(id, 2);
        await notes(id, 2, second, 'an older version of the second attempt');
        await notes(id, 3, second, 'only a person can fix the registry permission');
        await close(id, 'implementation', 2, 'completed');
        await enter(id, 'ci_gate', 2);

        expect(await store.tasks.previousCiAttempt(tx, id, 'ci_gate', 2)).toEqual({
          attempt: 1,
          signature: SIGNATURE,
          state: 'returned',
          returnedTo: 'implementation',
          completedTarget: {
            attempt: 2,
            notesSummary: 'only a person can fix the registry permission',
          },
        });
        // No attempt 0, and no row for another stage's attempts.
        expect(await store.tasks.previousCiAttempt(tx, id, 'ci_gate', 1)).toBeNull();
        expect(await store.tasks.previousCiAttempt(tx, id, 'rebase_gate', 2)).toBeNull();
      });

      it('answers no notes when the completed attempt left none, though an earlier attempt did — never the latest notes', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'implementation', 1);
        await notes(id, 1, await developerRun(id, 1), 'the first attempt said this');
        await close(id, 'implementation', 1, 'completed');
        await enter(id, 'ci_gate', 1);
        await sign(id, 1);
        await close(id, 'ci_gate', 1, 'returned');
        await enter(id, 'implementation', 2);
        await developerRun(id, 2);
        await close(id, 'implementation', 2, 'completed');
        await enter(id, 'ci_gate', 2);
        expect(
          (await store.tasks.previousCiAttempt(tx, id, 'ci_gate', 2))?.completedTarget,
        ).toEqual({ attempt: 2, notesSummary: null });
      });

      it('answers no completed target when the Implementation attempt in between did not complete', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'ci_gate', 1);
        await sign(id, 1);
        await close(id, 'ci_gate', 1, 'returned');
        await enter(id, 'implementation', 2);
        await close(id, 'implementation', 2, 'failed');
        // A person's hand-back at the gate: no Implementation attempt completed in the window.
        await enter(id, 'ci_gate', 2);
        expect(await store.tasks.previousCiAttempt(tx, id, 'ci_gate', 2)).toMatchObject({
          attempt: 1,
          state: 'returned',
          completedTarget: null,
        });
      });

      it('never counts an Implementation attempt that completed before attempt n − 1 exited', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'implementation', 1);
        await close(id, 'implementation', 1, 'completed');
        await enter(id, 'ci_gate', 1);
        await sign(id, 1);
        await close(id, 'ci_gate', 1, 'returned');
        await enter(id, 'ci_gate', 2);
        expect(
          (await store.tasks.previousCiAttempt(tx, id, 'ci_gate', 2))?.completedTarget,
        ).toBeNull();
      });

      it('never counts one completed after attempt n was entered', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'ci_gate', 1);
        await sign(id, 1);
        await close(id, 'ci_gate', 1, 'returned');
        await enter(id, 'ci_gate', 2);
        await enter(id, 'implementation', 2);
        await close(id, 'implementation', 2, 'completed');
        expect(
          (await store.tasks.previousCiAttempt(tx, id, 'ci_gate', 2))?.completedTarget,
        ).toBeNull();
      });

      it('answers a parked attempt n − 1 as it closed, with no target, and no notes for a summary that is not text', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const id = stored.task.id;
        await enter(id, 'ci_gate', 1);
        await sign(id, 1);
        await store.tasks.closeOpenStage(tx, {
          taskId: id,
          stage: 'ci_gate',
          attempt: 1,
          outcome: 'converged',
          reason: 'the same CI failure on a head the Developer did not change',
        });
        await enter(id, 'ci_gate', 2);
        expect(await store.tasks.previousCiAttempt(tx, id, 'ci_gate', 2)).toEqual({
          attempt: 1,
          signature: SIGNATURE,
          state: 'failed',
          returnedTo: null,
          completedTarget: null,
        });

        // A return whose target completed with notes that carry no string summary.
        await sign(id, 2);
        await close(id, 'ci_gate', 2, 'returned');
        await enter(id, 'implementation', 3);
        await notes(id, 1, await developerRun(id, 3), 42);
        await close(id, 'implementation', 3, 'completed');
        await enter(id, 'ci_gate', 3);
        expect(await store.tasks.previousCiAttempt(tx, id, 'ci_gate', 3)).toMatchObject({
          attempt: 2,
          completedTarget: { attempt: 3, notesSummary: null },
        });
      });
    });

    describe('artifacts', () => {
      it('versions each type independently and never overwrites', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        for (const version of [1, 2]) {
          expect(await store.artifacts.nextVersion(tx, stored.task.id, 'RefinedSpec')).toBe(
            version,
          );
          await store.artifacts.insert(tx, {
            id: nextId(),
            taskId: stored.task.id,
            type: 'RefinedSpec',
            version,
            markdown: null,
            data: { goal: `v${version}` },
            schemaVersion: '1',
            producedByRunId: null,
            redactionCount: 0,
            createdAt: '2026-06-01T09:00:00.000Z',
          });
        }
        expect(await store.artifacts.nextVersion(tx, stored.task.id, 'ImplementationPlan')).toBe(1);
        const latest = await store.artifacts.latest(tx, stored.task.id, 'RefinedSpec');
        expect(latest?.version).toBe(2);
        expect(latest?.data).toEqual({ goal: 'v2' });
        expect(await store.artifacts.listFor(tx, stored.task.id)).toHaveLength(2);
        expect(await store.artifacts.latest(tx, stored.task.id, 'RetroReport')).toBeNull();
      });

      /**
       * TD-012's only visible signal on this table (WP-52, migration 0038).
       *
       * Both directions, because one is half a test (standing rule 42): a row whose writer redacted
       * nothing reads **0**, and a row whose writer redacted two things reads **2**. The value the
       * column may never take from a writer is `null` — that spelling is reserved for a row written
       * before the column existed, and `NewArtifact` makes the count required so no caller can
       * claim it.
       */
      it('carries the redaction count back on every read, and 0 is a value rather than an absence', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await store.artifacts.insert(tx, {
          id: nextId(),
          taskId: stored.task.id,
          type: 'RefinedSpec',
          version: 1,
          markdown: null,
          data: { goal: 'nothing to hide' },
          schemaVersion: '1',
          producedByRunId: null,
          redactionCount: 0,
          createdAt: '2026-06-01T09:00:00.000Z',
        });
        await store.artifacts.insert(tx, {
          id: nextId(),
          taskId: stored.task.id,
          type: 'RefinedSpec',
          version: 2,
          markdown: null,
          data: { goal: '[REDACTED:integration:anthropic_api_key] twice' },
          schemaVersion: '1',
          producedByRunId: null,
          redactionCount: 2,
          createdAt: '2026-06-01T09:01:00.000Z',
        });
        const rows = await store.artifacts.listFor(tx, stored.task.id);
        expect(rows.map((row) => row.redactionCount)).toEqual([0, 2]);
        expect(
          (await store.artifacts.latest(tx, stored.task.id, 'RefinedSpec'))?.redactionCount,
        ).toBe(2);
      });
    });

    describe('runs', () => {
      it('records a run and its outcome, and totals them for the task', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        // The stage the run belongs to has to exist before the run does: `runs` has no `stage`
        // column and the adapter links `task_stage_id` to the `(task_id, stage, attempt)` row
        // (WP-15h). This is the order the pipeline produces — `task.stage.entered` writes the row,
        // then the `stage.execute` job inserts the run.
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'refinement' as Slug,
          attempt: 1,
          causedByEventId: null,
        });
        const runId = nextId();
        await store.runs.insert(tx, {
          id: runId,
          taskId: stored.task.id,
          projectId,
          stage: 'refinement',
          role: 'product_manager',
          mode: 'normal',
          attempt: 1,
          model: 'claude-opus-5',
          effort: 'medium',
          promptVersion: 'basic@1+product_manager',
          systemPrompt: null,
          userPrompt: null,
          redactionCount: 0,
          contextPack: null,
          settings: null,
          reserveUsd: null,
          promptsWithheld: null,
          providerMode: 'api',
          status: 'running',
          terminalReason: null,
          sessionId: null,
          numTurns: 0,
          usage: null,
          cost: null,
          wallMs: 0,
          createdAt: '2026-06-01T09:00:00.000Z',
          startedAt: '2026-06-01T09:00:01.000Z',
        });
        await store.runs.finish(tx, {
          runId,
          status: 'completed',
          terminalReason: 'success',
          sessionId: 'session-1',
          numTurns: 4,
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cache_read_tokens: 0,
          },
          cost: { usd: 0.25, is_estimate: false, price_list_id: null },
          wallMs: 1234,
        });

        const loaded = await store.runs.load(tx, runId);
        expect(loaded?.status).toBe('completed');
        // The instant the run started, stored as the caller gave it (WP-15i). It is what a run
        // ended from another process — `POST /api/runs/:id/cancel` — computes its wall time from,
        // and a store that answered `null` would make that a zero nobody measured.
        expect(loaded?.startedAt).toBe('2026-06-01T09:00:01.000Z');
        // The stage the caller passed comes back (WP-15h). It had never been asserted, and it had
        // never been true: the SQL adapter dropped the field on insert and answered `stage: null`
        // on load, so `RunRecord.stage` — a required field of the published DTO — had no source at
        // all. The value is not stored on `runs`; it is the joined `task_stages` row.
        expect(loaded?.stage).toBe('refinement');
        expect(loaded?.sessionId).toBe('session-1');
        expect(loaded?.cost?.usd).toBeCloseTo(0.25, 6);
        expect(loaded?.cost?.is_estimate).toBe(false);

        const totals = await store.runs.totalsFor(tx, stored.task.id);
        expect(totals.runs).toBe(1);
        expect(totals.costUsd).toBeCloseTo(0.25, 6);
        expect(totals.isEstimate).toBe(false);
        expect(totals.wallMs).toBe(1234);
      });

      /**
       * The other side of the same boundary (standing rule 42), and the reason the API refuses such
       * a row by name instead of inventing a stage for it: the stage is a **link** to a
       * `task_stages` row, so a run inserted for an attempt nobody entered has none. Asserting only
       * that the stage round-trips would leave an implementation free to store the caller's string
       * and answer it back without the row ever existing.
       */
      it('keeps no stage for a run whose stage attempt was never entered', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'refinement' as Slug,
          attempt: 1,
          causedByEventId: null,
        });
        const runId = nextId();
        await store.runs.insert(tx, {
          id: runId,
          taskId: stored.task.id,
          projectId,
          // Attempt 2 of a stage whose only entered attempt is 1.
          stage: 'refinement' as Slug,
          role: 'product_manager',
          mode: 'normal',
          attempt: 2,
          model: 'claude-opus-5',
          effort: 'medium',
          promptVersion: 'basic@1+product_manager',
          systemPrompt: null,
          userPrompt: null,
          redactionCount: 0,
          contextPack: null,
          settings: null,
          reserveUsd: null,
          promptsWithheld: null,
          providerMode: 'api',
          status: 'running',
          terminalReason: null,
          sessionId: null,
          numTurns: 0,
          usage: null,
          cost: null,
          wallMs: 0,
          createdAt: '2026-06-01T09:00:00.000Z',
          startedAt: '2026-06-01T09:00:01.000Z',
        });

        const loaded = await store.runs.load(tx, runId);
        expect(loaded?.attempt).toBe(2);
        expect(loaded?.stage).toBeNull();
      });

      /**
       * The predicate `RunRepository.finish` carries, from both sides (standing rule 42).
       *
       * It is what makes `POST /api/runs/:id/cancel` safe beside a running stage: two writers can
       * end one run and the row decides which of them did, so the loser writes nothing rather than
       * overwriting the human's decision with its own outcome. A store that ignored the predicate
       * would answer `true` twice here and the second `finish` would silently replace the first.
       */
      it('finishes a live run once, and answers false for a second finisher', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        await store.tasks.recordStageEntered(tx, {
          taskId: stored.task.id,
          stage: 'refinement' as Slug,
          attempt: 1,
          causedByEventId: null,
        });
        const runId = nextId();
        await store.runs.insert(tx, {
          id: runId,
          taskId: stored.task.id,
          projectId,
          stage: 'refinement' as Slug,
          role: 'product_manager',
          mode: 'normal',
          attempt: 1,
          model: 'claude-opus-5',
          effort: 'medium',
          promptVersion: 'basic@1+product_manager',
          systemPrompt: null,
          userPrompt: null,
          redactionCount: 0,
          contextPack: null,
          settings: null,
          reserveUsd: null,
          promptsWithheld: null,
          providerMode: 'api',
          status: 'running',
          terminalReason: null,
          sessionId: null,
          numTurns: 0,
          usage: null,
          cost: null,
          wallMs: 0,
          createdAt: '2026-06-01T09:00:00.000Z',
          startedAt: '2026-06-01T09:00:01.000Z',
        });

        const outcome = (status: 'cancelled' | 'completed') => ({
          runId,
          status,
          terminalReason: status === 'cancelled' ? ('cancelled' as const) : ('success' as const),
          sessionId: null,
          numTurns: 0,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cache_read_tokens: 0,
          },
          cost: { usd: 0, is_estimate: true, price_list_id: null },
          wallMs: 10,
        });

        expect(await store.runs.finish(tx, outcome('cancelled'))).toBe(true);
        expect(await store.runs.finish(tx, outcome('completed'))).toBe(false);
        // …and the second attempt changed nothing, which is the half a boolean alone would not say.
        const loaded = await store.runs.load(tx, runId);
        expect(loaded?.status).toBe('cancelled');
        expect(loaded?.terminalReason).toBe('cancelled');
      });

      /**
       * The late cost write and the lease, WP-47 — the two methods a run that ends **outside its
       * own process** needs.
       *
       * The seeding helper is shared because every case here is about a run in a particular state,
       * and the states are the whole subject: live, terminal-with-no-figure, terminal-with-a-figure.
       */
      /** A live run; its CLI spawn marker is written unless `marked` is `false` (WP-150). */
      const liveRun = async (
        options: { readonly marked?: boolean; readonly taskId?: Id } = {},
      ): Promise<Id> => {
        // WP-274: a second run on an existing task (the per-task offer index's cases).
        let taskId = options.taskId;
        if (taskId === undefined) {
          const stored = task();
          await store.tasks.insert(tx, stored);
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: 'refinement' as Slug,
            attempt: 1,
            causedByEventId: null,
          });
          taskId = stored.task.id;
        }
        const runId = nextId();
        await store.runs.insert(tx, {
          id: runId,
          taskId,
          projectId,
          stage: 'refinement' as Slug,
          role: 'product_manager',
          mode: 'normal',
          attempt: 1,
          model: 'claude-opus-5',
          effort: 'medium',
          promptVersion: 'basic@1+product_manager',
          systemPrompt: null,
          userPrompt: null,
          redactionCount: 0,
          contextPack: null,
          settings: null,
          reserveUsd: null,
          promptsWithheld: null,
          providerMode: 'api',
          status: 'running',
          terminalReason: null,
          sessionId: null,
          numTurns: 0,
          usage: null,
          cost: null,
          wallMs: 0,
          createdAt: '2026-06-01T09:00:00.000Z',
          startedAt: '2026-06-01T09:00:01.000Z',
        });
        if (options.marked !== false) {
          await store.runs.markCliSpawnRequested(tx, {
            runId,
            at: '2026-06-01T09:00:02.000Z' as IsoDateTime,
          });
        }
        return runId;
      };

      const MEASURED = {
        sessionId: 'session-1',
        numTurns: 4,
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_write_5m_tokens: 0,
          cache_write_1h_tokens: 0,
          cache_read_tokens: 0,
        },
        cost: { usd: 1.25, is_estimate: false, price_list_id: null },
        wallMs: 900,
      };

      it('stores no cost at all for a run finished without one, rather than a zero', async () => {
        const runId = await liveRun();
        // What the lease sweep writes: it ends the row and has no figure, and `{ usd: 0 }` there
        // would be published as a free run (standing rule 16).
        expect(
          await store.runs.finish(tx, {
            runId,
            status: 'failed',
            terminalReason: 'lease_expired',
            sessionId: null,
            numTurns: 0,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_write_5m_tokens: 0,
              cache_write_1h_tokens: 0,
              cache_read_tokens: 0,
            },
            cost: null,
            wallMs: 10,
          }),
        ).toBe(true);

        expect((await store.runs.load(tx, runId))?.cost).toBeNull();
      });

      /**
       * WP-144's bound: a stage entry's runs a `runner` stop handed back, counted from their own end
       * reasons. Per entry — `(task, stage, attempt)` — and nothing but `shutdown` counts.
       */
      it('counts the shutdown endings of one stage entry, and of nothing else (WP-144)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        for (const attempt of [1, 2]) {
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: 'refinement' as Slug,
            attempt,
            causedByEventId: null,
          });
        }
        const endedRun = async (attempt: number, terminalReason: 'shutdown' | 'crash') => {
          const runId = nextId();
          await store.runs.insert(tx, {
            id: runId,
            taskId: stored.task.id,
            projectId,
            stage: 'refinement' as Slug,
            role: 'product_manager',
            mode: 'normal',
            attempt,
            model: 'claude-opus-5',
            effort: 'medium',
            promptVersion: 'basic@1+product_manager',
            systemPrompt: null,
            userPrompt: null,
            redactionCount: 0,
            contextPack: null,
            settings: null,
            reserveUsd: null,
            promptsWithheld: null,
            providerMode: 'api',
            status: 'running',
            terminalReason: null,
            sessionId: null,
            numTurns: 0,
            usage: null,
            cost: null,
            wallMs: 0,
            createdAt: '2026-06-01T09:00:00.000Z',
            startedAt: '2026-06-01T09:00:01.000Z',
          });
          await store.runs.finish(tx, {
            runId,
            status: 'failed',
            terminalReason,
            sessionId: null,
            numTurns: 0,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_write_5m_tokens: 0,
              cache_write_1h_tokens: 0,
              cache_read_tokens: 0,
            },
            cost: null,
            wallMs: 10,
          });
        };
        await endedRun(1, 'shutdown');
        await endedRun(1, 'shutdown');
        await endedRun(1, 'crash');
        await endedRun(2, 'shutdown');
        const count = async (stage: string, attempt: number) =>
          store.runs.shutdownEndings(tx, {
            taskId: stored.task.id,
            stage: stage as Slug,
            attempt,
          });
        expect(await count('refinement', 1)).toBe(2);
        expect(await count('refinement', 2)).toBe(1);
        expect(await count('implementation', 1)).toBe(0);
      });

      /**
       * BD-034's bound: a stage entry's runs that ended before the model took a turn, counted from
       * the runs. Per entry, and only a zero-turn `failed` / `error_during_execution` counts.
       */
      it('counts the turnless failures of one stage entry, and of nothing else (BD-034)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        for (const attempt of [1, 2]) {
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: 'refinement' as Slug,
            attempt,
            causedByEventId: null,
          });
        }
        const endedRun = async (
          attempt: number,
          terminalReason: 'shutdown' | 'crash' | 'error_during_execution',
          numTurns: number,
        ) => {
          const runId = nextId();
          await store.runs.insert(tx, {
            id: runId,
            taskId: stored.task.id,
            projectId,
            stage: 'refinement' as Slug,
            role: 'product_manager',
            mode: 'normal',
            attempt,
            model: 'claude-opus-5',
            effort: 'medium',
            promptVersion: 'basic@1+product_manager',
            systemPrompt: null,
            userPrompt: null,
            redactionCount: 0,
            contextPack: null,
            settings: null,
            reserveUsd: null,
            promptsWithheld: null,
            providerMode: 'api',
            status: 'running',
            terminalReason: null,
            sessionId: null,
            numTurns: 0,
            usage: null,
            cost: null,
            wallMs: 0,
            createdAt: '2026-06-01T09:00:00.000Z',
            startedAt: '2026-06-01T09:00:01.000Z',
          });
          await store.runs.finish(tx, {
            runId,
            status: 'failed',
            terminalReason,
            sessionId: null,
            numTurns,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_write_5m_tokens: 0,
              cache_write_1h_tokens: 0,
              cache_read_tokens: 0,
            },
            cost: null,
            wallMs: 10,
          });
        };
        await endedRun(1, 'shutdown', 0);
        // A crash reads 0 turns because no result was read — not counted.
        await endedRun(1, 'crash', 0);
        await endedRun(1, 'error_during_execution', 0);
        await endedRun(1, 'error_during_execution', 0);
        // The model took a turn: not turnless.
        await endedRun(1, 'error_during_execution', 2);
        await endedRun(2, 'error_during_execution', 0);
        const count = async (stage: string, attempt: number) =>
          store.runs.turnlessFailures(tx, {
            taskId: stored.task.id,
            stage: stage as Slug,
            attempt,
          });
        expect(await count('refinement', 1)).toBe(2);
        expect(await count('refinement', 2)).toBe(1);
        expect(await count('implementation', 1)).toBe(0);
      });

      /**
       * Backlog 467: `finish` stores the saved work, and `lastSavedWork` answers for the **latest
       * ended** run of the stage only — a live run is not an ending, and a later ending that saved
       * nothing means the branch no longer holds a previous attempt's unfinished work.
       */
      it('stores the saved work with the ending, and answers it for the stage’s latest ended run only', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        for (const [stage, attempt] of [
          ['implementation', 1],
          ['implementation', 2],
          ['refinement', 1],
        ] as const) {
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: stage as Slug,
            attempt,
            causedByEventId: null,
          });
        }
        const startedRun = async (stage: string, attempt: number): Promise<Id> => {
          const runId = nextId();
          await store.runs.insert(tx, {
            id: runId,
            taskId: stored.task.id,
            projectId,
            stage: stage as Slug,
            role: 'developer',
            mode: 'normal',
            attempt,
            model: 'claude-opus-5',
            effort: 'medium',
            promptVersion: 'basic@1+developer',
            systemPrompt: null,
            userPrompt: null,
            redactionCount: 0,
            contextPack: null,
            settings: null,
            reserveUsd: null,
            promptsWithheld: null,
            providerMode: 'api',
            status: 'running',
            terminalReason: null,
            sessionId: null,
            numTurns: 0,
            usage: null,
            cost: null,
            wallMs: 0,
            createdAt: '2026-06-01T09:00:00.000Z',
            startedAt: '2026-06-01T09:00:01.000Z',
          });
          return runId;
        };
        const ended = (runId: Id, outcome: Partial<Parameters<typeof store.runs.finish>[1]>) =>
          store.runs.finish(tx, {
            runId,
            status: 'failed',
            terminalReason: 'error_max_turns',
            sessionId: null,
            numTurns: 201,
            usage: MEASURED.usage,
            cost: null,
            wallMs: 10,
            ...outcome,
          });
        const saved = { branch: 'agentic/ACME-1', commit_sha: 'abc1234def', pushed: true };
        const lastAt = (stage: string) =>
          store.runs.lastSavedWork(tx, { taskId: stored.task.id, stage: stage as Slug });

        expect(await lastAt('implementation')).toBeNull();
        const first = await startedRun('implementation', 1);
        await ended(first, { savedWork: saved });
        expect(await lastAt('implementation')).toEqual({
          runId: first,
          terminalReason: 'error_max_turns',
          numTurns: 201,
          savedWork: saved,
        });
        // Another stage's runs are not this stage's attempts.
        expect(await lastAt('refinement')).toBeNull();

        // A live run is not an ending: the previous attempt still answers.
        const retry = await startedRun('implementation', 2);
        expect((await lastAt('implementation'))?.runId).toBe(first);
        // It ends having saved nothing, and from then on nothing is said.
        await ended(retry, { terminalReason: 'error_during_execution' });
        expect(await lastAt('implementation')).toBeNull();
      });

      /**
       * Backlog 476: `lastEnded` is the same row however it ended — what the next attempt's stage
       * line says — and a live run is not an ending.
       */
      it('answers the stage’s latest ended run however it ended, and nothing before one', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        for (const attempt of [1, 2]) {
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: 'implementation' as Slug,
            attempt,
            causedByEventId: null,
          });
        }
        const startedRun = async (attempt: number): Promise<Id> => {
          const runId = nextId();
          await store.runs.insert(tx, {
            id: runId,
            taskId: stored.task.id,
            projectId,
            stage: 'implementation' as Slug,
            role: 'developer',
            mode: 'normal',
            attempt,
            model: 'claude-opus-5',
            effort: 'medium',
            promptVersion: 'basic@1+developer',
            systemPrompt: null,
            userPrompt: null,
            redactionCount: 0,
            contextPack: null,
            settings: null,
            reserveUsd: null,
            promptsWithheld: null,
            providerMode: 'api',
            status: 'running',
            terminalReason: null,
            sessionId: null,
            numTurns: 0,
            usage: null,
            cost: null,
            wallMs: 0,
            createdAt: '2026-06-01T09:00:00.000Z',
            startedAt: '2026-06-01T09:00:01.000Z',
          });
          return runId;
        };
        const lastAt = () =>
          store.runs.lastEnded(tx, { taskId: stored.task.id, stage: 'implementation' as Slug });
        expect(await lastAt()).toBeNull();
        const first = await startedRun(1);
        expect(await lastAt()).toBeNull();
        await store.runs.finish(tx, {
          runId: first,
          status: 'failed',
          terminalReason: 'crash',
          sessionId: null,
          numTurns: 0,
          usage: MEASURED.usage,
          cost: null,
          wallMs: 10,
        });
        expect(await lastAt()).toEqual({
          runId: first,
          status: 'failed',
          terminalReason: 'crash',
          numTurns: 0,
        });
        // A second attempt that is still running does not replace the ending.
        await startedRun(2);
        expect((await lastAt())?.runId).toBe(first);
        // Another stage has no ending.
        expect(
          await store.runs.lastEnded(tx, { taskId: stored.task.id, stage: 'refinement' as Slug }),
        ).toBeNull();
      });

      /**
       * WP-178's horizon (TD-029 decision 7): when the stage's latest run started, whatever its
       * status — a live run is the latest as much as an ended one.
       */
      it('answers when the stage’s latest run started, live or ended, and null before any (WP-178)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        for (const attempt of [1, 2]) {
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: 'implementation' as Slug,
            attempt,
            causedByEventId: null,
          });
        }
        const startedAt = () =>
          store.runs.latestStartedAt(tx, {
            taskId: stored.task.id,
            stage: 'implementation' as Slug,
          });
        expect(await startedAt()).toBeNull();
        const runAt = async (attempt: number, createdAt: string) => {
          await store.runs.insert(tx, {
            id: nextId(),
            taskId: stored.task.id,
            projectId,
            stage: 'implementation' as Slug,
            role: 'developer',
            mode: 'normal',
            attempt,
            model: 'claude-opus-5',
            effort: 'medium',
            promptVersion: 'basic@1+developer',
            systemPrompt: null,
            userPrompt: null,
            redactionCount: 0,
            contextPack: null,
            settings: null,
            reserveUsd: null,
            promptsWithheld: null,
            providerMode: 'api',
            status: 'running',
            terminalReason: null,
            sessionId: null,
            numTurns: 0,
            usage: null,
            cost: null,
            wallMs: 0,
            createdAt: createdAt as IsoDateTime,
            startedAt: null,
          });
        };
        await runAt(1, '2026-06-01T09:00:00.000Z');
        const first = await startedAt();
        expect(first).not.toBeNull();
        await runAt(2, '2026-06-01T10:00:00.000Z');
        const second = await startedAt();
        expect(second).not.toBeNull();
        expect(Date.parse(second ?? '')).toBeGreaterThanOrEqual(Date.parse(first ?? ''));
        expect(
          await store.runs.latestStartedAt(tx, {
            taskId: stored.task.id,
            stage: 'refinement' as Slug,
          }),
        ).toBeNull();
      });

      it('keeps the estimate and the reported figure apart, in the two columns they belong to', async () => {
        const reported = await liveRun();
        await store.runs.finish(tx, {
          runId: reported,
          status: 'completed',
          terminalReason: 'success',
          sessionId: null,
          numTurns: 1,
          usage: MEASURED.usage,
          cost: { usd: 2, is_estimate: false, price_list_id: null },
          wallMs: 10,
        });
        const estimated = await liveRun();
        await store.runs.finish(tx, {
          runId: estimated,
          status: 'completed',
          terminalReason: 'success',
          sessionId: null,
          numTurns: 1,
          usage: MEASURED.usage,
          // BD-004 `local` mode: the platform priced this, the provider reported nothing.
          cost: { usd: 3, is_estimate: true, price_list_id: null },
          wallMs: 10,
        });

        expect((await store.runs.load(tx, reported))?.cost).toEqual({
          usd: 2,
          is_estimate: false,
          price_list_id: null,
        });
        // `usd_estimated` had no writer at all before WP-47, so this round trip is the whole of
        // what made a `local`-mode run read as free on the wire and commit nothing to any cap.
        expect((await store.runs.load(tx, estimated))?.cost).toEqual({
          usd: 3,
          is_estimate: true,
          price_list_id: null,
        });
      });

      it('records a cost against an already-terminal run, and only the cost', async () => {
        const runId = await liveRun();
        await store.runs.finish(tx, {
          runId,
          status: 'cancelled',
          terminalReason: 'cancelled',
          sessionId: null,
          numTurns: 0,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cache_read_tokens: 0,
          },
          cost: null,
          wallMs: 10,
        });

        expect(await store.runs.recordCost(tx, { runId, ...MEASURED })).toBe(true);

        const loaded = await store.runs.load(tx, runId);
        // The **status** is untouched: the other writer's decision is the one that stands, and this
        // is a narrow write of the cost, never a whole row (standing rule 79).
        expect(loaded?.status).toBe('cancelled');
        expect(loaded?.terminalReason).toBe('cancelled');
        expect(loaded?.cost).toEqual({ usd: 1.25, is_estimate: false, price_list_id: null });
      });

      it('refuses a late cost for a live run, and for a row that already carries a figure', async () => {
        const live = await liveRun();
        // The live run's cost belongs to its own `finish`; writing it here would be the lost update
        // the conditional predicate exists to refuse.
        expect(await store.runs.recordCost(tx, { runId: live, ...MEASURED })).toBe(false);

        const ended = await liveRun();
        await store.runs.finish(tx, {
          runId: ended,
          status: 'completed',
          terminalReason: 'success',
          sessionId: null,
          numTurns: 1,
          usage: MEASURED.usage,
          cost: { usd: 9, is_estimate: false, price_list_id: null },
          wallMs: 10,
        });
        expect(await store.runs.recordCost(tx, { runId: ended, ...MEASURED })).toBe(false);
        // …and the figure that was there is still there: a refusal that half-wrote would be worse
        // than one that threw.
        expect((await store.runs.load(tx, ended))?.cost?.usd).toBe(9);
      });

      it('refuses to record a cost for a run it has never seen', async () => {
        await expect(store.runs.recordCost(tx, { runId: nextId(), ...MEASURED })).rejects.toThrow();
      });

      /**
       * WP-131 (PROGRESS backlogs 402 and 403): the task's runs **nobody measured** — terminal, no
       * figure — held at the reservations they were admitted at, and counted apart in the totals.
       *
       * One task, five runs: a live one (not held — it is live), one measured, one the platform
       * priced, and two unmeasured — one admitted at 15, one whose row recorded no reservation (held
       * at the caller's 2). Then a late figure for the 15 releases it. `reserve_usd` is write-only on
       * `NewRun`, so this is the only place both stores are asked to keep it.
       */
      it('holds the task’s runs nobody measured at their reservations, and counts them apart in the totals (WP-131)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const runOf = async (attempt: number, reserveUsd: number | null): Promise<Id> => {
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: 'implementation' as Slug,
            attempt,
            causedByEventId: null,
          });
          const runId = nextId();
          await store.runs.insert(tx, {
            id: runId,
            taskId: stored.task.id,
            projectId,
            stage: 'implementation' as Slug,
            role: 'developer',
            mode: 'normal',
            attempt,
            model: 'claude-opus-5',
            effort: 'high',
            promptVersion: 'feature@1+developer',
            systemPrompt: null,
            userPrompt: null,
            redactionCount: 0,
            contextPack: null,
            settings: null,
            reserveUsd,
            promptsWithheld: null,
            providerMode: 'api',
            status: 'running',
            terminalReason: null,
            sessionId: null,
            numTurns: 0,
            usage: null,
            cost: null,
            wallMs: 0,
            createdAt: '2026-06-01T09:00:00.000Z',
            startedAt: '2026-06-01T09:00:01.000Z',
          });
          // Every run here reached its CLI (WP-150); the next case holds the one that did not.
          await store.runs.markCliSpawnRequested(tx, {
            runId,
            at: '2026-06-01T09:00:02.000Z' as IsoDateTime,
          });
          return runId;
        };
        const end = async (runId: Id, cost: { usd: number; is_estimate: boolean } | null) =>
          store.runs.finish(tx, {
            runId,
            status: cost === null ? 'timed_out' : 'completed',
            terminalReason: cost === null ? 'timed_out' : 'success',
            sessionId: null,
            numTurns: 1,
            usage: MEASURED.usage,
            cost: cost === null ? null : { ...cost, price_list_id: null },
            wallMs: 10,
          });

        await runOf(1, 15); // live: neither held nor unmeasured
        await end(await runOf(2, 15), { usd: 2, is_estimate: false });
        await end(await runOf(3, 15), { usd: 3, is_estimate: true });
        const unmeasured = await runOf(4, 15);
        await end(unmeasured, null);
        await end(await runOf(5, null), null);

        expect(await store.runs.heldFor(tx, stored.task.id, 2)).toEqual({
          heldUsd: 17,
          heldRuns: 2,
        });
        const totals = await store.runs.totalsFor(tx, stored.task.id);
        expect(totals.runs).toBe(5);
        expect(totals.costUsd).toBeCloseTo(5, 6);
        expect(totals.unmeasuredRuns).toBe(2);
        // An estimate because one run was **priced** — not because two were never measured.
        expect(totals.isEstimate).toBe(true);

        // A late figure releases its run from the hold, and from the unmeasured count.
        expect(await store.runs.recordCost(tx, { runId: unmeasured, ...MEASURED })).toBe(true);
        expect(await store.runs.heldFor(tx, stored.task.id, 2)).toEqual({
          heldUsd: 2,
          heldRuns: 1,
        });
        expect((await store.runs.totalsFor(tx, stored.task.id)).unmeasuredRuns).toBe(1);
      });

      /**
       * Backlog 407 (WP-131 pre-review round): a run whose cost is the runner's **floor** — a
       * `cost_unreported` stop, its `0` written as WP-119 writes it — is held and counted as
       * unmeasured, and its `local`-mode `0` estimate does not make the total an estimate. The same
       * `0` without the flag is a measured zero, neither held nor counted (the canary in the data).
       */
      it('holds a run whose cost is a floor and counts it as unmeasured, but not a measured zero (407)', async () => {
        const floor = await liveRun();
        await store.runs.finish(tx, {
          runId: floor,
          status: 'budget_exceeded',
          terminalReason: 'error_max_budget_usd',
          sessionId: null,
          numTurns: 1,
          usage: MEASURED.usage,
          cost: { usd: 0, is_estimate: true, price_list_id: null },
          wallMs: 10,
          costIsFloor: true,
        });
        const floorTask = (await store.runs.load(tx, floor))?.taskId as Id;
        // The row keeps the floor as WP-119 writes it.
        expect((await store.runs.load(tx, floor))?.cost?.usd).toBe(0);
        expect(await store.runs.heldFor(tx, floorTask, 2)).toEqual({ heldUsd: 2, heldRuns: 1 });
        expect(await store.runs.totalsFor(tx, floorTask)).toMatchObject({
          costUsd: 0,
          isEstimate: false,
          unmeasuredRuns: 1,
        });

        const zero = await liveRun();
        await store.runs.finish(tx, {
          runId: zero,
          status: 'completed',
          terminalReason: 'success',
          sessionId: null,
          numTurns: 1,
          usage: MEASURED.usage,
          cost: { usd: 0, is_estimate: false, price_list_id: null },
          wallMs: 10,
        });
        const zeroTask = (await store.runs.load(tx, zero))?.taskId as Id;
        expect(await store.runs.heldFor(tx, zeroTask, 2)).toEqual({ heldUsd: 0, heldRuns: 0 });
        expect((await store.runs.totalsFor(tx, zeroTask)).unmeasuredRuns).toBe(0);
      });

      /**
       * WP-150 (BD-010's 2026-10-06 amendment): the CLI spawn marker is a compare-and-set — a live,
       * unmarked run once, never an ended one and never twice — and a run that ended without it is a
       * measured zero no hold counts, even with no figure on the row. Both directions (rule 42): the
       * same unmeasured ending after the marker is held (the case above).
       */
      it('marks a live run once, refuses an ended run, and holds an unmeasured run only when it was marked (WP-150)', async () => {
        const at = '2026-06-01T09:00:05.000Z' as IsoDateTime;
        const marked = await liveRun({ marked: false });
        expect((await store.runs.load(tx, marked))?.cliSpawnRequestedAt).toBeNull();
        expect(await store.runs.markCliSpawnRequested(tx, { runId: marked, at })).toBe(true);
        expect(await store.runs.markCliSpawnRequested(tx, { runId: marked, at })).toBe(false);
        expect(Date.parse((await store.runs.load(tx, marked))?.cliSpawnRequestedAt ?? '')).toBe(
          Date.parse(at),
        );

        const unmarked = await liveRun({ marked: false });
        await store.runs.finish(tx, {
          runId: unmarked,
          status: 'cancelled',
          terminalReason: 'cancelled',
          sessionId: null,
          numTurns: 0,
          usage: MEASURED.usage,
          cost: null,
          wallMs: 10,
        });
        // A late process finds the run ended and is refused: it starts no CLI.
        expect(await store.runs.markCliSpawnRequested(tx, { runId: unmarked, at })).toBe(false);
        const taskId = (await store.runs.load(tx, unmarked))?.taskId as Id;
        expect(await store.runs.heldFor(tx, taskId, 2)).toEqual({ heldUsd: 0, heldRuns: 0 });
        expect((await store.runs.totalsFor(tx, taskId)).unmeasuredRuns).toBe(0);

        await expect(
          store.runs.markCliSpawnRequested(tx, { runId: nextId(), at }),
        ).rejects.toThrow();
      });

      /** 403's other half: unmeasured runs alone are not an estimate (the old `usd_reported is null`). */
      it('does not call a total an estimate because a run was never measured (WP-131)', async () => {
        const runId = await liveRun();
        await store.runs.finish(tx, {
          runId,
          status: 'cancelled',
          terminalReason: 'cancelled',
          sessionId: null,
          numTurns: 0,
          usage: MEASURED.usage,
          cost: null,
          wallMs: 10,
        });
        const taskId = (await store.runs.load(tx, runId))?.taskId as Id;
        const totals = await store.runs.totalsFor(tx, taskId);
        expect(totals).toMatchObject({ runs: 1, costUsd: 0, isEstimate: false, unmeasuredRuns: 1 });
      });

      /** WP-274: the run's offer, claimed through the one claim, as `offerAndClaimInJob` does. */
      const claimed = async (
        runId: Id,
        owner: string | null = 'server:server-1',
        kind: 'stage' | 'ask' = 'stage',
      ) => {
        const run = await store.runs.load(tx, runId);
        const offerId = nextId();
        await store.offers.insert(tx, {
          id: offerId,
          runId,
          taskId: run?.taskId as Id,
          projectId,
          stage: kind === 'stage' ? ('refinement' as Slug) : null,
          attempt: 1,
          kind,
          offeredAt: '2026-06-01T09:00:01.000Z' as IsoDateTime,
          routing: unroutedOfferForTest('2026-06-01T09:00:01.000Z' as IsoDateTime),
        });
        const claim = await claimRunOffer(store.offers, tx, {
          eligibility: { runId },
          claimantKind: 'server',
          owner,
          expiresAt: owner === null ? null : ('2026-06-01T09:05:00.000Z' as IsoDateTime),
          now: '2026-06-01T09:00:02.000Z' as IsoDateTime,
        });
        return { offerId, claim, taskId: run?.taskId as Id };
      };
      const ENDED = {
        status: 'completed' as const,
        terminalReason: 'success' as const,
        sessionId: null,
        numTurns: 1,
        usage: MEASURED.usage,
        cost: { usd: 1, is_estimate: false, price_list_id: null },
        wallMs: 10,
      };

      it('lets the claim’s owner renew its lease under its epoch, and refuses a stranger, another epoch and a finished run (WP-274)', async () => {
        const runId = await liveRun();
        const { claim } = await claimed(runId);
        expect(claim).toMatchObject({ runId, epoch: 1, owner: 'server:server-1' });
        const renew = (owner: string, epoch: number, expiresAt: string) =>
          store.runs.renewLease(tx, { runId, owner, epoch, expiresAt: expiresAt as IsoDateTime });

        expect(await renew('server:server-1', 1, '2026-06-01T09:10:00.000Z')).toBe(true);
        expect(await renew('server:server-1', 1, '2026-06-01T09:15:00.000Z')).toBe(true);
        // A second process must not take a lease whose holder may still be alive — and since
        // WP-274 a renewal never claims: it is fenced on the epoch the claim granted.
        expect(await renew('server:server-2', 1, '2026-06-01T09:20:00.000Z')).toBe(false);
        expect(await renew('server:server-1', 2, '2026-06-01T09:20:00.000Z')).toBe(false);
        expect(await renew('server:server-1', 0, '2026-06-01T09:20:00.000Z')).toBe(false);

        await store.runs.finish(tx, { ...ENDED, runId });
        // A heartbeat that arrived late finds the run terminal and writes nothing, which is what
        // lets the sweep and the run's own process race safely.
        expect(await renew('server:server-1', 1, '2026-06-01T09:25:00.000Z')).toBe(false);
      });

      it('never renews a run no claim took: the first beat is no longer a claim (WP-274)', async () => {
        const runId = await liveRun();
        expect(
          await store.runs.renewLease(tx, {
            runId,
            owner: 'server:server-1',
            epoch: 0,
            expiresAt: '2026-06-01T09:05:00.000Z' as IsoDateTime,
          }),
        ).toBe(false);
      });

      describe('the run plan and the run lifecycle (WP-275a, WP-275b)', () => {
        const PLAN_AT = '2026-06-01T09:00:02.000Z' as IsoDateTime;
        const ENDING = {
          status: 'failed' as const,
          terminalReason: 'error_during_execution' as const,
          sessionId: null,
          numTurns: 0,
          usage: MEASURED.usage,
          cost: null,
          wallMs: 0,
        };
        const START_FAILURE = {
          kind: 'not_started' as const,
          diagnosis: 'RunStartError: workspace_failed, launcher_unreachable',
          detail: null,
          truncated: false,
          attempt: 1,
          retryable: true,
        };

        /** A run as transaction 1b writes it since WP-275b: `created`, no `started_at`. */
        const createdRun = async (entry: {
          readonly taskId: Id;
          readonly attempt?: number;
        }): Promise<Id> => {
          const runId = nextId();
          await store.runs.insert(tx, {
            id: runId,
            taskId: entry.taskId,
            projectId,
            stage: 'refinement' as Slug,
            role: 'product_manager',
            mode: 'normal',
            attempt: entry.attempt ?? 1,
            model: 'claude-opus-5',
            effort: 'medium',
            promptVersion: 'basic@1+product_manager',
            systemPrompt: null,
            userPrompt: null,
            redactionCount: 0,
            contextPack: null,
            settings: null,
            reserveUsd: null,
            promptsWithheld: null,
            providerMode: 'api',
            status: 'created',
            terminalReason: null,
            sessionId: null,
            numTurns: 0,
            usage: null,
            cost: null,
            wallMs: 0,
            createdAt: '2026-06-01T09:00:00.000Z',
            startedAt: null,
          });
          return runId;
        };

        const enteredTask = async (attempts: readonly number[] = [1]): Promise<Id> => {
          const stored = task();
          await store.tasks.insert(tx, stored);
          for (const attempt of attempts) {
            await store.tasks.recordStageEntered(tx, {
              taskId: stored.task.id,
              stage: 'refinement' as Slug,
              attempt,
              causedByEventId: null,
            });
          }
          return stored.task.id;
        };

        const claim = async (runId: Id, taskId: Id): Promise<{ epoch: number; owner: string }> => {
          await store.offers.insert(tx, {
            id: nextId(),
            runId,
            taskId,
            projectId,
            stage: 'refinement' as Slug,
            attempt: 1,
            kind: 'ask',
            offeredAt: '2026-06-01T09:00:00.000Z' as IsoDateTime,
            routing: unroutedOfferForTest('2026-06-01T09:00:00.000Z' as IsoDateTime),
          });
          const claimed = await claimRunOffer(store.offers, tx, {
            eligibility: { runId },
            claimantKind: 'server',
            owner: 'server:server-1',
            expiresAt: '2026-06-01T09:05:00.000Z' as IsoDateTime,
            now: '2026-06-01T09:00:01.000Z' as IsoDateTime,
          });
          return { epoch: claimed?.epoch ?? 0, owner: 'server:server-1' };
        };

        it('writes a plan and reads it back byte-identical, and clears its seal when the run ends', async () => {
          const taskId = await enteredTask();
          const runId = await createdRun({ taskId });
          expect(await store.runPlans.load(tx, runId)).toBeNull();
          const sealed = Uint8Array.from([0, 1, 2, 250, 251, 255, 7]);
          await store.runPlans.insert(tx, {
            runId,
            format: 1,
            sealedSpec: sealed,
            keyId: 'v1:0123456789abcdef',
            secretEnvNames: ['ANTHROPIC_API_KEY'],
            reviewChecklists: [
              { name: 'security', item_count: 3, required_by: ['auth/**'], truncated: false },
            ],
            questionTimeout: '2 working days',
          });
          const plan = await store.runPlans.load(tx, runId);
          expect(plan).toMatchObject({
            runId,
            format: 1,
            keyId: 'v1:0123456789abcdef',
            secretEnvNames: ['ANTHROPIC_API_KEY'],
            reviewChecklists: [
              { name: 'security', item_count: 3, required_by: ['auth/**'], truncated: false },
            ],
            questionTimeout: '2 working days',
          });
          expect([...(plan?.sealedSpec ?? [])]).toEqual([...sealed]);
          // A second plan for one run is refused: written once, never re-derived.
          await expect(
            store.runPlans.insert(tx, {
              runId,
              format: 1,
              sealedSpec: sealed,
              keyId: 'v1:0123456789abcdef',
              secretEnvNames: [],
              reviewChecklists: null,
              questionTimeout: '1 working day',
            }),
          ).rejects.toThrow();
        });

        it('clears the sealed plan in the terminal write, keeping the readable columns', async () => {
          const taskId = await enteredTask();
          const runId = await createdRun({ taskId });
          await store.runPlans.insert(tx, {
            runId,
            format: 1,
            sealedSpec: Uint8Array.from([1, 2, 3]),
            keyId: 'v1:0123456789abcdef',
            secretEnvNames: [],
            reviewChecklists: null,
            questionTimeout: '1 working day',
          });
          // A loser of `finish` clears nothing: only the winner's transaction does.
          expect(await store.runs.finish(tx, { ...ENDING, runId })).toBe(true);
          const plan = await store.runPlans.load(tx, runId);
          expect(plan?.sealedSpec).toBeNull();
          expect(plan?.questionTimeout).toBe('1 working day');
          expect(plan?.reviewChecklists).toBeNull();
        });

        it('moves a created run to starting at the claim and to running at the marker, with started_at', async () => {
          const taskId = await enteredTask();
          const runId = await createdRun({ taskId });
          expect((await store.runs.load(tx, runId))?.status).toBe('created');
          const fence = await claim(runId, taskId);
          expect((await store.runs.load(tx, runId))?.status).toBe('starting');
          expect((await store.runs.load(tx, runId))?.startedAt).toBeNull();
          // A stale fence on a live, unmarked run is lease_lost, and writes nothing.
          await expect(
            store.runs.markCliSpawnRequested(tx, {
              runId,
              at: PLAN_AT,
              lease: { epoch: fence.epoch + 1, owner: fence.owner },
            }),
          ).rejects.toMatchObject({ name: 'LeaseLostError' });
          expect((await store.runs.load(tx, runId))?.status).toBe('starting');
          expect(
            await store.runs.markCliSpawnRequested(tx, { runId, at: PLAN_AT, lease: fence }),
          ).toBe(true);
          const running = await store.runs.load(tx, runId);
          expect(running?.status).toBe('running');
          expect(Date.parse(running?.startedAt ?? '')).toBe(Date.parse(PLAN_AT));
          expect(Date.parse(running?.cliSpawnRequestedAt ?? '')).toBe(Date.parse(PLAN_AT));
        });

        it('counts the immediately preceding start failures of the stage entry, by created_at', async () => {
          const taskId = await enteredTask([1, 2]);
          const failedToStart = async (attempt = 1): Promise<Id> => {
            const runId = await createdRun({ taskId, attempt });
            await store.runs.finish(tx, { ...ENDING, runId, startFailure: START_FAILURE });
            return runId;
          };
          // Two start failures, then the run being settled: two precede it.
          await failedToStart();
          await failedToStart();
          const third = await createdRun({ taskId });
          expect(
            await store.runs.startFailures(tx, {
              taskId,
              stage: 'refinement' as Slug,
              attempt: 1,
              runId: third,
            }),
          ).toBe(2);
          // A hand-back ends the streak; so does a run that started.
          await store.runs.finish(tx, {
            ...ENDING,
            runId: third,
            terminalReason: 'shutdown',
          });
          const afterHandBack = await failedToStart();
          const fifth = await createdRun({ taskId });
          const count = (runId: Id, attempt = 1) =>
            store.runs.startFailures(tx, {
              taskId,
              stage: 'refinement' as Slug,
              attempt,
              runId,
            });
          expect(await count(fifth)).toBe(1);
          expect(await count(afterHandBack)).toBe(0);
          await store.runs.finish(tx, {
            ...ENDING,
            runId: fifth,
            status: 'completed' as never,
            terminalReason: 'success',
          });
          const sixth = await createdRun({ taskId });
          expect(await count(sixth)).toBe(0);
          // Another attempt of the stage is another entry; a run after this one is never counted.
          await failedToStart(2);
          expect(await count(sixth)).toBe(0);
          const ofAttemptTwo = await createdRun({ taskId, attempt: 2 });
          expect(await count(ofAttemptTwo, 2)).toBe(1);
        });
      });

      describe('offers and the claim (WP-274, TD-031 decisions 1–2)', () => {
        it('writes an offer open at epoch 0, and the claim moves it to claimed at epoch 1', async () => {
          const runId = await liveRun();
          const run = await store.runs.load(tx, runId);
          const offerId = nextId();
          await store.offers.insert(tx, {
            id: offerId,
            runId,
            taskId: run?.taskId as Id,
            projectId,
            stage: 'refinement' as Slug,
            attempt: 1,
            kind: 'stage',
            offeredAt: '2026-06-01T09:00:01.000Z' as IsoDateTime,
            routing: unroutedOfferForTest('2026-06-01T09:00:01.000Z' as IsoDateTime),
          });
          expect(await store.offers.load(tx, runId)).toMatchObject({
            id: offerId,
            state: 'open',
            leaseEpoch: 0,
            claimantKind: null,
            claimedAt: null,
          });
          const claim = await claimRunOffer(store.offers, tx, {
            eligibility: { runId },
            claimantKind: 'server',
            owner: 'server:server-1',
            expiresAt: '2026-06-01T09:05:00.000Z' as IsoDateTime,
            now: '2026-06-01T09:00:02.000Z' as IsoDateTime,
          });
          expect(claim).toEqual({
            offerId,
            runId,
            taskId: run?.taskId,
            kind: 'stage',
            epoch: 1,
            owner: 'server:server-1',
            // WP-281: a server claim of an offer naming no images answers none.
            images: null,
          });
          expect(await store.offers.load(tx, runId)).toMatchObject({
            state: 'claimed',
            leaseEpoch: 1,
            claimantKind: 'server',
            claimedAt: '2026-06-01T09:00:02.000Z',
          });
          // A second claim of the same offer takes nothing: it is no longer open.
          expect(
            await claimRunOffer(store.offers, tx, {
              eligibility: { runId },
              claimantKind: 'server',
              owner: 'server:server-2',
              expiresAt: '2026-06-01T09:05:00.000Z' as IsoDateTime,
              now: '2026-06-01T09:00:03.000Z' as IsoDateTime,
            }),
          ).toBeNull();
        });

        it('claims nothing for a run with no offer, and nothing for an offer whose run has ended', async () => {
          const bare = await liveRun();
          expect(
            await claimRunOffer(store.offers, tx, {
              eligibility: { runId: bare },
              claimantKind: 'server',
              owner: 'server:server-1',
              expiresAt: null,
              now: '2026-06-01T09:00:02.000Z' as IsoDateTime,
            }),
          ).toBeNull();
          const ended = await liveRun();
          const run = await store.runs.load(tx, ended);
          await store.offers.insert(tx, {
            id: nextId(),
            runId: ended,
            taskId: run?.taskId as Id,
            projectId,
            stage: 'refinement' as Slug,
            attempt: 1,
            kind: 'stage',
            offeredAt: '2026-06-01T09:00:01.000Z' as IsoDateTime,
            routing: unroutedOfferForTest('2026-06-01T09:00:01.000Z' as IsoDateTime),
          });
          await store.runs.finish(tx, {
            ...ENDED,
            runId: ended,
            terminalReason: 'error_during_execution',
            status: 'failed',
          });
          expect(
            await claimRunOffer(store.offers, tx, {
              eligibility: { runId: ended },
              claimantKind: 'server',
              owner: 'server:server-1',
              expiresAt: null,
              now: '2026-06-01T09:00:02.000Z' as IsoDateTime,
            }),
          ).toBeNull();
          // The ending withdrew the open offer, naming the terminal reason.
          expect(await store.offers.load(tx, ended)).toMatchObject({
            state: 'withdrawn',
            withdrawnReason: 'error_during_execution',
          });
        });

        it('every finish closes the offer — claimed to settled — whether or not the writer carries the fence', async () => {
          for (const fenced of [true, false]) {
            const runId = await liveRun();
            const { claim } = await claimed(runId);
            const fence = { epoch: claim?.epoch as number, owner: claim?.owner ?? null };
            expect(
              await store.runs.finish(tx, { ...ENDED, runId, ...(fenced ? { lease: fence } : {}) }),
            ).toBe(true);
            expect(await store.offers.load(tx, runId)).toMatchObject({
              state: 'settled',
              leaseEpoch: 1,
            });
            expect((await store.offers.load(tx, runId))?.settledAt).not.toBeNull();
          }
        });

        it('a fenced finish under another epoch or owner is lease_lost, and the run and offer stay live', async () => {
          const runId = await liveRun();
          await claimed(runId);
          for (const lease of [
            { epoch: 2, owner: 'server:server-1' },
            { epoch: 1, owner: 'server:server-2' },
            { epoch: 1, owner: null },
          ]) {
            await expect(store.runs.finish(tx, { ...ENDED, runId, lease })).rejects.toMatchObject({
              name: 'LeaseLostError',
              code: 'lease_lost',
            });
          }
          expect((await store.runs.load(tx, runId))?.status).toBe('running');
          expect((await store.offers.load(tx, runId))?.state).toBe('claimed');
        });

        it('a fenced finish of a run already ended is false, not lease_lost', async () => {
          const runId = await liveRun();
          const { claim } = await claimed(runId);
          await store.runs.finish(tx, { ...ENDED, runId });
          expect(
            await store.runs.finish(tx, {
              ...ENDED,
              runId,
              lease: { epoch: claim?.epoch as number, owner: claim?.owner ?? null },
            }),
          ).toBe(false);
        });

        it('lockSettlement answers the row settleRun decides from — live, then its ending under the same epoch (WP-275)', async () => {
          const runId = await liveRun();
          expect(await store.runs.lockSettlement(tx, nextId())).toBeNull();
          // Before the claim: epoch 0, nobody holds it.
          expect(await store.runs.lockSettlement(tx, runId)).toEqual({
            runId,
            status: 'running',
            terminalReason: null,
            leaseEpoch: 0,
            leaseOwner: null,
          });
          const { claim } = await claimed(runId);
          expect(await store.runs.lockSettlement(tx, runId)).toEqual({
            runId,
            status: 'running',
            terminalReason: null,
            leaseEpoch: claim?.epoch,
            leaseOwner: claim?.owner,
          });
          await store.runs.finish(tx, { ...ENDED, runId });
          // The stored result a repeated settle answers: the row's ending, the claim's epoch kept.
          expect(await store.runs.lockSettlement(tx, runId)).toEqual({
            runId,
            status: 'completed',
            terminalReason: 'success',
            leaseEpoch: 1,
            leaseOwner: claim?.owner,
          });
        });

        it('a claim with no lease configured takes the epoch and leaves the run unleased', async () => {
          const runId = await liveRun();
          const { claim } = await claimed(runId, null);
          expect(claim).toMatchObject({ epoch: 1, owner: null });
          expect(
            await store.runs.finish(tx, { ...ENDED, runId, lease: { epoch: 1, owner: null } }),
          ).toBe(true);
        });

        it('admits a stage offer for a task once its previous stage offer is closed, and an ask offer beside a live one', async () => {
          const first = await liveRun();
          const { taskId } = await claimed(first);
          // An ask runs beside the stage (TD-031 §13): its offer is outside the per-task index.
          const ask = await liveRun({ taskId });
          await claimed(ask, 'server:server-1', 'ask');
          // The stage's run ends; its `finish` settles the offer, and the task's next stage offers.
          await store.runs.finish(tx, { ...ENDED, runId: first });
          const next = await liveRun({ taskId });
          const { claim } = await claimed(next);
          expect(claim).toMatchObject({ runId: next, epoch: 1 });
        });

        /**
         * WP-285/WP-286 (TD-031 §12): a re-planned entry's offer carries its previous offer's
         * exclusions — each once, in order — and an entry with no offer carries none. (The lost
         * worker itself, the previous offer's `worker_id`, needs a `workers` row: that half is
         * `test/integration/pipeline/remote-claim.integration.test.ts`'s.)
         */
        it('carries the stage entry’s previous offer’s exclusions, each once and in order (WP-286)', async () => {
          const first = await liveRun();
          const run = await store.runs.load(tx, first);
          const taskId = run?.taskId as Id;
          const entry = {
            taskId,
            stage: 'refinement' as Slug,
            attempt: 1,
            now: '2026-06-01T10:00:00.000Z' as IsoDateTime,
          };
          expect(await store.offers.carriedExclusions(tx, entry)).toEqual([]);
          const [a, b] = [nextId(), nextId()];
          await store.offers.insert(tx, {
            id: nextId(),
            runId: first,
            taskId,
            projectId,
            stage: 'refinement' as Slug,
            attempt: 1,
            kind: 'stage',
            offeredAt: '2026-06-01T09:00:01.000Z' as IsoDateTime,
            routing: unroutedOfferForTest('2026-06-01T09:00:01.000Z' as IsoDateTime),
            excludedWorkerIds: [a, b, a] as Id[],
          });
          await store.runs.finish(tx, {
            ...ENDED,
            runId: first,
            status: 'failed',
            terminalReason: 'lease_expired',
          });
          // Each with its own instant (BACKLOG 1670): the insert wrote them at `offered_at`. Neither
          // is a machine of the task's owner, so neither lapses.
          const offeredAt = '2026-06-01T09:00:01.000Z' as IsoDateTime;
          expect(await store.offers.carriedExclusions(tx, entry)).toEqual([
            { workerId: a, since: offeredAt },
            { workerId: b, since: offeredAt },
          ]);
          // Another attempt of the stage is another entry.
          expect(await store.offers.carriedExclusions(tx, { ...entry, attempt: 2 })).toEqual([]);
        });

        it('counts an entry’s lost and usage-limited endings apart, one statement each (WP-285/286)', async () => {
          const first = await liveRun();
          const run = await store.runs.load(tx, first);
          const entry = { taskId: run?.taskId as Id, stage: 'refinement' as Slug, attempt: 1 };
          expect(await store.tasks.countStageRunEnding(tx, { ...entry, kind: 'lost' })).toBe(1);
          expect(await store.tasks.countStageRunEnding(tx, { ...entry, kind: 'lost' })).toBe(2);
          expect(
            await store.tasks.countStageRunEnding(tx, { ...entry, kind: 'usage_limited' }),
          ).toBe(1);
          // An entry the task never recorded entering has no row to count on.
          expect(
            await store.tasks.countStageRunEnding(tx, { ...entry, attempt: 9, kind: 'lost' }),
          ).toBeNull();
        });

        const offerOpen = async (
          runId: Id,
          input: { readonly kind?: 'stage' | 'ask'; readonly offeredAt?: string } = {},
        ) => {
          const run = await store.runs.load(tx, runId);
          const offerId = nextId();
          await store.offers.insert(tx, {
            id: offerId,
            runId,
            taskId: run?.taskId as Id,
            projectId,
            stage: (input.kind ?? 'stage') === 'stage' ? ('refinement' as Slug) : null,
            attempt: 1,
            kind: input.kind ?? 'stage',
            offeredAt: (input.offeredAt ?? '2026-06-01T09:00:01.000Z') as IsoDateTime,
            routing: unroutedOfferForTest(
              (input.offeredAt ?? '2026-06-01T09:00:01.000Z') as IsoDateTime,
            ),
          });
          return { offerId, taskId: run?.taskId as Id };
        };

        it('claims the oldest open offer of any kind when the claim names no run, and answers its kind (WP-276)', async () => {
          const later = await liveRun();
          await offerOpen(later, { offeredAt: '2000-01-01T00:00:02.000Z' });
          const older = await liveRun();
          const { offerId } = await offerOpen(older, {
            kind: 'ask',
            offeredAt: '2000-01-01T00:00:01.000Z',
          });
          const claim = await claimRunOffer(store.offers, tx, {
            eligibility: {},
            claimantKind: 'server',
            owner: 'server:server-1',
            expiresAt: '2026-06-01T09:05:00.000Z' as IsoDateTime,
            now: '2026-06-01T09:00:02.000Z' as IsoDateTime,
          });
          expect(claim).toMatchObject({ offerId, runId: older, kind: 'ask', epoch: 1 });
        });

        it('withdraws only an open stage offer, by one conditional update, and leaves a claimed one (WP-276)', async () => {
          const open = await liveRun();
          const { offerId, taskId } = await offerOpen(open);
          expect(await store.offers.liveStageOffer(tx, taskId)).toMatchObject({
            id: offerId,
            state: 'open',
          });
          expect(
            await store.offers.withdraw(tx, {
              by: { taskId },
              reason: 'paused_by_human',
              now: '2026-06-01T09:00:05.000Z' as IsoDateTime,
            }),
          ).toEqual({ offerId, runId: open });
          expect(await store.offers.load(tx, open)).toMatchObject({
            state: 'withdrawn',
            withdrawnReason: 'paused_by_human',
          });
          expect(await store.offers.liveStageOffer(tx, taskId)).toBeNull();
          // A second withdrawal touches nothing: the update is conditional on `open`.
          expect(
            await store.offers.withdraw(tx, {
              by: { taskId },
              reason: 'cancelled_by_human',
              now: '2026-06-01T09:00:06.000Z' as IsoDateTime,
            }),
          ).toBeNull();

          const held = await liveRun();
          const { taskId: heldTask } = await claimed(held);
          expect(
            await store.offers.withdraw(tx, {
              by: { taskId: heldTask },
              reason: 'paused_by_human',
              now: '2026-06-01T09:00:05.000Z' as IsoDateTime,
            }),
          ).toBeNull();
          expect(await store.offers.liveStageOffer(tx, heldTask)).toMatchObject({
            state: 'claimed',
          });
        });

        it('withdraws an ask offer only by its run, never by its task’s stage transition (WP-276)', async () => {
          const ask = await liveRun();
          const { offerId, taskId } = await offerOpen(ask, { kind: 'ask' });
          expect(
            await store.offers.withdraw(tx, {
              by: { taskId },
              reason: 'stage_left',
              now: '2026-06-01T09:00:05.000Z' as IsoDateTime,
            }),
          ).toBeNull();
          expect(
            await store.offers.withdraw(tx, {
              by: { runId: ask },
              reason: 'run_plan_missing',
              now: '2026-06-01T09:00:05.000Z' as IsoDateTime,
            }),
          ).toEqual({ offerId, runId: ask });
        });

        it('lists open offers that have no stored plan, and not one that has (WP-276)', async () => {
          const planless = await liveRun();
          await offerOpen(planless);
          const planned = await liveRun();
          await offerOpen(planned);
          await store.runPlans.insert(tx, {
            runId: planned,
            format: 1,
            sealedSpec: Uint8Array.from([1, 2, 3]),
            keyId: 'v1:0123456789abcdef',
            secretEnvNames: [],
            reviewChecklists: null,
            questionTimeout: '1 working day',
          });
          const found = (await store.offers.openWithoutPlan(tx, 1000)).map((row) => row.runId);
          expect(found).toContain(planless);
          expect(found).not.toContain(planned);
        });

        it('reads a run’s stored context pack back as it was written, and null for a run with none (backlog 709)', async () => {
          const bare = await liveRun();
          expect(await store.runs.contextPack(tx, bare)).toBeNull();
          const stored = task();
          await store.tasks.insert(tx, stored);
          await store.tasks.recordStageEntered(tx, {
            taskId: stored.task.id,
            stage: 'refinement' as Slug,
            attempt: 1,
            causedByEventId: null,
          });
          const pack = {
            tier0: [{ path: 'knowledge/index.md', tokens: 120 }],
            tier1: [
              {
                path: 'knowledge/a.md',
                reason: 'paths' as const,
                score: 0.75,
                tokens: 40,
                validated: true,
              },
              {
                path: 'knowledge/b.md',
                reason: 'trigger' as const,
                score: 0.5,
                tokens: 30,
                validated: false,
              },
            ],
            budget_tokens: 8000,
            total_tokens: 190,
            kb_commit: null,
          };
          const runId = nextId();
          await store.runs.insert(tx, {
            id: runId,
            taskId: stored.task.id,
            projectId,
            stage: 'refinement' as Slug,
            role: 'product_manager',
            mode: 'normal',
            attempt: 1,
            model: 'claude-opus-5',
            effort: 'medium',
            promptVersion: 'basic@1+product_manager',
            systemPrompt: null,
            userPrompt: null,
            redactionCount: 0,
            contextPack: pack,
            settings: null,
            reserveUsd: null,
            promptsWithheld: null,
            providerMode: 'api',
            status: 'created',
            terminalReason: null,
            sessionId: null,
            numTurns: 0,
            usage: null,
            cost: null,
            wallMs: 0,
            createdAt: '2026-06-01T09:00:00.000Z' as IsoDateTime,
            startedAt: null,
          });
          expect(await store.runs.contextPack(tx, runId)).toEqual(pack);
        });

        // Last in its case: on PostgreSQL the refused insert aborts the case's transaction.
        it('refuses a second open or claimed stage offer for one task (the job singleton’s successor)', async () => {
          const first = await liveRun();
          const { taskId } = await claimed(first);
          const second = await liveRun({ taskId });
          await expect(
            store.offers.insert(tx, {
              id: nextId(),
              runId: second,
              taskId,
              projectId,
              stage: 'refinement' as Slug,
              attempt: 1,
              kind: 'stage',
              offeredAt: '2026-06-01T09:00:03.000Z' as IsoDateTime,
              routing: unroutedOfferForTest('2026-06-01T09:00:03.000Z' as IsoDateTime),
            }),
          ).rejects.toThrow();
        });
      });

      it('answers false rather than throwing when a lease is asked for a run that does not exist', async () => {
        expect(
          await store.runs.renewLease(tx, {
            runId: nextId(),
            owner: 'server-1',
            epoch: 1,
            expiresAt: '2026-06-01T09:05:00.000Z' as IsoDateTime,
          }),
        ).toBe(false);
      });

      it('refuses to finish a run it has never seen', async () => {
        await expect(
          store.runs.finish(tx, {
            runId: nextId(),
            status: 'completed',
            terminalReason: 'success',
            sessionId: null,
            numTurns: 0,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              cache_write_5m_tokens: 0,
              cache_write_1h_tokens: 0,
              cache_read_tokens: 0,
            },
            cost: { usd: 0, is_estimate: true, price_list_id: null },
            wallMs: 0,
          }),
        ).rejects.toThrow();
      });
      describe('run commands (WP-85, TD-028 decision 9)', () => {
        const OWNER = 'runner-host:0000beef';
        const steerOf = (text: string) => ({
          kind: 'steer' as const,
          text,
          authorUserId: userId,
          authorLabel: 'Ada',
        });
        const leased = async (owner = OWNER): Promise<{ runId: Id; taskId: Id }> => {
          const runId = await liveRun();
          // WP-274: the lease is written by the offer's one claim.
          await claimed(runId, owner);
          const run = await store.runs.load(tx, runId);
          return { runId, taskId: run?.taskId as Id };
        };
        const recordOn = async (
          target: { runId: Id; taskId: Id },
          instruction: Parameters<
            PipelineStore['runCommands']['insert']
          >[1]['instruction'] = steerOf('check the rounding'),
        ): Promise<Id> => {
          const id = nextId();
          await store.runCommands.insert(tx, {
            id,
            runId: target.runId,
            taskId: target.taskId,
            actorUserId: userId,
            instruction,
          });
          return id;
        };
        const end = async (runId: Id): Promise<boolean> =>
          store.runs.finish(tx, {
            runId,
            status: 'completed',
            terminalReason: 'success',
            sessionId: null,
            numTurns: 1,
            usage: MEASURED.usage,
            cost: { usd: 1, is_estimate: false, price_list_id: null },
            wallMs: 10,
          });

        it('locks a run and answers its status and lease holder, or null for no such run', async () => {
          const target = await leased();
          const expected = {
            runId: target.runId,
            taskId: target.taskId,
            status: 'running',
            leaseOwner: OWNER,
            // WP-101: what a cancel compares with its clock to choose its branch.
            leaseExpiresAt: '2026-06-01T09:05:00.000Z',
            // No session reported yet: no `init` entry, and `runs.session_id` waits for the end.
            sessionId: null,
          };
          expect(await store.runCommands.lockRun(tx, target.runId)).toEqual(expected);
          // A cancel's exclusive read answers the same row (WP-101).
          expect(await store.runCommands.lockRun(tx, target.runId, { forUpdate: true })).toEqual(
            expected,
          );
          expect(await store.runCommands.lockRun(tx, nextId())).toBeNull();
          // A run no process ever leased has neither half.
          const unleased = await liveRun();
          expect(await store.runCommands.lockRun(tx, unleased)).toMatchObject({
            leaseOwner: null,
            leaseExpiresAt: null,
          });
        });

        it('finds a task’s live run, and none once it has ended', async () => {
          const target = await leased();
          expect((await store.runCommands.lockLiveRunOf(tx, target.taskId))?.runId).toBe(
            target.runId,
          );
          await end(target.runId);
          expect(await store.runCommands.lockLiveRunOf(tx, target.taskId)).toBeNull();
        });

        it('narrows the live run to a stage, for a retry that stops the stage’s run and no ask (backlog 494)', async () => {
          const target = await leased();
          // An ask on the same task: a live run attached to no stage.
          const ask = nextId();
          await store.runs.insert(tx, {
            id: ask,
            taskId: target.taskId,
            projectId,
            stage: null,
            role: 'product_manager',
            mode: 'normal',
            attempt: 1,
            model: 'claude-opus-5',
            effort: 'medium',
            promptVersion: 'basic@1+product_manager',
            systemPrompt: null,
            userPrompt: null,
            redactionCount: 0,
            contextPack: null,
            settings: null,
            reserveUsd: null,
            promptsWithheld: null,
            providerMode: 'api',
            status: 'running',
            terminalReason: null,
            sessionId: null,
            numTurns: 0,
            usage: null,
            cost: null,
            wallMs: 0,
            createdAt: '2026-06-01T09:00:00.000Z' as IsoDateTime,
            startedAt: null,
          });
          const atRefinement = { stage: 'refinement' as Slug };
          expect(
            (await store.runCommands.lockLiveRunOf(tx, target.taskId, atRefinement))?.runId,
          ).toBe(target.runId);
          // The exclusive read answers the same row.
          expect(
            (
              await store.runCommands.lockLiveRunOf(tx, target.taskId, {
                ...atRefinement,
                forUpdate: true,
              })
            )?.runId,
          ).toBe(target.runId);
          expect(
            await store.runCommands.lockLiveRunOf(tx, target.taskId, {
              stage: 'architecture' as Slug,
            }),
          ).toBeNull();
          await end(target.runId);
          // Only the ask is live now, and it is no stage's run.
          expect(await store.runCommands.lockLiveRunOf(tx, target.taskId, atRefinement)).toBeNull();
          expect((await store.runCommands.lockLiveRunOf(tx, target.taskId))?.runId).toBe(ask);
        });

        it('lists the pending commands of the live runs this owner leases, oldest first, bounded', async () => {
          const mine = await leased();
          const mineToo = await leased();
          const theirs = await leased('another-host:1');
          const first = await recordOn(mine, steerOf('first'));
          // On a second run of mine: a steer behind a stop on the *same* run is its own case below.
          const second = await recordOn(mineToo, {
            kind: 'take_over',
            branch: 'agentic/ACME-1',
            commitMessage: 'wip: hand-over to Ada',
            tarball: true,
            keepUntil: '2026-06-15T09:00:00.000Z' as IsoDateTime,
          });
          await recordOn(theirs, steerOf('not mine'));

          const pending = await store.runCommands.pending(tx, { owner: OWNER, limit: 10 });
          expect(pending.map((row) => row.id)).toEqual([first, second]);
          // The instruction round-trips through the stored payload, both shapes.
          expect(pending[0]?.instruction).toEqual(steerOf('first'));
          expect(pending[1]?.instruction).toEqual({
            kind: 'take_over',
            branch: 'agentic/ACME-1',
            commitMessage: 'wip: hand-over to Ada',
            tarball: true,
            keepUntil: '2026-06-15T09:00:00.000Z',
          });
          expect(pending[0]?.actorUserId).toBe(userId);
          expect(pending.map((row) => row.kind)).toEqual(['steer', 'take_over']);
          expect(
            (await store.runCommands.pending(tx, { owner: OWNER, limit: 1 })).map((row) => row.id),
          ).toEqual([first]);
          expect(
            await store.runCommands.pending(tx, { owner: OWNER, runId: theirs.runId, limit: 10 }),
          ).toEqual([]);
        });

        it('stamps applied once, only for the owner of a live run, and never after a refusal', async () => {
          const target = await leased();
          const id = await recordOn(target);

          expect(await store.runCommands.markApplied(tx, { id, owner: 'another-host:1' })).toBe(
            false,
          );
          expect(await store.runCommands.markApplied(tx, { id, owner: OWNER })).toBe(true);
          // The arbiter: the second path to reach the row writes nothing (standing rule 9).
          expect(await store.runCommands.markApplied(tx, { id, owner: OWNER })).toBe(false);
          expect(await store.runCommands.markRefused(tx, { id, reason: 'register_miss' })).toBe(
            false,
          );
          expect(await store.runCommands.pending(tx, { owner: OWNER, limit: 10 })).toEqual([]);

          const refused = await recordOn(target);
          expect(
            await store.runCommands.markRefused(tx, { id: refused, reason: 'register_miss' }),
          ).toBe(true);
          expect(await store.runCommands.markApplied(tx, { id: refused, owner: OWNER })).toBe(
            false,
          );
        });

        it('turns an applied stamp into delivery_failed once, and never a pending row (review round 1)', async () => {
          const target = await leased();
          const pendingId = await recordOn(target, steerOf('never taken'));
          expect(await store.runCommands.markDeliveryFailed(tx, { id: pendingId })).toBe(false);
          expect(
            (await store.runCommands.pending(tx, { owner: OWNER, limit: 10 })).map((row) => row.id),
          ).toEqual([pendingId]);

          const taken = await recordOn(target, steerOf('taken, then refused by the session'));
          expect(await store.runCommands.markApplied(tx, { id: pendingId, owner: OWNER })).toBe(
            true,
          );
          expect(await store.runCommands.markApplied(tx, { id: taken, owner: OWNER })).toBe(true);
          expect(await store.runCommands.markDeliveryFailed(tx, { id: taken })).toBe(true);
          // Once: a second correction writes nothing, and the row is not pending again.
          expect(await store.runCommands.markDeliveryFailed(tx, { id: taken })).toBe(false);
          expect(await store.runCommands.pending(tx, { owner: OWNER, limit: 10 })).toEqual([]);
          expect(await store.runCommands.markApplied(tx, { id: taken, owner: OWNER })).toBe(false);
        });

        it('closes a run’s pending commands run_ended when the run ends, and applies none late (criterion 3)', async () => {
          const target = await leased();
          const applied = await recordOn(target, steerOf('in time'));
          await store.runCommands.markApplied(tx, { id: applied, owner: OWNER });
          const pending = await recordOn(target, steerOf('too late'));

          expect(await end(target.runId)).toBe(true);

          // Nothing is pending any more, and the late one cannot be stamped applied.
          expect(await store.runCommands.pending(tx, { owner: OWNER, limit: 10 })).toEqual([]);
          expect(await store.runCommands.markApplied(tx, { id: pending, owner: OWNER })).toBe(
            false,
          );
          // It was closed, not left: a refusal cannot be written over it either.
          expect(
            await store.runCommands.markRefused(tx, { id: pending, reason: 'register_miss' }),
          ).toBe(false);
          // A second ending (the loser of `finish`) closes nothing and changes nothing.
          expect(await end(target.runId)).toBe(false);
        });

        it('round-trips a cancel, and holds a run’s steers behind a stop until its ending closes them (WP-101)', async () => {
          const target = await leased();
          const steer = await recordOn(target, steerOf('recorded before the stop'));
          const cancel = await recordOn(target, { kind: 'cancel' });

          // The stop is handed out; the steer recorded before it is not (run-commands.ts decision 5).
          const pending = await store.runCommands.pending(tx, { owner: OWNER, limit: 10 });
          expect(pending.map((row) => [row.id, row.kind])).toEqual([[cancel, 'cancel']]);
          expect(pending[0]?.instruction).toEqual({ kind: 'cancel' });

          // Applied, the stop still holds the steer back: the session is winding down.
          expect(await store.runCommands.markApplied(tx, { id: cancel, owner: OWNER })).toBe(true);
          expect(await store.runCommands.pending(tx, { owner: OWNER, limit: 10 })).toEqual([]);

          // The run's own ending closes it run_ended — criterion 4's shape, at the port.
          expect(await end(target.runId)).toBe(true);
          expect(await store.runCommands.markApplied(tx, { id: steer, owner: OWNER })).toBe(false);
          expect(
            await store.runCommands.markRefused(tx, { id: steer, reason: 'register_miss' }),
          ).toBe(false);
        });

        it('lets a steer through again once the stop in front of it was refused (WP-101)', async () => {
          const target = await leased();
          const stop = await recordOn(target, {
            kind: 'take_over',
            branch: 'agentic/ACME-1',
            commitMessage: 'wip: hand-over to Ada',
            tarball: false,
            keepUntil: '2026-06-15T09:00:00.000Z' as IsoDateTime,
          });
          const steer = await recordOn(target, steerOf('after a stop nobody applied'));
          expect(
            (await store.runCommands.pending(tx, { owner: OWNER, limit: 10 })).map((row) => row.id),
          ).toEqual([stop]);
          // A refused stop stops nothing, so the steer is the session's again.
          expect(
            await store.runCommands.markRefused(tx, { id: stop, reason: 'register_miss' }),
          ).toBe(true);
          expect(
            (await store.runCommands.pending(tx, { owner: OWNER, limit: 10 })).map((row) => row.id),
          ).toEqual([steer]);
        });

        it('admits a steer only while its author has none recorded inside the window (WP-101)', async () => {
          const target = await leased();
          const window = { userId, windowMs: 60_000 };
          expect(await store.runCommands.admitSteer(tx, window)).toBe(true);
          // Only steers count: a stop by the same person is not a message.
          await recordOn(target, { kind: 'cancel' });
          expect(await store.runCommands.admitSteer(tx, window)).toBe(true);
          await recordOn(target, steerOf('one'));
          expect(await store.runCommands.admitSteer(tx, window)).toBe(false);
          // Per user: somebody else's window is untouched.
          expect(await store.runCommands.admitSteer(tx, { ...window, userId: nextId() })).toBe(
            true,
          );
          // The boundary from the other side (rule 42): a row exactly as old as the window is out.
          expect(await store.runCommands.admitSteer(tx, { ...window, windowMs: 0 })).toBe(true);
        });

        it('refuses a second row under one id — the Idempotency-Key’s second line', async () => {
          const target = await leased();
          const id = await recordOn(target);
          await expect(
            store.runCommands.insert(tx, {
              id,
              runId: target.runId,
              taskId: target.taskId,
              actorUserId: userId,
              instruction: steerOf('again'),
            }),
          ).rejects.toThrow();
        });
      });
    });

    describe('questions', () => {
      it('keeps the stage it was asked from, and stops being open once answered', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const questionId = nextId();
        const question = {
          id: questionId,
          taskId: stored.task.id,
          projectId,
          stage: 'refinement' as const,
          runId: null,
          text: 'Which currency?',
          options: ['EUR', 'CZK'],
          blocking: true,
          status: 'open' as const,
          askedAt: '2026-06-01T09:00:00.000Z' as const,
          deadlineAt: null,
          remindersSent: 0,
          answer: null,
          answeredByUserId: null,
          answeredVia: null,
          answeredAt: null,
          sequence: 1,
        };
        await store.questions.insert(tx, question);

        expect((await store.questions.open(tx, stored.task.id)).map((entry) => entry.id)).toEqual([
          questionId,
        ]);
        const loaded = await store.questions.load(tx, questionId);
        expect(loaded?.stage).toBe('refinement');
        expect(loaded?.options).toEqual(['EUR', 'CZK']);

        await store.questions.save(tx, {
          ...question,
          status: 'answered',
          answer: 'EUR',
          answeredByUserId: userId,
          answeredVia: 'ticket',
          answeredAt: '2026-06-01T10:00:00.000Z',
        });
        expect(await store.questions.open(tx, stored.task.id)).toEqual([]);
        expect((await store.questions.load(tx, questionId))?.answer).toBe('EUR');
      });

      it('counts one reminder only while open, and never lets `save` put the count back (WP-84)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const questionId = nextId();
        const question = {
          id: questionId,
          taskId: stored.task.id,
          projectId,
          stage: 'refinement' as const,
          runId: null,
          text: 'Which currency?',
          options: null,
          blocking: true,
          status: 'open' as const,
          askedAt: '2026-06-05T16:00:00.000Z' as const,
          deadlineAt: '2026-06-08T16:00:00.000Z' as const,
          remindersSent: 0,
          answer: null,
          answeredByUserId: null,
          answeredVia: null,
          answeredAt: null,
          sequence: 1,
        };
        await store.questions.insert(tx, question);

        // A count read at 0 moves it to 1, once; a stale count moves nothing.
        expect(await store.questions.recordReminder(tx, { id: questionId, sent: 0 })).toBe(true);
        expect(await store.questions.recordReminder(tx, { id: questionId, sent: 0 })).toBe(false);
        expect((await store.questions.load(tx, questionId))?.remindersSent).toBe(1);

        // An answer saved over the snapshot read before the reminder keeps the reminder's count.
        await store.questions.save(tx, {
          ...question,
          status: 'answered',
          answer: 'EUR',
          answeredByUserId: userId,
          answeredVia: 'ticket',
          answeredAt: '2026-06-08T12:30:00.000Z',
        });
        const answered = await store.questions.load(tx, questionId);
        expect(answered?.status).toBe('answered');
        expect(answered?.remindersSent).toBe(1);
        // …and an answered question is not reminded about.
        expect(await store.questions.recordReminder(tx, { id: questionId, sent: 1 })).toBe(false);
        expect((await store.questions.load(tx, questionId))?.remindersSent).toBe(1);
      });

      it('stores the deadline it was created with and reads it back (WP-56)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const questionId = nextId();
        await store.questions.insert(tx, {
          id: questionId,
          taskId: stored.task.id,
          projectId,
          stage: 'refinement',
          runId: null,
          text: 'Which currency?',
          options: null,
          blocking: true,
          status: 'open',
          askedAt: '2026-06-05T16:00:00.000Z',
          deadlineAt: '2026-06-08T16:00:00.000Z',
          remindersSent: 0,
          answer: null,
          answeredByUserId: null,
          answeredVia: null,
          answeredAt: null,
          sequence: 1,
        });
        expect((await store.questions.load(tx, questionId))?.deadlineAt).toBe(
          '2026-06-08T16:00:00.000Z',
        );
      });
    });

    describe('the take-over a human still holds (WP-56)', () => {
      const takenOverPayload = (taskId: Id, projectIdOf: Id) => ({
        project_id: projectIdOf,
        task_id: taskId,
        branch: 'agentic/ACME-7',
        session_id: 'session-0001',
        stage: 'implementation',
      });

      /** Appends `types` to a fresh task's stream, one per second from 09:00, and reads it back. */
      const streamOf = async (...types: string[]) => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const ids: Id[] = [];
        for (const [index, type] of types.entries()) {
          const id = nextId();
          ids.push(id);
          await appendTaskEvent({
            id,
            taskId: stored.task.id,
            seq: index + 1,
            type,
            payload:
              type === 'task.taken_over'
                ? takenOverPayload(stored.task.id, projectId)
                : { project_id: projectId, task_id: stored.task.id },
            occurredAt: `2026-06-05T09:00:0${index}.000Z` as IsoDateTime,
          });
        }
        return { taskId: stored.task.id, ids };
      };

      /**
       * WP-131 review round 2's residual, closed: which cap paused a task — the read behind
       * `raiseTaskBudgetCommand`'s `409 not_paused_by_task_cap` — over the stream itself. The task
       * cap's pause answers `task` (the raise is admitted); a project's answers `project` and one
       * appended before `budget_scope` existed names nothing (both refused); and it is the
       * **newest** pause that decides, so an older task-cap pause under a newer person's pause is
       * refused too.
       */
      it('reads which cap paused a task off its newest pause, and nothing for an older pause (WP-131)', async () => {
        const pausedWith = async (...payloads: Readonly<Record<string, unknown>>[]) => {
          const stored = task();
          await store.tasks.insert(tx, stored);
          for (const [index, extra] of payloads.entries()) {
            await appendTaskEvent({
              id: nextId(),
              taskId: stored.task.id,
              seq: index + 1,
              type: 'task.paused',
              payload: { project_id: projectId, task_id: stored.task.id, ...extra },
              occurredAt: `2026-06-05T10:00:0${index}.000Z` as IsoDateTime,
            });
          }
          return stored.task.id;
        };
        const byTask = await pausedWith({ reason: 'budget', budget_scope: 'task' });
        const byProject = await pausedWith({ reason: 'budget', budget_scope: 'project' });
        const unscoped = await pausedWith({ reason: 'budget' });
        const newerManual = await pausedWith(
          { reason: 'budget', budget_scope: 'task' },
          { reason: 'manual' },
        );
        const newerTask = await pausedWith(
          { reason: 'budget', budget_scope: 'project' },
          { reason: 'budget', budget_scope: 'task' },
        );
        expect(await store.tasks.pausedBudgetScope(tx, byTask)).toBe('task');
        expect(await store.tasks.pausedBudgetScope(tx, byProject)).toBe('project');
        expect(await store.tasks.pausedBudgetScope(tx, unscoped)).toBeNull();
        expect(await store.tasks.pausedBudgetScope(tx, newerManual)).toBeNull();
        expect(await store.tasks.pausedBudgetScope(tx, newerTask)).toBe('task');
        const never = task();
        await store.tasks.insert(tx, never);
        expect(await store.tasks.pausedBudgetScope(tx, never.task.id)).toBeNull();
      });

      /**
       * S-27.1, BACKLOG 1480: every pause and what ended it — the first `task.resumed` or
       * `task.stage.entered` after it, and nothing else (an escalation does not end a pause) — and
       * an open pause as `null`. What finds the approval wait a pause interrupted and what shifts an
       * approval's reminders by the time its task spent paused.
       */
      it('reads every pause and what ended it, and an open pause as null (S-27.1)', async () => {
        const { taskId } = await streamOf(
          'task.created',
          'task.paused',
          'task.escalated',
          'task.resumed',
          'task.paused',
          'task.stage.entered',
          'task.paused',
        );
        expect(await store.tasks.pauses(tx, taskId)).toEqual([
          { pausedAt: '2026-06-05T09:00:01.000Z', endedAt: '2026-06-05T09:00:03.000Z' },
          { pausedAt: '2026-06-05T09:00:04.000Z', endedAt: '2026-06-05T09:00:05.000Z' },
          { pausedAt: '2026-06-05T09:00:06.000Z', endedAt: null },
        ]);
        const never = await streamOf('task.created', 'task.stage.entered');
        expect(await store.tasks.pauses(tx, never.taskId)).toEqual([]);
      });

      it('answers null for a task nobody took over', async () => {
        const { taskId } = await streamOf('task.created', 'task.stage.entered');
        expect(await store.tasks.takenOver(tx, taskId)).toBeNull();
      });

      it('answers the newest take-over, with its branch, session, stage and instant', async () => {
        const { taskId, ids } = await streamOf(
          'task.created',
          'task.stage.entered',
          'task.taken_over',
        );
        expect(await store.tasks.takenOver(tx, taskId)).toEqual({
          eventId: ids[2],
          at: '2026-06-05T09:00:02.000Z',
          branch: 'agentic/ACME-7',
          sessionId: 'session-0001',
          stage: 'implementation',
          // A system actor holds nothing, and with nobody to have acted the take-over is the last
          // activity (WP-44).
          holderUserId: null,
          lastActivityAt: '2026-06-05T09:00:02.000Z',
        });
      });

      it('moves the last activity to the holder’s own later command, and to nobody else’s (WP-44)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const taskId = stored.task.id;
        await appendTaskEvent({
          id: nextId(),
          taskId,
          seq: 1,
          type: 'task.taken_over',
          payload: takenOverPayload(taskId, projectId),
          occurredAt: '2026-06-05T09:00:00.000Z' as IsoDateTime,
          actorUserId: userId,
        });
        // Before the take-over: not activity on it.
        await recordHumanAction({ taskId, userId, at: '2026-06-04T09:00:00.000Z' as IsoDateTime });
        expect(await store.tasks.takenOver(tx, taskId)).toMatchObject({
          holderUserId: userId,
          lastActivityAt: '2026-06-05T09:00:00.000Z',
        });
        await recordHumanAction({ taskId, userId, at: '2026-06-10T11:00:00.000Z' as IsoDateTime });
        // Later still, but a bystander's: the clock stays with the holder.
        await recordHumanAction({
          taskId,
          userId: otherUserId,
          at: '2026-06-11T11:00:00.000Z' as IsoDateTime,
        });
        expect(await store.tasks.takenOver(tx, taskId)).toMatchObject({
          at: '2026-06-05T09:00:00.000Z',
          holderUserId: userId,
          lastActivityAt: '2026-06-10T11:00:00.000Z',
        });
      });

      it('still answers it after an escalation, because the person still holds the task', async () => {
        const { taskId, ids } = await streamOf('task.created', 'task.taken_over', 'task.escalated');
        expect((await store.tasks.takenOver(tx, taskId))?.eventId).toBe(ids[1]);
      });

      it.each([
        'task.handed_back',
        'task.resumed',
        'task.stage.entered',
        'task.completed',
        'task.cancelled',
      ])('answers null once %s follows the take-over', async (ending) => {
        const { taskId } = await streamOf('task.created', 'task.taken_over', ending);
        expect(await store.tasks.takenOver(tx, taskId)).toBeNull();
      });

      it('answers the second take-over when the first was handed back', async () => {
        const { taskId, ids } = await streamOf(
          'task.taken_over',
          'task.handed_back',
          'task.taken_over',
        );
        expect(await store.tasks.takenOver(tx, taskId)).toMatchObject({
          eventId: ids[2],
          at: '2026-06-05T09:00:02.000Z',
        });
      });
    });

    /**
     * WP-178 criterion (14): the status changes a task's ticket went through since its latest entry
     * into a stage, newest first — what `HumanReturnInput.leftQa` is read from. Ordered across the
     * task's stream and the project's by the log's position.
     */
    /**
     * WP-178 review (TD-029 decision 7's amendment (a) and (b), migration 0089): the ticket's status
     * at a human stage's entry is written once and never moved; a sighting at `qa` is never cleared.
     */
    it('records a human stage entry’s ticket status once, and keeps a sighting at qa (WP-178 review)', async () => {
      const stored = task();
      await store.tasks.insert(tx, stored);
      const taskId = stored.task.id;
      await store.tasks.recordStageEntered(tx, {
        taskId,
        stage: 'qa' as Slug,
        attempt: 1,
        causedByEventId: null,
      });
      const observe = (entryStatus: string, seenAtQa: boolean, attempt = 1) =>
        store.tasks.observeHumanStageStatus(tx, {
          taskId,
          stage: 'qa' as Slug,
          attempt,
          entryStatus,
          seenAtQa,
        });
      expect(await observe('Reviewed', false)).toEqual({
        entryStatus: 'Reviewed',
        seenAtQa: false,
      });
      expect(await observe('Testing', true)).toEqual({ entryStatus: 'Reviewed', seenAtQa: true });
      expect(await observe('Finished', false)).toEqual({ entryStatus: 'Reviewed', seenAtQa: true });
      // An attempt with no row records nothing.
      expect(await observe('Finished', false, 2)).toBeNull();
    });

    /**
     * S-28.17, TD-029 Amendment F.2: the statuses the platform moved the ticket to since a human
     * stage attempt's entry — successful `transition_ticket` audit rows landed no earlier than the
     * entry and created no earlier than `since`, newest first.
     */
    it('reads the platform’s own ticket transitions landed since a stage entry (S-28.17)', async () => {
      const stored = task();
      await store.tasks.insert(tx, stored);
      const taskId = stored.task.id;
      const other = task();
      await store.tasks.insert(tx, other);
      const read = (since: string | null = null, attempt = 1) =>
        store.tasks.platformTicketTransitionsSinceEntry(tx, {
          taskId,
          stage: 'qa' as Slug,
          attempt,
          since,
        });
      // No stage row yet: nothing.
      await recordTicketTransition({ taskId, to: 'Reviewed', status: 'ok', offsetMs: 60_000 });
      expect(await read()).toEqual([]);

      await recordTicketTransition({ taskId, to: 'Doing', status: 'ok', offsetMs: -60_000 });
      await store.tasks.recordStageEntered(tx, {
        taskId,
        stage: 'qa' as Slug,
        attempt: 1,
        causedByEventId: null,
      });
      await recordTicketTransition({ taskId, to: 'Testing', status: 'ok', offsetMs: 120_000 });
      await recordTicketTransition({ taskId, to: 'Shadowed', status: 'would_have', offsetMs: 1 });
      await recordTicketTransition({ taskId, to: 'Refused', status: 'failed', offsetMs: 1 });
      await recordTicketTransition({ taskId, to: 'Replayed', status: 'replayed', offsetMs: 1 });
      await recordTicketTransition({
        taskId: other.task.id,
        to: 'Elsewhere',
        status: 'ok',
        offsetMs: 1,
      });

      // Landed after the entry, `ok`, this task's — newest first; the claim's move before it is not.
      expect(await read()).toEqual(['Testing', 'Reviewed']);
      // `since` bounds the creation instant from below.
      expect(await read(new Date(Date.now() + 90_000).toISOString())).toEqual(['Testing']);
      // Another attempt has no row: nothing.
      expect(await read(null, 2)).toEqual([]);
    });

    /** M28 ruling R1 (migration 0111): the first sighting of a forward move is written once. */
    it('records the first forward sighting of a human stage entry once (M28 R1)', async () => {
      const stored = task();
      await store.tasks.insert(tx, stored);
      const taskId = stored.task.id;
      await store.tasks.recordStageEntered(tx, {
        taskId,
        stage: 'ready_for_merge' as Slug,
        attempt: 1,
        causedByEventId: null,
      });
      const observe = (at: string, attempt = 1) =>
        store.tasks.observeTicketForward(tx, {
          taskId,
          stage: 'ready_for_merge' as Slug,
          attempt,
          at,
        });
      expect(await observe('2026-11-10T10:00:00.000Z')).toBe('2026-11-10T10:00:00.000Z');
      expect(await observe('2026-11-10T11:00:00.000Z')).toBe('2026-11-10T10:00:00.000Z');
      expect(await observe('2026-11-10T11:00:00.000Z', 2)).toBeNull();
    });

    /** M28 ruling R2 (migration 0111): the handled ledger is idempotent and read newest first. */
    it('records the handled ledger once per (source, thread, kind, last note), newest first (M28 R2)', async () => {
      const stored = task();
      await store.tasks.insert(tx, stored);
      const taskId = stored.task.id;
      const row = {
        taskId,
        source: 'mr_thread' as const,
        threadId: 'abc123',
        lastNoteId: '17',
        runId: null,
        kind: 'answered' as const,
        author: null,
        writtenAt: null,
        handledAt: '2026-11-10T10:00:00.000Z',
      };
      expect(await store.tasks.recordConversationHandled(tx, [row])).toBe(1);
      // A replay adds nothing; a newer note in the same thread, or a null note twice, is one row each.
      expect(
        await store.tasks.recordConversationHandled(tx, [
          { ...row, handledAt: '2026-11-10T10:05:00.000Z' },
        ]),
      ).toBe(0);
      expect(
        await store.tasks.recordConversationHandled(tx, [
          {
            ...row,
            source: 'ticket_comment',
            threadId: '10001',
            lastNoteId: null,
            kind: 'seen',
            author: 'Petr',
            writtenAt: '2026-11-10T10:43:00.000Z',
            handledAt: '2026-11-10T11:00:00.000Z',
          },
        ]),
      ).toBe(1);
      expect(
        await store.tasks.recordConversationHandled(tx, [
          {
            ...row,
            source: 'ticket_comment',
            threadId: '10001',
            lastNoteId: null,
            kind: 'seen',
            author: 'Petr',
            writtenAt: '2026-11-10T10:43:00.000Z',
            handledAt: '2026-11-10T11:30:00.000Z',
          },
        ]),
      ).toBe(0);
      const read = await store.tasks.conversationHandled(tx, taskId);
      expect(read.map((entry) => [entry.source, entry.threadId, entry.kind])).toEqual([
        ['ticket_comment', '10001', 'seen'],
        ['mr_thread', 'abc123', 'answered'],
      ]);
      expect(read[0]).toMatchObject({
        author: 'Petr',
        writtenAt: '2026-11-10T10:43:00.000Z',
        handledAt: '2026-11-10T11:00:00.000Z',
        lastNoteId: null,
      });
    });

    describe('the ticket status changes since a stage entry (WP-178)', () => {
      const ticketEvent = (key: string, from: string, to: string, id: string | null = null) => ({
        project_id: projectId,
        task_id: null,
        ticket: { ...TICKET(key), ...(id === null ? {} : { id }) },
        from,
        to,
      });

      it('answers the changes after the newest entry, newest first, for this ticket only', async () => {
        const stored = task({}, 'QA-1');
        await store.tasks.insert(tx, stored);
        const taskId = stored.task.id;
        let projectSeq = 0;
        let taskSeq = 0;
        const onTask = async (stage: string) => {
          taskSeq += 1;
          await appendTaskEvent({
            id: nextId(),
            taskId,
            seq: taskSeq,
            type: 'task.stage.entered',
            payload: { project_id: projectId, task_id: taskId, stage, attempt: taskSeq },
            occurredAt: `2026-06-05T09:00:0${taskSeq}.000Z` as IsoDateTime,
          });
        };
        const onProject = async (payload: Readonly<Record<string, unknown>>) => {
          projectSeq += 1;
          await appendTaskEvent({
            id: nextId(),
            taskId: projectId,
            streamType: 'project',
            seq: projectSeq,
            type: 'ticket.status.changed',
            payload,
            occurredAt: `2026-06-05T10:00:0${projectSeq}.000Z` as IsoDateTime,
          });
        };
        expect(
          await store.tasks.ticketStatusChangesSinceEntry(tx, { taskId, stage: 'qa', limit: 10 }),
        ).toEqual([]);
        await onTask('qa');
        await onProject(ticketEvent('QA-1', 'Reviewed', 'Testing'));
        await onTask('implementation');
        await onTask('qa');
        await onProject(ticketEvent('QA-1', 'Reviewed', 'Testing'));
        await onProject(ticketEvent('QA-2', 'Testing', 'Finished'));
        await onProject(ticketEvent('QA-1', 'Testing', 'Finished'));
        expect(
          await store.tasks.ticketStatusChangesSinceEntry(tx, { taskId, stage: 'qa', limit: 10 }),
        ).toEqual([
          { from: 'Testing', to: 'Finished' },
          { from: 'Reviewed', to: 'Testing' },
        ]);
        expect(
          await store.tasks.ticketStatusChangesSinceEntry(tx, { taskId, stage: 'qa', limit: 1 }),
        ).toEqual([{ from: 'Testing', to: 'Finished' }]);
        // WP-178 review round 2: oldest first, bounded from the entry's side.
        expect(
          await store.tasks.ticketStatusChangesSinceEntry(tx, {
            taskId,
            stage: 'qa',
            limit: 1,
            order: 'oldest_first',
          }),
        ).toEqual([{ from: 'Reviewed', to: 'Testing' }]);
        // Never entered: nothing, whatever the project's stream holds.
        expect(
          await store.tasks.ticketStatusChangesSinceEntry(tx, {
            taskId,
            stage: 'ready_for_merge',
            limit: 10,
          }),
        ).toEqual([]);
      });

      it('matches the ticket by its stable id when both carry one, as a signal is matched', async () => {
        const stored = task({}, 'QA-3');
        const withId = {
          ...stored,
          task: { ...stored.task, ticket: { ...stored.task.ticket, id: '10003' } },
        };
        await store.tasks.insert(tx, withId);
        const taskId = withId.task.id;
        await appendTaskEvent({
          id: nextId(),
          taskId,
          seq: 1,
          type: 'task.stage.entered',
          payload: { project_id: projectId, task_id: taskId, stage: 'qa', attempt: 1 },
          occurredAt: '2026-06-05T09:00:00.000Z' as IsoDateTime,
        });
        let seq = 0;
        for (const payload of [
          // The issue moved to a new key: the id still names it.
          ticketEvent('NEW-9', 'Testing', 'Finished', '10003'),
          // Another issue that now holds the old key: not this ticket.
          ticketEvent('QA-3', 'Testing', 'Sent back', '20004'),
        ]) {
          seq += 1;
          await appendTaskEvent({
            id: nextId(),
            taskId: projectId,
            streamType: 'project',
            seq,
            type: 'ticket.status.changed',
            payload,
            occurredAt: `2026-06-05T10:00:0${seq}.000Z` as IsoDateTime,
          });
        }
        expect(
          await store.tasks.ticketStatusChangesSinceEntry(tx, { taskId, stage: 'qa', limit: 10 }),
        ).toEqual([{ from: 'Testing', to: 'Finished' }]);
      });
    });

    describe('approvals', () => {
      it('keys an approval to one stage attempt, so a second plan needs a second approval', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const approvalId = nextId();
        const approval = {
          id: approvalId,
          taskId: stored.task.id,
          projectId,
          kind: 'plan' as const,
          status: 'pending' as const,
          requestedAt: '2026-06-01T09:00:00.000Z' as const,
          // WP-56: every approval carries one now; the column round-trips.
          deadlineAt: '2026-06-02T09:00:00.000Z' as const,
          decidedByUserId: null,
          decidedAt: null,
          reason: null,
          remindersSent: 0,
          sequence: 1,
        };
        await store.approvals.insert(tx, { approval, stage: 'architecture', attempt: 1 });

        expect(
          (
            await store.approvals.forStageAttempt(tx, {
              taskId: stored.task.id,
              kind: 'plan',
              stage: 'architecture',
              attempt: 1,
            })
          )?.approval.id,
        ).toBe(approvalId);
        expect((await store.approvals.load(tx, approvalId))?.approval.deadlineAt).toBe(
          '2026-06-02T09:00:00.000Z',
        );
        // The second attempt at the same stage is a different question.
        expect(
          await store.approvals.forStageAttempt(tx, {
            taskId: stored.task.id,
            kind: 'plan',
            stage: 'architecture',
            attempt: 2,
          }),
        ).toBeNull();

        await store.approvals.save(tx, {
          approval: {
            ...approval,
            status: 'approved',
            decidedByUserId: userId,
            decidedAt: '2026-06-01T10:00:00.000Z',
          },
          stage: 'architecture',
          attempt: 1,
        });
        expect((await store.approvals.load(tx, approvalId))?.approval.status).toBe('approved');
      });

      it('counts one reminder only while pending, and never lets `save` put the count back (WP-84)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const approvalId = nextId();
        const approval = {
          id: approvalId,
          taskId: stored.task.id,
          projectId,
          kind: 'plan' as const,
          status: 'pending' as const,
          requestedAt: '2026-06-05T16:00:00.000Z' as const,
          deadlineAt: '2026-06-08T16:00:00.000Z' as const,
          decidedByUserId: null,
          decidedAt: null,
          reason: null,
          remindersSent: 0,
          sequence: 1,
        };
        await store.approvals.insert(tx, { approval, stage: 'architecture', attempt: 1 });
        expect((await store.approvals.load(tx, approvalId))?.approval.remindersSent).toBe(0);

        expect(await store.approvals.recordReminder(tx, { id: approvalId, sent: 0 })).toBe(true);
        expect(await store.approvals.recordReminder(tx, { id: approvalId, sent: 0 })).toBe(false);
        expect((await store.approvals.load(tx, approvalId))?.approval.remindersSent).toBe(1);

        await store.approvals.save(tx, {
          approval: {
            ...approval,
            status: 'approved',
            decidedByUserId: userId,
            decidedAt: '2026-06-08T12:30:00.000Z',
          },
          stage: 'architecture',
          attempt: 1,
        });
        const decided = await store.approvals.load(tx, approvalId);
        expect(decided?.approval.status).toBe('approved');
        expect(decided?.approval.remindersSent).toBe(1);
        expect(await store.approvals.recordReminder(tx, { id: approvalId, sent: 1 })).toBe(false);
      });

      /**
       * TD-035 (migration 0103): the subject and the reasons are written **once, by the insert**, and
       * `save` — the decision's write — never names them, so a decision cannot rewrite what was
       * asked. Both halves (rule 42): a row inserted with them reads them back, a row inserted
       * without them reads *not recorded*, and neither moves through a save.
       */
      it('records the subject and the reasons at insert, and never through save (TD-035)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const planId = nextId();
        await store.artifacts.insert(tx, {
          id: planId,
          taskId: stored.task.id,
          type: 'ImplementationPlan',
          version: 1,
          markdown: null,
          data: { estimated_size: 'L' },
          schemaVersion: '1',
          producedByRunId: null,
          redactionCount: 0,
          createdAt: '2026-06-01T09:00:00.000Z',
        });
        const approvalOf = (id: Id, kind: 'plan' | 'budget') => ({
          id,
          taskId: stored.task.id,
          projectId,
          kind,
          status: 'pending' as const,
          requestedAt: '2026-06-01T09:30:00.000Z' as IsoDateTime,
          deadlineAt: null,
          decidedByUserId: null,
          decidedAt: null,
          reason: null,
          remindersSent: 0,
          sequence: 1,
        });
        const reasons = [
          { code: 'risk_class' as const, classes: ['auth'] },
          {
            code: 'size_at_or_above' as const,
            size: 'L' as const,
            threshold: 'L' as const,
            source: 'dial' as const,
          },
        ];
        const planApprovalId = nextId();
        await store.approvals.insert(tx, {
          approval: approvalOf(planApprovalId, 'plan'),
          stage: 'architecture',
          attempt: 1,
          subjectArtifactId: planId,
          reasons,
        });
        const budgetApprovalId = nextId();
        const detail = {
          estimate_usd: 61.5,
          threshold_usd: 50,
          estimate_basis: 'project_history' as const,
          estimate_samples: 7,
        };
        await store.approvals.insert(tx, {
          approval: approvalOf(budgetApprovalId, 'budget'),
          stage: 'refinement',
          attempt: 1,
          subjectDetail: detail,
          reasons: [{ code: 'estimate_above_threshold', estimate_usd: 61.5, threshold_usd: 50 }],
        });
        const unrecordedId = nextId();
        await store.approvals.insert(tx, {
          approval: approvalOf(unrecordedId, 'plan'),
          stage: 'architecture',
          attempt: 2,
        });

        const plan = await store.approvals.load(tx, planApprovalId);
        expect(plan?.subjectArtifactId).toBe(planId);
        expect(plan?.reasons).toEqual(reasons);
        expect(plan?.subjectDetail ?? null).toBeNull();
        const budget = await store.approvals.load(tx, budgetApprovalId);
        expect(budget?.subjectDetail).toEqual(detail);
        expect(budget?.subjectArtifactId ?? null).toBeNull();
        const unrecorded = await store.approvals.load(tx, unrecordedId);
        expect(unrecorded?.subjectArtifactId ?? null).toBeNull();
        expect(unrecorded?.reasons ?? null).toBeNull();

        expect(await store.approvals.planSubject(tx, planApprovalId)).toEqual({
          artifactId: planId,
          basis: 'recorded',
        });
        // Not a plan approval, and a plan approval nothing pins: no subject, never a guess.
        expect(await store.approvals.planSubject(tx, budgetApprovalId)).toBeNull();
        expect(await store.approvals.planSubject(tx, unrecordedId)).toBeNull();

        // A save that names other values — the decision's own write — moves none of them.
        await store.approvals.save(tx, {
          approval: {
            ...approvalOf(planApprovalId, 'plan'),
            status: 'approved',
            decidedByUserId: userId,
            decidedAt: '2026-06-01T10:00:00.000Z' as IsoDateTime,
          },
          stage: 'architecture',
          attempt: 1,
          subjectArtifactId: null,
          reasons: [{ code: 'policy_always', source: 'dial' }],
        });
        const decided = await store.approvals.load(tx, planApprovalId);
        expect(decided?.approval.status).toBe('approved');
        expect(decided?.subjectArtifactId).toBe(planId);
        expect(decided?.reasons).toEqual(reasons);
        // S-28.8: only the low-risk rule's own insert says `auto_decided`; a person's is `false`.
        expect(decided?.autoDecided).toBe(false);
      });

      /**
       * S-28.8 (migration 0113, M28 ruling 5): a plan the low-risk rule let go ahead is inserted
       * **already approved** — its decision columns written by the insert, `auto_decided` true —
       * and a later save does not clear the flag.
       */
      it('inserts an approval the platform decided itself, decided, and keeps it so (S-28.8)', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const approvalId = nextId();
        const reasons = [
          {
            code: 'low_risk_auto' as const,
            confidence: 'high' as const,
            risk_level: 'low' as const,
            size: 'S' as const,
            files: 2,
          },
        ];
        await store.approvals.insert(tx, {
          approval: {
            id: approvalId,
            taskId: stored.task.id,
            projectId,
            kind: 'plan',
            status: 'approved',
            requestedAt: '2026-06-01T09:30:00.000Z' as IsoDateTime,
            deadlineAt: null,
            decidedByUserId: null,
            decidedAt: '2026-06-01T09:30:01.000Z' as IsoDateTime,
            reason: null,
            remindersSent: 0,
            sequence: 2,
          },
          stage: 'architecture',
          attempt: 1,
          reasons,
          autoDecided: true,
        });
        const loaded = await store.approvals.load(tx, approvalId);
        expect(loaded?.autoDecided).toBe(true);
        expect(loaded?.approval.status).toBe('approved');
        expect(loaded?.approval.decidedByUserId).toBeNull();
        expect(loaded?.approval.decidedAt).toBe('2026-06-01T09:30:01.000Z');
        expect(loaded?.reasons).toEqual(reasons);
        if (loaded === null) throw new Error('the approval was not stored');
        await store.approvals.save(tx, { ...loaded, autoDecided: false });
        expect((await store.approvals.load(tx, approvalId))?.autoDecided).toBe(true);
        const found = await store.approvals.forStageAttempt(tx, {
          taskId: stored.task.id,
          kind: 'plan',
          stage: 'architecture',
          attempt: 1,
        });
        expect(found?.autoDecided).toBe(true);
      });

      /**
       * `latestOfKind` — the **budget** gate's lookup (WP-28).
       *
       * It answers the opposite question from `forStageAttempt` on purpose, and the difference is
       * the difference between the two gates: a plan approval is about *a plan*, so a second plan
       * needs a second approval; a budget approval is about *the estimate*, which is written once,
       * so a task that has been asked is not asked again however many attempts its stage has had.
       * Both directions here (standing rule 42), plus the kind filter — a lookup that ignored the
       * kind would answer a budget question with a plan approval.
       */
      it('finds the newest approval of a kind whatever attempt asked for it', async () => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const approvalOf = (id: Id, kind: 'plan' | 'budget', requestedAt: string) => ({
          id,
          taskId: stored.task.id,
          projectId,
          kind,
          status: 'pending' as const,
          requestedAt: requestedAt as IsoDateTime,
          deadlineAt: null,
          decidedByUserId: null,
          decidedAt: null,
          reason: null,
          remindersSent: 0,
          sequence: 1,
        });

        expect(
          await store.approvals.latestOfKind(tx, { taskId: stored.task.id, kind: 'budget' }),
        ).toBeNull();

        const budgetId = nextId();
        await store.approvals.insert(tx, {
          approval: approvalOf(budgetId, 'budget', '2026-06-01T09:00:00.000Z'),
          stage: 'refinement',
          attempt: 1,
        });
        await store.approvals.insert(tx, {
          approval: approvalOf(nextId(), 'plan', '2026-06-01T11:00:00.000Z'),
          stage: 'architecture',
          attempt: 3,
        });

        // Recorded at attempt 1 and found while the task is on attempt 3: the attempt is stored
        // truthfully and is not part of this key.
        const found = await store.approvals.latestOfKind(tx, {
          taskId: stored.task.id,
          kind: 'budget',
        });
        expect(found?.approval.id).toBe(budgetId);
        expect(found?.attempt).toBe(1);
        expect(found?.stage).toBe('refinement');

        // A decided approval still counts as *asked*: the question a second ask would put is the
        // one already answered.
        await store.approvals.save(tx, {
          approval: {
            ...approvalOf(budgetId, 'budget', '2026-06-01T09:00:00.000Z'),
            status: 'rejected',
            decidedByUserId: userId,
            decidedAt: '2026-06-01T10:00:00.000Z' as IsoDateTime,
          },
          stage: 'refinement',
          attempt: 1,
        });
        expect(
          (await store.approvals.latestOfKind(tx, { taskId: stored.task.id, kind: 'budget' }))
            ?.approval.status,
        ).toBe('rejected');

        // Newest wins when there are two of the same kind…
        const newer = nextId();
        await store.approvals.insert(tx, {
          approval: approvalOf(newer, 'budget', '2026-06-02T09:00:00.000Z'),
          stage: 'refinement',
          attempt: 2,
        });
        expect(
          (await store.approvals.latestOfKind(tx, { taskId: stored.task.id, kind: 'budget' }))
            ?.approval.id,
        ).toBe(newer);

        // …and another task's approvals are not this task's.
        const other = task();
        await store.tasks.insert(tx, other);
        expect(
          await store.approvals.latestOfKind(tx, { taskId: other.task.id, kind: 'budget' }),
        ).toBeNull();
      });

      /**
       * S-28.16 (M28 ruling B2 (4)): the settle row's read — pending **budget** approvals whose
       * estimate rests on fewer than the floor — and `save` setting `auto_decided` for a decision the
       * platform made after the insert. Filtered to this case's rows: the table is shared.
       */
      it('finds pending budget approvals below a sample floor, and save marks one platform-decided', async () => {
        const approvalOf = (id: Id, taskId: Id, kind: 'plan' | 'budget') => ({
          id,
          taskId,
          projectId,
          kind,
          status: 'pending' as const,
          requestedAt: '2026-06-01T09:00:00.000Z' as IsoDateTime,
          deadlineAt: null,
          decidedByUserId: null,
          decidedAt: null,
          reason: null,
          remindersSent: 0,
          sequence: 1,
        });
        const detail = (samples: number | null) => ({
          estimate_usd: 123.66,
          threshold_usd: 50,
          estimate_basis: 'project_history' as const,
          estimate_samples: samples,
        });
        const ids: Record<string, Id> = {};
        for (const [name, kind, samples] of [
          ['one', 'budget', 1],
          ['two', 'budget', 2],
          ['three', 'budget', 3],
          ['plan', 'plan', null],
          ['unrecorded', 'budget', null],
        ] as const) {
          const owner = task();
          await store.tasks.insert(tx, owner);
          ids[name] = nextId();
          await store.approvals.insert(tx, {
            approval: approvalOf(ids[name] as Id, owner.task.id, kind),
            stage: 'refinement',
            attempt: 1,
            ...(kind === 'budget' && samples !== null ? { subjectDetail: detail(samples) } : {}),
          });
        }
        const mine = new Set(Object.values(ids));
        const found = (
          await store.approvals.pendingBudgetBelowSamples(tx, { belowSamples: 3, limit: 10_000 })
        ).filter((id) => mine.has(id));
        // Neither figure recorded (no subject, the task has no estimate): nothing says too few.
        expect(found.sort()).toEqual([ids.one, ids.two].sort());

        const one = await store.approvals.load(tx, ids.one as Id);
        if (one === null) throw new Error('the approval was not stored');
        await store.approvals.save(tx, {
          ...one,
          approval: {
            ...one.approval,
            status: 'approved',
            decidedAt: '2026-06-01T10:00:00.000Z' as IsoDateTime,
            reason: 'estimate_basis_too_thin: no longer required',
          },
          autoDecided: true,
        });
        const settled = await store.approvals.load(tx, ids.one as Id);
        expect(settled?.autoDecided).toBe(true);
        expect(settled?.approval.status).toBe('approved');
        expect(
          (
            await store.approvals.pendingBudgetBelowSamples(tx, { belowSamples: 3, limit: 10_000 })
          ).filter((id) => mine.has(id)),
        ).toEqual([ids.two]);
      });
    });

    /**
     * The epic-split queue (WP-40) — a port whose two writers race each other by design.
     *
     * The cases are the two places the adapter and the fake could differ and did: what `decide`
     * **answers** (the rows as they are *after* the decision, which a select beside a data-modifying
     * CTE cannot see), and what it refuses (a child somebody has already decided). `redactionCount`
     * rides along because it is summed by two writers — the queue's insert and the decision — and a
     * store that overwrote it instead of adding would hide the queue's own redactions.
     */
    describe('breakdown', () => {
      const seedQueue = async (): Promise<{
        readonly taskId: Id;
        readonly items: readonly StoredBreakdownItem[];
      }> => {
        const stored = task();
        await store.tasks.insert(tx, stored);
        const artifactId = nextId();
        await store.artifacts.insert(tx, {
          id: artifactId,
          taskId: stored.task.id,
          type: 'TicketBreakdown',
          version: 1,
          markdown: null,
          data: { children: [] },
          schemaVersion: '1',
          producedByRunId: null,
          redactionCount: 0,
          createdAt: '2026-06-01T09:00:00.000Z',
        });
        const child = (position: number): StoredBreakdownItem => ({
          id: nextId(),
          projectId,
          taskId: stored.task.id,
          runId: null,
          artifactId,
          position,
          title: `Child ${position + 1}`,
          description: 'What it covers.',
          acceptanceCriteria: [
            {
              id: `AC-${position}`,
              given: 'a queue',
              when: 'a human decides',
              // biome-ignore lint/suspicious/noThenProperty: the published acceptance-criterion field name
              then: 'the row moves',
              validation: { kind: 'test', value: 'breakdown.test.ts' },
            },
          ],
          size: 'S',
          rationale: 'It can be reverted on its own.',
          status: 'queued',
          decidedByUserId: null,
          decidedAt: null,
          reason: null,
          ticketKey: null,
          ticketUrl: null,
          redactionCount: 2,
          createdAt: '2026-06-01T09:00:00.000Z',
        });
        const items = [child(0), child(1)];
        await store.breakdown.insert(tx, items);
        return { taskId: stored.task.id, items };
      };

      it('answers the rows a decision moved, as they are after it', async () => {
        const queue = await seedQueue();
        const first = queue.items[0] as StoredBreakdownItem;

        const moved = await store.breakdown.decide(tx, {
          taskId: queue.taskId,
          itemIds: [first.id],
          status: 'accepted',
          decidedByUserId: userId,
          decidedAt: '2026-06-02T10:00:00.000Z' as IsoDateTime,
          reason: 'this one first',
          reasonRedactions: 1,
        });

        // The decision, not the state it found: a `select` beside the CTE would answer `queued`
        // here, with a null `decided_at` and the row's original count.
        expect(moved).toHaveLength(1);
        expect(moved[0]).toMatchObject({
          id: first.id,
          status: 'accepted',
          decidedByUserId: userId,
          decidedAt: '2026-06-02T10:00:00.000Z',
          reason: 'this one first',
          // Summed over both writers rather than overwritten (2 from the insert + 1 here).
          redactionCount: 3,
        });
        // …and what the store answers is what the store holds.
        const listed = await store.breakdown.listForTask(tx, queue.taskId);
        expect(listed.map((item) => [item.position, item.status])).toEqual([
          [0, 'accepted'],
          [1, 'queued'],
        ]);
        expect(listed[0]).toEqual(moved[0]);
        expect(listed[0]?.acceptanceCriteria[0]?.given).toBe('a queue');

        // The ticket is stamped on the accepted row by a third writer, and only there.
        await store.breakdown.recordTicket(tx, {
          itemId: first.id,
          ticketKey: 'ACME-1001',
          ticketUrl: 'https://tickets.example.test/browse/ACME-1001',
        });
        expect((await store.breakdown.listForTask(tx, queue.taskId))[0]).toMatchObject({
          ticketKey: 'ACME-1001',
          status: 'accepted',
        });
      });

      it('moves no child a decision has already been made about', async () => {
        const queue = await seedQueue();
        const first = queue.items[0] as StoredBreakdownItem;
        const decide = async (status: 'accepted' | 'rejected', at: string, reason: string) =>
          store.breakdown.decide(tx, {
            taskId: queue.taskId,
            itemIds: [first.id],
            status,
            decidedByUserId: userId,
            decidedAt: at as IsoDateTime,
            reason,
            reasonRedactions: 0,
          });

        expect(await decide('accepted', '2026-06-02T10:00:00.000Z', 'mine')).toHaveLength(1);
        // The second maintainer gets an empty list rather than the first one's decision undone:
        // the `queued` predicate is the store's, so two concurrent deciders cannot both win.
        expect(await decide('rejected', '2026-06-02T10:00:01.000Z', 'no, mine')).toEqual([]);
        expect((await store.breakdown.listForTask(tx, queue.taskId))[0]).toMatchObject({
          status: 'accepted',
          reason: 'mine',
        });

        // A task that owns none of the named rows moves none of them either.
        const other = task();
        await store.tasks.insert(tx, other);
        expect(
          await store.breakdown.decide(tx, {
            taskId: other.task.id,
            itemIds: [queue.items[1]?.id as Id],
            status: 'accepted',
            decidedByUserId: userId,
            decidedAt: '2026-06-02T10:00:02.000Z' as IsoDateTime,
            reason: null,
            reasonRedactions: 0,
          }),
        ).toEqual([]);
      });
    });

    /**
     * WP-90, PROGRESS backlog 192: the trace a `ticket.updated` asks about before re-tracing, by the
     * statistics read's ordering — a `linked` trace first, then the newest — off the project stream.
     */
    describe('bugTraces', () => {
      // Per case: PostgreSQL's stream guard wants `last + 1`, and each case's transaction rolls back.
      let seq = 0;
      beforeEach(() => {
        seq = 0;
      });
      const trace = async (key: string, outcome: string, occurredAt: string) => {
        seq += 1;
        await appendTaskEvent({
          id: nextId(),
          taskId: projectId,
          streamType: 'project',
          seq,
          type: 'ticket.bug.traced',
          occurredAt: occurredAt as IsoDateTime,
          payload: {
            project_id: projectId,
            ticket: TICKET(key),
            filed_at: '2026-06-01T09:00:00.000Z',
            outcome,
            found_by: outcome === 'linked' ? 'ticket_link' : null,
            mr: null,
            task_id: null,
          },
        });
      };
      const latest = (key: string) =>
        store.bugTraces.latest(tx, { projectId, provider: 'fake-jira', key });

      it('answers the newest trace, and null for a ticket never traced', async () => {
        await trace('BT-1', 'unreadable', '2026-06-01T09:01:00.000Z');
        await trace('BT-1', 'no_link', '2026-06-01T09:02:00.000Z');
        await trace('BT-2', 'no_link', '2026-06-01T09:03:00.000Z');
        expect(await latest('BT-1')).toEqual({
          outcome: 'no_link',
          filedAt: '2026-06-01T09:00:00.000Z',
        });
        expect(await latest('BT-3')).toBeNull();
      });

      it('keeps `linked` final: a later non-linked trace does not take the link back', async () => {
        await trace('BT-4', 'no_link', '2026-06-01T09:01:00.000Z');
        await trace('BT-4', 'linked', '2026-06-01T09:02:00.000Z');
        await trace('BT-4', 'no_link', '2026-06-01T09:03:00.000Z');
        expect((await latest('BT-4'))?.outcome).toBe('linked');
      });
    });
  });
};
