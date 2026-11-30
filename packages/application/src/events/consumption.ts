/**
 * Which catalogue events this build consumes — and the gate that stops a partial consumer sweeping
 * the outbox (TD-005's WP-15a amendment, technical/02 § "Event catalogue").
 *
 * ## The defect this closes, because the shape is not obvious
 *
 * `EventBus.dispatch` treats "no handler matched this type" as a **completed** dispatch: it calls
 * `dispatchQueue.complete(position)`, which deletes the row, and writes the `$dispatch` marker that
 * makes a later re-dispatch a deliberate no-op. That is the right behaviour at the dispatch site and
 * the amendment keeps it — leaving the event queued would make `hasEarlierPending` block every later
 * event of the same stream, so one never-handled type would permanently halt each aggregate that
 * emits it.
 *
 * What is wrong is a process **sweeping with a partial handler set**. `event_dispatch` holds one row
 * per event for the whole deployment, so completing a dispatch discharges *every* handler in it, and
 * only `ROLE=all|worker` sweep while other roles take their work through pg-boss. An empty
 * `handlersFor(type)` is therefore a statement about **this process**, never about the event: a
 * sweeper holding nine of ten handlers destroys the tenth's work item exactly as an empty one does.
 * Round 2 answered that per-type question with a whole-registry predicate (`registry.size === 0`),
 * which is standing rule 56 — ask what the false branch actually enumerates.
 *
 * So the arbiter is here, at **composition**: {@link sweepReadiness} refuses to let a process sweep
 * unless it can handle everything this build says is consumed, and it names what is missing.
 *
 * ## Why the values are what they are, and where they disagree with technical/02
 *
 * technical/02's "Core consumers" column is the normative source and the amendment makes it so, with
 * `—` meaning *declared unconsumed*. Read literally, that column marks **49 of 50** types consumed,
 * because it describes the consumers the finished product has — Slack notifications, the UI band, the
 * cost ledger, the audit projection. Measured, a composed `apps/server` registers handlers for
 * **41** of them when WP-60 last counted, the count of `handled` rows below. That figure is
 * deliberately not broken down
 * per work package any more: it was, and it went stale four work packages later while reading as a
 * measurement (standing rule 86). `consumption.test.ts` is the census — it composes the same
 * handlers `apps/server/src/pipeline.ts` does and asserts this table equals what they register, in
 * **both** directions — so the number is produced rather than quoted. A table transcribed from
 * technical/02's column would stop the outbox worker in every build that exists today, including
 * the one whose e2e walks a ticket to `task.completed`.
 *
 * The table below is therefore **what this build consumes**, and every `unconsumed` entry has an
 * address in {@link UNCONSUMED_OWNERS}: the work package that will flip it, or `null` when nothing
 * is scheduled to — with the reason beside the row. `mr.updated` was the second kind until
 * WP-60 found a question it *can* answer (the revision), and is `handled` since.
 *
 * The properties the amendment is protecting are unchanged: a sweeper
 * must be complete for everything declared consumed, removing a handler fails a named test, and a new
 * event type cannot be added without answering the question (the keys are held to
 * `DOMAIN_EVENT_TYPES`). What it does not do is pretend the product's future consumers exist.
 *
 * **`run.finished` / `run.failed` were the entry to look at first, and WP-19 closed them.** From
 * WP-15a until that work package they were declared `unconsumed` while technical/02 gave them a cost
 * ledger at priority 10, so every `run.finished` the sweep completed was a cost entry nobody would
 * ever write. The ledger now registers for both (`cost/ledger.ts`) and `artifact.created` joins them
 * for the task estimate. The events swept in between are recovered by `events/replay.ts`, which reads
 * a range of the append-only log into a newly registered handler — the backfill the backlog required
 * before this table could be flipped.
 */
import type { DomainEventType } from '@platform/contracts';
import type { HandlerRegistry } from './handler.js';

/**
 * `handled` — something in this build registers a handler, and a sweeper must have it.
 * `unconsumed` — nothing does, deliberately; a sweeper needs no handler for it.
 */
export type EventConsumption = 'handled' | 'unconsumed';

/**
 * The catalogue as code. Keys are held to `DOMAIN_EVENT_TYPES` by `consumption.test.ts`, so adding
 * an event type without deciding this is a build failure rather than a silent `undefined`.
 *
 * Each `unconsumed` entry has an owner in {@link UNCONSUMED_OWNERS} — the work package that will
 * flip it, or `null` — because "nothing handles this" and "nothing handles this *yet*" need
 * different answers when someone reads the row (rule 18's shape: the absent case must not be the
 * quiet one).
 */
export const EVENT_CONSUMPTION: Readonly<Record<DomainEventType, EventConsumption>> = {
  /**
   * ── The pipeline (WP-15), registered by `createPipelineRuntime` ──────────────
   *
   * **A `handled` entry is not a count.** Six of the types below gained a *second* consumer at
   * WP-32 — the notification band at TD-005 priority 210 (`notify/handlers.ts`): `task.created`,
   * `task.stage.returned`, `task.question.asked`, `task.escalated`, `task.completed` and
   * `task.cancelled`, which is exactly technical/02's Slack column. Four more gained one at WP-29 —
   * the human-time projector at priority 230 (`human-time/projector.ts`): `mr.review.comment`,
   * `mr.merged`, `task.question.answered` and `task.approval.decided`. The table answers "must a
   * sweeper be able to handle this type", so a second handler does not move an entry; the two
   * budget entries below **did** move, and so did `run.steered`, because they had none.
   *
   * **A fifth gained one at WP-41** — the statistics projector at priority 240
   * (`stats/projector.ts`), which reads `mr.merged` for the instant a delivery happened. Its own
   * four types are at the bottom of this table and they *did* move, because they had no consumer
   * at all.
   */
  'ticket.matched': 'handled',
  'task.created': 'handled',
  'task.queued': 'handled',
  'task.dequeued': 'unconsumed', // WP-15's scheduler emits it; nothing listens. WP-20 shipped without a projection of it; the statistics screen's queue-wait metric names it absent for that reason. No owner.
  'task.stage.entered': 'handled',
  'task.stage.completed': 'handled',
  'task.stage.returned': 'handled',
  'task.question.asked': 'handled',
  'task.question.answered': 'handled',
  // Handled by the saga's `pipeline.question` (the escalation) since WP-15, and **produced** only
  // since WP-56: the `deadline.sweep` job's `expireTaskQuestion` (`pipeline/deadlines.ts`), armed by
  // `pipeline.deadlines` on `task.question.asked`. For eight work packages this row was `handled`
  // with no producer — a table that asks who *reads* an event cannot see that (PROGRESS backlog 74).
  'task.question.expired': 'handled',
  'task.approval.requested': 'handled',
  // Its `decision: 'expired'` value had a producer from WP-56 to S-27.1 (`expireTaskApproval`); since
  // BD-006's 2026-11-07 amendment none, and `pipeline.approval`'s third branch serves an earlier
  // build's decision dispatched now (an upgrade with one queued, or a replay).
  'task.approval.decided': 'handled',
  'task.escalated': 'handled',
  'task.paused': 'handled',
  'task.resumed': 'handled',
  'task.completed': 'handled',
  'task.cancelled': 'handled',
  'ci.pipeline.finished': 'handled',
  // S-27.2 (TD-036 decision 6): the saga's `pipeline.ci` decides, the `ci_settle` duty re-reads.
  'ci.pipeline.held': 'handled',
  'default_branch.moved': 'handled',
  'mr.merged': 'handled',
  'mr.closed': 'handled',
  'mr.review.comment': 'handled',

  // ── Review-only mode (WP-24), registered by `reviewOnlyHandlers` ─────────────
  /**
   * A human merge request opens, and the platform decides whether the project asked for a review.
   *
   * This line used to read `'unconsumed', // The pipeline learns its MR from ImplementationNotes
   * (WP-15); stats is WP-41.` Both halves are still true of the *pipeline's own* merge requests —
   * `pipeline.review.only` skips any merge request a task already owns — and neither is a reason
   * for the event to have no consumer any more (standing rule 83).
   */
  'mr.opened': 'handled',

  // ── Take-over and hand-back (WP-27), read by the workpad and the status mapping ──
  /**
   * A human is holding this task, or has given it back.
   *
   * Consumed by the two **integrations**-band handlers rather than by the saga: neither event needs
   * the pipeline to decide anything (the commands that emit them have already moved the task), and
   * what they change is what a person reading the ticket sees — the workpad gains the branch and
   * the resume command, and the board moves with the task's state. `run.steered` is **handled since
   * WP-29** and used to be named here as the exception: the steer's effect is on the session, and
   * its *minutes* are the human-time projector's (standing rule 83 — the sentence nearest the
   * change is the one nobody re-reads).
   */
  'task.taken_over': 'handled',
  'task.handed_back': 'handled',

  // ── The ticket readiness linter (WP-25), registered by `ticketLintHandlers` ──
  /**
   * A ticket was created in a project the binding reads — the linter's door (product/18).
   *
   * `handled` from the day the event exists: it is added by the work package that consumes it, so
   * there is no window in which a sweeper completes a dispatch for a handler somebody is about to
   * write. The handler decides in two indexed reads and enqueues; a project without the feature
   * costs one `pipeline.outbound` job that settles with a reason.
   */
  'ticket.created': 'handled',

  // ── Provider signals written down (WP-60), registered by `providerSignalHandlers` ──
  /**
   * A ticket changed — Q61 (b)'s *"the task's last provider signal"* (PROGRESS backlog 59).
   *
   * `handled` from the day it exists, by the work package that emits it, for `ticket.created`'s
   * reason: `pipeline.ticket.signal` stamps the receipt time on every live task of the ticket, and
   * `ensureTicketSnapshot` re-reads a snapshot older than it at the next agent stage. It is the
   * **first** of the event's three promised consumers; the other two are named where they wait —
   * the linter's re-lint on a measurement of how often a real Jira sends updates (`docs/TODO.md`),
   * and product/18:60's *"edited within 48 h"* on a statistics fold (`stats-metrics.ts`'s absent
   * entry names its owner). Since S-26.1 `pipeline.owner.sync` (`owner-sync.ts`) also wakes the
   * `owner_sync` duty for the ticket's live task, which follows the ticket's assignee; since S-28.5
   * `pipeline.ticket.status.recheck` (`ticket-status-recheck.ts`) wakes the `ticket_status_recheck`
   * duty for an edit that may have moved the status.
   */
  'ticket.updated': 'handled',

  // ── The cost ledger (WP-19), registered by `costHandlers` ────────────────────
  'run.finished': 'handled',
  'run.failed': 'handled',
  /** The estimate at refinement reads the `RefinedSpec`'s size (product/09). */
  'artifact.created': 'handled',

  // ── Human time accounting (WP-29), registered by `humanTimeHandlers` at priority 230 ──
  /**
   * A human steered a run — product/19 §16's *"steer = 5 min flat per steer"*.
   *
   * The **only** type this work package moved. Its four siblings — `mr.review.comment`,
   * `mr.merged`, `task.question.answered` and `task.approval.decided` — were already `handled` by
   * the pipeline, and a second consumer does not move an entry that answers *"must a sweeper be
   * able to handle this type"*. This one had no consumer at all: WP-27 gave it a producer
   * (`steerRunCommand`) and technical/02:163 names only the runner, which reads a steer
   * **in-process** through `LiveRuns` rather than off the bus.
   */
  'run.steered': 'handled',

  // ── Ask-the-task (WP-31), registered by `askHandlers` in the core band at 60 ──
  /**
   * A human wrote in the ticket thread — the door every ticket-side conversation arrives through.
   *
   * This line read `'unconsumed', // WP-31 ask-the-task; feedback intake has no owner.` from WP-15c
   * until this work package, and **half of it is still true**: `classifyTicketComment` turns a
   * comment carrying `@agentic ask` into exactly one ask and everything else into a named refusal,
   * while *feedback* intake (`@agentic remember:`, product/07:42) still has no owner and is in the
   * ledger's discovered work rather than here (standing rule 83 — the sentence nearest the fix is
   * the one nobody re-reads, so it is corrected rather than deleted).
   *
   * On a build where `user_identities` holds no row, every one of these is refused
   * `unverified_identity` (BD-022, Q10) — which is why WP-31 also gave that table its first writer,
   * `POST /api/org/identities`.
   */
  'ticket.comment.added': 'handled',

  // ── The human-return window (WP-178), registered by `pipelineHandlers` at 10 ──
  /**
   * The ticket's status moved — the fourth signal of the human-return window (BD-031 ruling 4 (a),
   * TD-029 decision 7). `pipeline.review.comment` arms the window for a task at `qa` or
   * `ready_for_merge`, and the window decides between a return and a pass; at an agent stage the
   * event is logged and nothing else (the echo of the platform's own `in_progress`).
   *
   * This row read `'unconsumed'` from WP-15c until WP-178: first as *"Task sync, no owner"*, then —
   * since the M10-head amendment named the window its consumer — with WP-178 as its owner
   * (`UNCONSUMED_OWNERS`). Review-only mode never read it: it has no ticket at all (WP-24). Since
   * S-28.5 `pipeline.ticket.status.recheck` also re-reads the ticket of a live task and stops the
   * task when a person finished or took it (M28 ruling 4).
   */
  'ticket.status.changed': 'handled',

  // ── The ticket claim, the release, the intake skip and the human return (BD-031, TD-029) ──
  // technical/02's column is `—` for all five: each is a record of something the producer has
  // already done in the same transaction, so nothing is left for a consumer. The task DTO reads the
  // claim off `tasks.ticket_claim`; the escalation a refusal causes is its own `task.escalated`;
  // the return itself is `task.stage.returned`. Declared at WP-170, before any producer existed;
  // WP-177 appends the first four (`ticket-claim.ts`, `ticket-lifecycle.ts`, intake) and WP-178
  // `task.human_return`, so the sweep never meets a type this table cannot answer.
  'ticket.claimed': 'unconsumed',
  'ticket.claim.refused': 'unconsumed',
  'ticket.released': 'unconsumed',
  'ticket.intake.skipped': 'unconsumed',
  'task.human_return': 'unconsumed',

  // technical/02's UI band. These five named WP-20 as their owner until WP-73, and WP-20 was DONE
  // without them — the run screen reads rows, not these events — so they have no owner (backlog 1).
  'run.created': 'unconsumed',
  'run.started': 'unconsumed',
  // WP-274 (TD-031 decision 1): the offer and its claim are audit records of the run's stream. The
  // claimants learn of an open offer from the `run_offers` row (and, from WP-276, a `pg_notify`),
  // never from this event. `run.claimed` has one consumer since S-28.1 (M28 ruling 6): the merge
  // request goes back to draft once a stage's run is admitted at the claim (`mr_draft`).
  'run.offered': 'unconsumed',
  'run.claimed': 'handled',
  // WP-276: the withdrawal's audit record; the run's own `run.finished` (`cancelled`) is what the
  // ledger and the screens read.
  'run.offer.withdrawn': 'unconsumed',
  'run.offer.released': 'unconsumed',
  'workspace.provisioned': 'unconsumed',
  'workspace.destroyed': 'unconsumed',
  'workspace.exported': 'unconsumed',
  /**
   * **Consumed since WP-60 — for the revision it carries, not as activity** (PROGRESS backlog 182).
   *
   * This entry was `unconsumed` from WP-15a to WP-60, and the reasons it gave are still true of the
   * question they answered: the payload carries **no author**, and it fires for the platform's
   * **own** pushes, so a statistic of human activity folded from it would be a number about the
   * platform labelled as a number about people — which is why the human-time projector and the
   * statistics projector still do not read it (standing rule 83: the sentence nearest the change is
   * corrected, not deleted). What neither reason touches is the **head sha**: `pipeline.merge.request.head`
   * (`pipeline/provider-signals.ts`) moves `tasks.mr_ref.head_sha` when a push the platform did not
   * make arrives — a human's, the take-over's — so the conflict warning's key and the diff
   * coalescer's key follow the branch rather than the last pushing stage. The dependency record is
   * not rewritten by it: `tasks.dependencies.head_sha` names the revision the dependency gate
   * inspected, which only a Developer completion re-runs.
   */
  'mr.updated': 'handled',
  /**
   * A person approved a merge request (WP-60, PROGRESS backlog 90) — product/08's contract and
   * product/19 §16's *"approval"* anchor.
   *
   * `handled` by the human-time projector at 230 (`human-time/projector.ts`), which folds it into
   * the approver's review window as it folds a comment. Its only consumer, so the entry moved with
   * it: a sweeper without the projector would complete the dispatch and the approval's minutes
   * would be lost exactly as they were before the event existed.
   */
  'mr.approved': 'handled',
  // ── The notification band (WP-32), registered by `notifyHandlers` at TD-005 priority 210 ──
  /**
   * A budget window crossed a threshold, or is spent — product/18:33's *"budget 100 %"*.
   *
   * These two lines used to read `'unconsumed', // Slack (210), WP-10` and WP-10 was **DONE**: a
   * finished work package cannot own unbuilt work, and the ledger's entry is the shape that error
   * takes in a table (standing rule 18 — the absent case must not be the quiet one). WP-32 built the
   * band, so they are `handled`, and by the **same** handler as the six task events below it.
   *
   * What stops a new run is still a **read** of `budget_windows` at stage admission
   * (`cost/guard.ts` says why) and not this handler: telling somebody is not the same as stopping
   * something, and a notification that failed must never be what lets a run start.
   *
   * The **organisation**-scoped budget has no project and therefore no binding; since WP-65 it is
   * delivered to the organisation's own chat account's channel through the `notify_organisation`
   * duty (PROGRESS backlog 80, answer (c)), and it was `null` — no notification at all — before.
   */
  'budget.threshold.reached': 'handled',
  'budget.exhausted': 'handled',
  // Still unconsumed, and deliberately outside the notify band: a window rolling over is not news
  // (product/18:33's classes are the ones a human acts on), and nothing emits it in this build
  // either (`cost/window.ts`). The UI band has no owner.
  'budget.reset': 'unconsumed',
  /**
   * `handled` since M32 S-32.2 (TD-041 item 2) by the feedback projector at TD-005 priority 250
   * (`feedback/projector.ts`), registered by `feedbackHandlers`: it copies each record into
   * `feedback`, which the maintainers' list in the Inbox reads. A person was its first reader, not
   * the Feedback-intake run product/07 describes — that run is still unbuilt (BACKLOG 1696), and
   * when it lands it is a second consumer, which moves no entry.
   */
  'feedback.received': 'handled',
  // Emitted since WP-18b, and unconsumed **by decision** rather than by omission. technical/02's
  // column names "Index rebuild (40), UI" for all three; the index rebuild is the one that has to be
  // argued. It does not belong on `applied`: the platform commits a knowledge page to an
  // `agentic/knowledge/*` branch with a merge request and never to the default branch (Q66), and the
  // indexer reads the **default branch** (BD-025) — so rebuilding on `applied` would re-read a tree
  // that has not changed. The rebuild happens when a human merges that MR, on `mr.merged`, which is
  // consumed. The UI half is a read model nothing builds yet.
  'knowledge.proposal.created': 'unconsumed', // Emitted by the Librarian since WP-18b.
  'knowledge.proposal.applied': 'unconsumed', // Since WP-18b; see above — `mr.merged` triggers the index.
  'knowledge.proposal.rejected': 'unconsumed', // Since WP-18b.
  'knowledge.index.rebuilt': 'unconsumed', // `—` in technical/02: unconsumed by design, not by omission.
  // Named WP-21 as its owner until WP-73, and WP-21 was DONE without consuming it: readiness is
  // re-read from `readiness_evaluations`. Policy suggestions have no work package (backlog 1).
  'readiness.evaluated': 'unconsumed',
  // Handled since S-25.21 (BACKLOG 1369) by the saga's `pipeline.scheduler`: the configuration and
  // organisation-policy writes append it for a raised WIP limit (`pipeline/wip-raised.ts`), so a
  // queued task starts in the place the raise opened. The effective configuration is still read at
  // each stage rather than rebuilt on it; the audit projection has no work package.
  'config.changed': 'handled',
  // technical/03 attributes an audit and a health projection to "WP-19", and WP-19's plan row does
  // not carry them: it is the cost ledger, the rollups, the budgets, the price job, the estimates
  // and the backfill. They have no work package, which is why no number is named here.
  'integration.action.performed': 'unconsumed', // Audit and health projections; unowned.
  'integration.action.failed': 'unconsumed', // As above.
  // ── The statistics projection (WP-41), registered by `statsHandlers` at TD-005 priority 240 ──
  /**
   * The four types this work package moved, and the one thing they have in common: **their only
   * record was the event**.
   *
   * `task.review.observed` is product/18:59's *"findings accepted vs dismissed"*, `task.lint.posted`
   * product/18:60's baseline, `task.rebase.checked` product/16's *"conflicts auto-resolved vs
   * escalated"* and `task.conflict.warned` its *"concurrent-task overlaps"*. Each carries the
   * numbers a consumer needs without a second provider read, and each wrote no row anywhere — so
   * until this work package they accrued history whose meaning nobody could re-derive.
   *
   * They are folded into `stats_event_daily` by one projector (`stats/projector.ts`), which also
   * writes the delivery row from `mr.merged`. **A second consumer does not move an entry** —
   * `mr.merged` was already `handled` by the pipeline and stays where it was, and the same is true
   * of the human-time projector's four (see the note at the top of this table).
   *
   * **The other half of product/18:60** — *"tickets improved after lint (edited within 48 h)"* —
   * needed a *this ticket changed* signal no normaliser produced (PROGRESS backlog **59**). WP-60
   * built the signal (`ticket.updated`) and WP-61 the fold, which is a **read** rather than a
   * counter: it compares two events for one ticket, and a counter folded from one event at a time
   * cannot (`apps/server/src/queries/stats-queries.ts`). So no entry moved for it. The same read
   * answers `task.conflict.warned` as distinct pairs (PROGRESS backlog 180) — the counter it feeds
   * here is still written and no longer published.
   */
  'task.review.observed': 'handled',
  'task.lint.posted': 'handled',
  'task.rebase.checked': 'handled',
  'task.conflict.warned': 'handled',
  // WP-61, PROGRESS backlog 179: product/16's lines changed per merged merge request. **Read, not
  // handled** — the statistics query takes the first measurement per cause event (`mr.merged`), so
  // a job redelivered after its append committed cannot count one merge twice, which an additive
  // counter folded one event at a time could not guarantee.
  'task.mr.measured': 'unconsumed',
  // S-28.15 (TD-038 decision 6): the platform's merge attempt, announced once by the notify band
  // (210: `task_completed` for a merge, `escalation` for a refusal or a failure). It moves nothing: the task leaves Ready only through `mr.merged`.
  'task.merge.attempted': 'handled',
  // WP-145, PROGRESS backlog 437: the record that the task followed its ticket's move to a new key.
  // **An audit entry, not a step** — the key was rewritten in the same transaction by the handler
  // that appended it, so nothing is left for a consumer to do.
  'task.ticket.rekeyed': 'unconsumed',
  // S-26.1 (TD-031's 2026-11-06 amendment item 1): an owner change, recorded in the transaction
  // that wrote `tasks.owner_user_id`. S-26.3's `pipeline.ticket.owner_assign` consumes it: a change
  // the platform made enqueues the write-back duty (`ticket_owner_assign`) on a binding that opts in.
  'task.owner.changed': 'handled',
  // WP-61, PROGRESS backlog 114, Q87: the defect-escape trace. **Read, not handled** — the
  // statistics query joins it to `stats_task_delivery` at request time, because "within thirty days
  // of the merge" is a comparison between this event and a delivery that a fold of one event at a
  // time cannot make. No handler reacts to it, so a sweeper needs none.
  'ticket.bug.traced': 'unconsumed',
  // WP-40: the **spike's human stage subscribes to it**. `EPIC_SPLIT_TEMPLATE`'s `human_review`
  // names it in its `on` list, so `pipeline.epic.split.decided` steps the task out of the wait and
  // the interpreter decides where it goes — which is the same shape `default_branch.moved` has for
  // `ready_for_merge`, and the reason this one is `handled` rather than a statistics baseline.
  'task.breakdown.decided': 'handled',
  // WP-34's first consumer: `shadow.batch.completion` (`shadow/report.ts`) marks a batch finished
  // once every task of it has a report. Small on purpose — product/19 §13's aggregate is a
  // projection over the batch's rows, not a number a handler accumulates.
  'shadow.report.created': 'handled',
};

/**
 * Why each `unconsumed` row is unconsumed — a work package that will consume it, or `null` when
 * nothing will (PROGRESS backlog 1's remainder, closed at WP-73).
 *
 * The table above is *derived from* the implementation, so a row left `unconsumed` after the work
 * package it names has landed re-opens the hole silently — which is what five rows did: they named
 * WP-20 and WP-21 for sessions after both were DONE. So the owner is **data**, not a comment, and
 * two things read it. `consumption.test.ts` refuses an owner the ledger records as DONE (the
 * orchestrator's status column, `docs/technical/PROGRESS.md`), and the work package that flips a row
 * to `handled` asserts {@link unconsumedRowsOwnedBy} is empty for itself — the check is held by the
 * work package that owns the row rather than by a list somebody maintains beside it.
 *
 * `null` for every row today. `ticket.status.changed` named WP-178, the human-return window
 * (BD-031), from WP-170 until WP-178 flipped it to `handled`. A row whose consumer gets a plan row
 * names it here, and that row's own DONE is then what fails the test until it flips.
 */
export const UNCONSUMED_OWNERS: Readonly<Partial<Record<DomainEventType, `WP-${string}` | null>>> =
  {
    'task.dequeued': null,
    // `—` in technical/02 for all five, by design rather than by omission: audit records.
    'ticket.claimed': null,
    'ticket.claim.refused': null,
    'ticket.released': null,
    'ticket.intake.skipped': null,
    'task.human_return': null,
    'run.created': null,
    'run.started': null,
    'run.offered': null,
    'run.offer.withdrawn': null,
    'run.offer.released': null,
    'workspace.provisioned': null,
    'workspace.destroyed': null,
    'workspace.exported': null,
    'budget.reset': null,
    'knowledge.proposal.created': null,
    'knowledge.proposal.applied': null,
    'knowledge.proposal.rejected': null,
    'knowledge.index.rebuilt': null,
    'readiness.evaluated': null,
    'integration.action.performed': null,
    'integration.action.failed': null,
    'task.mr.measured': null,
    'task.ticket.rekeyed': null,
    'ticket.bug.traced': null,
  };

/** The rows still `unconsumed` that name `workPackage` as the one that will consume them. */
export const unconsumedRowsOwnedBy = (workPackage: string): DomainEventType[] =>
  (Object.entries(UNCONSUMED_OWNERS) as [DomainEventType, string | null][])
    .filter(([type, owner]) => owner === workPackage && EVENT_CONSUMPTION[type] === 'unconsumed')
    .map(([type]) => type);

/** Every type this build says something must handle, in this table's declaration order. */
export const HANDLED_EVENT_TYPES: readonly DomainEventType[] = Object.entries(EVENT_CONSUMPTION)
  .filter(([, consumption]) => consumption === 'handled')
  .map(([type]) => type as DomainEventType);

export interface SweepReadiness {
  /** True when this registry can handle everything the build declares consumed. */
  readonly ready: boolean;
  /** The declared-consumed types with no handler registered *for that type*. */
  readonly missing: readonly DomainEventType[];
}

/**
 * May this process sweep the outbox?
 *
 * **One predicate, two gates** (standing rule 41): the composition root uses it to decide whether to
 * start the outbox worker *and* as `/readyz`'s `dispatch` check. Two readings of one condition drift
 * apart, and the pair has to agree or an operator is told a process is ready to do work it has
 * refused to start.
 *
 * **A catch-all handler does not count, and that is round 2's defect one level up.** `handler.ts`
 * blesses `eventTypes: 'all'` for audit and projections, and `handlersFor(type)` merges those into
 * every type's list — so one such handler answered "ready" for all 21 declared types, with no
 * pipeline behind it. WP-19's audit projection is the trigger: it would have turned the gate green
 * the day it registered. A per-type question has to be answered per type (standing rule 56), so a
 * type counts only when something registered **for that type by name**. The cost is stated: a future
 * consumer that genuinely handles a type only through a catch-all has to name it instead, which is
 * the direction that fails loudly rather than quietly.
 */
export const sweepReadiness = (registry: HandlerRegistry): SweepReadiness => {
  const missing = HANDLED_EVENT_TYPES.filter((type) =>
    registry.handlersFor(type).every((handler) => handler.eventTypes === 'all'),
  );
  return { ready: missing.length === 0, missing };
};
