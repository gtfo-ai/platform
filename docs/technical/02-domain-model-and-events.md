# 02 — Domain model and events

> Round 2 design. Derived from product/04, /05, /07, /09, /18 and BD-003, BD-005–008, BD-010, BD-017, BD-018, BD-023–030. Technology-neutral; storage in 03, runtime in 04.

## Architectural style

- **Clean architecture** with four rings: `domain` (aggregates, value objects, domain events, state machines — no I/O), `application` (use cases, event handlers, policies, sagas — depends on domain and on ports), `infrastructure` (adapters: Postgres, workflow engine, SDK runner, integration providers, search), `interfaces` (HTTP API, SSE/WebSocket, webhooks, CLI).
- **Everything is an event.** Every state change is recorded as an immutable domain event in an append-only log (BD-003) and dispatched to handlers. Handlers are registered with a **priority** (lower runs first) and are **idempotent** (keyed by the event's `position`, its physical order in the log — see `handler_executions` in technical/03; `events.id` is the stable public identity used in APIs and `cause_event_id`, not the dispatch key). A handler may emit further events (chaining) and may *not* mutate state outside its own aggregate except through commands.
- **Commands vs events.** Interfaces and handlers issue commands (`StartRun`, `AnswerQuestion`); aggregates validate and emit events (`run.started`, `question.answered`). Events are past tense, commands imperative.
- **Transactional outbox.** Aggregate state and its events are written in one transaction; a dispatcher publishes from the outbox (at-least-once), so consumers must be idempotent (TD in 03/04). The queue holds **one row per event for the whole deployment**, so completing a dispatch discharges every handler in it: a process may only sweep if it registers a handler for every type the catalogue below marks as consumed (TD-005's WP-15a amendment).
- **A dispatch is bounded** (added at WP-49; this document previously described a retry with no end). A handler that fails leaves its event queued with a doubling backoff, and the events behind it in its stream wait — which is the intended trade only while the failure is transient. After `APP_DISPATCH_MAX_ATTEMPTS` attempts (**10**, about twenty minutes at the shipped backoff) the event is **dead-lettered**: `event_dispatch.dead_lettered_at` is set in the same transaction that recorded the last failure, the sweep and the ordering guard both skip the row from then on, and the stream moves on. Two things follow from `events` being append-only: nothing is lost — the event is still in the log and still replayable by `events/replay.ts` — and the dead letter is a decision about the *work item*, exactly as completing one is (rule 73's argument). What a human sees is Q59's answer reused: the task the event belongs to (its stream, or its `correlation_id`) is parked in `needs_human` with a brief naming the event position and the handler, **in the same transaction**, so there is no second escalation to deduplicate and no window in which the event is dead and nobody has been told. An event that names no task escalates nothing and is an operator's to read: `event_dispatch_dead_lettered` is the metric, beside `event_dispatch_pending`. **Since WP-95** an administrator reads the rows themselves (`GET /api/org/dead-letters`, Settings → Dead letters) and re-queues one (`POST /api/org/dead-letters/:position/requeue`): the queue row goes back to `pending` under its own row lock (a locking read decides which of two concurrent re-queues proceeds), nothing is appended, and the handlers that already succeeded for the event are skipped by `handler_executions`, so a re-dispatch runs the failed handler and those after it once each. It is a command on the queue row, not a replay — `events/replay.ts` serves a range of the log to a handler set and never touches `event_dispatch`.
- **A handler's transaction holds database work and nothing else** (added at WP-15d, and this document was silent about it before). A handler runs inside two transactions — the dispatcher's, which owns the event's queue row for the whole dispatch, and its own — so anything it does is done holding two pooled connections and one of the deployment's `APP_DISPATCH_MAX_CONCURRENCY` dispatch slots, which ships as **1**. A call to another system therefore does not belong there, whichever priority band the handler is in: it holds both connections for the length of somebody else's round trip, and it makes the audit write that records it nest inside the caller's transaction rather than follow it. Measured at the shipped defaults with one provider read held open: an event with nothing to do with that provider **was not dispatched at all** until the call returned. The handler *decides*; a job enqueued from `HandlerContext.afterCommit` *calls* (TD-004, TD-005) — see technical/06 § "Outbound: actions" for the outbound half and the rules the job is then held to.

## Aggregates and entities

| Aggregate | Key entities / value objects | Notes |
|---|---|---|
| **Organisation** | settings (timezone, provider mode, default models, retention), budgets | Exactly one per instance (BD-009). |
| **User** | email, role (admin/maintainer/member/viewer), external identities (jira account id, gitlab user id, slack user id) | An external identity is mapped in `user_identities` by an admin (WP-31) or, since S-26.6, by the person: a one-time link code written as a comment from their own account records a **match** with the provider-authenticated author, and only the person's confirmation links it (TD-031's 2026-11-06 amendment item 9). Never by email (BD-006, Q10). A link appends no domain event; its record is the `human_actions` row `identity.link`. |
| **Project** | repository ref, `agentic_dir`, `knowledge_dir`, bindings (per integration type), pipeline config (effective), autonomy level + overrides, readiness level + criteria, WIP limits, budgets, feature flags (product/18), status mapping | Effective config is materialised with source per key (defaults < org < project < repo). |
| **Integration** | type, provider, config (non-secret), secret refs, health, webhook secret ref | Org-level; project **Binding** holds project-specific config. |
| **Task** | ticket ref (provider, key, url), template (+ the dial's pipeline policies frozen at start, WP-62), mode (`normal | shadow`), state, current stage, stage history, iteration counters (per loop), cost totals, estimate, workpad ref, MR ref, branch, requested_by, risk classes, dependencies | 1:1 with a ticket for `normal` — the ticket being its provider's **stable id** where the provider sends one (Jira's issue id, which survives a move to another project; WP-134) and its key otherwise; shadow tasks reference the ticket but never act outward. |
| **Run** | task, stage, role, attempt, model, effort, permission policy, tools/MCP/skills loaded, prompt version, settings snapshot hash + copy (written at run creation since WP-91 — the effective configuration the run was planned with, redacted, `sha256` over its canonical JSON; technical/12 § Effective configuration), context pack (list of KB docs with reason and tokens), session id, status, exit reason, usage (input/output/cache write/cache read, per model), cost (actual or estimated + flag), turns, timings, transcript ref | The audit unit (BD-003). |
| **Artifact** | task, type, version, markdown, structured JSON (validated against the artifact schema), produced_by run | Types: RefinedSpec, RootCauseAnalysis, ImplementationPlan, ImplementationNotes, ReviewVerdict, AcceptanceVerdict, RetroReport, ShadowReport, ReadinessReport, DiscoveryDraft. |
| **Question** | task, stage, run, text, options, blocking flag, status, answer, answered_by, channel, deadline, reminders sent | Posted to ticket/Slack/UI; first answer wins. |
| **Approval** | task, kind (`plan | budget | knowledge | rework`), status, decided_by, reason, reminders sent; **subject** and **reasons** (TD-035) | Only mapped maintainers decide. A plan is approved only as the plan it was asked about. It never expires (BD-006's 2026-11-07 amendment); a human command never moves its task past it. |
| **Workspace** | task, runner, path, status (`provisioning | ready | in_use | paused | exported | destroyed`), base commit, retention deadline | One per task; export for take-over. |
| **Budget** | scope (org/project/task/run), window, amount, spent, thresholds notified | Spent is a projection over the cost ledger. |
| **CostEntry** (ledger) | run, model, tokens by kind, cost, is_estimate, price table version, attribution (project/epic/task/stage) | Append-only. |
| **KnowledgeProposal** | project, source (task/run/feedback/bootstrap/human), significance score, diff (paths + patch), provenance, status (`queued | applied | rejected | discarded`), decided_by | BD-018 thresholds. |
| **Feedback** | author (mapped user), scope, text, rating, source channel, linked proposal | BD-022: unverified authors are recorded, never acted on. |
| **Event** | id (time-ordered), aggregate type/id, sequence within aggregate, type, payload, actor (system/user/integration), cause (event id), correlation (task id), created_at | The log. |
| **ScheduledJob** (maintenance) | project, schedule, chore type, budget, last run | product/18. **Amended at WP-36: not an aggregate and not a table.** Four of the five fields are already stored in the project's own configuration document (`features.maintenance.{schedule, chores, budget_usd}`, which is where product/18's wizard column puts them) and the fifth — *last run* — is derivable from a row the platform already writes: a scheduled chore's task carries the platform-issued key `chore!<type>-<period>` under `unique (project_id, ticket_key, mode)`, so *"has this period's chore been created?"* is a `tasks` lookup and a cron that fires twice creates one task. A `scheduled_jobs` table would be a second copy of a schedule a repository owns and could rewrite. The precedent is TD-004's own *"index rebuilds, maintenance schedules"* family: `registerPartitionMaintenance` and `registerPriceListMaintenance` both run on a cron with no state of their own. |

## State machines

### Task
```
queued ─► active(stage=…) ─► … ─► ready_for_merge ─► merged ─► retro ─► retro ─► done
   │           │  ▲                     │                                      ▲
   │           │  └───────────────────────── (a template with no merge) ───────┘
   │           │  ▲                     │
   │           │  └── returned(stage) ◄─┘ (human comments / rework)
   │           ├─► waiting_answers ─► active
   │           ├─► waiting_approval ─► active | needs_human
   │           ├─► paused(budget|manual|taken_over) ─► active | ready_for_merge | merged | waiting_approval
   │           ├─► merged (a person merged during the human `qa` stage, WP-178)
   │           └─► needs_human ─► active | cancelled | retro (a merged task, from a person's command) | waiting_approval
   └─► cancelled
```
Guards: WIP limits on `queued → active`; iteration limits on any `returned`; budget on every `active` entry; readiness/autonomy policies on approvals.

> **`active → merged` was added at WP-178** (the M10-head amendment below, TD-029 decision 9). The
> optional `qa` stage adds no state — a task there is `active` at the stage `qa` — and its
> `mr.merged` edge leads to `merged_gate`, which the aggregate enters with the state `merged`.
> Without the edge the first merge made during QA escalated the task with *"illegal transition
> active -> merged"* (measured while building WP-178). The table cannot say *"only from `qa`"*, so
> the **aggregate** does, as it does for a pause (`enterTerminalStage` in `task.ts`): an `active`
> task enters `merged` only from the stage `qa`; every other merge of an `active` task is still
> escalated by the merge handler (*"merged before the pipeline marked it ready"*, WP-73b).

> **A person may send an escalated task back** (amended 2026-10-06, PROGRESS backlog 483). The
> diagram's `needs_human ─► active | cancelled` let a person resume a parked task only *at the
> stage it stopped at*, so `return-to-stage` and `rework` answered `409 illegal_transition:
> needs_human -> returned` and the only way to an earlier stage was `resume` followed by a return
> raced against the stage re-escalating (AUT-6820, escalated at `ci_gate` with no merge request).
> The fix **adds no edge**: the Task aggregate's `returnEscalatedTask` takes the two edges the
> table already has — `needs_human → active` (emitting `task.resumed`, as every way out of a stop
> does) and `active → returned` (`task.stage.returned`) — in **one** decision, so nothing runs at
> the stopped stage in between, and the target is then entered as for any return. Keeping the
> table unchanged is the point: `needs_human → returned` as an edge would let any caller of
> `returnToStage` take it — a provider's review comment interpreted for an escalated task included
> — where `returnEscalatedTask` is called only from the two human commands. `task.resumed` is
> load-bearing as well: an ending the dependency gate deferred to the resume is performed on it,
> and a take-over ends on it. The aggregate refuses, rather than escalates: any state but
> `needs_human`; a spent loop (`needs_human → needs_human` is not an edge — the command refuses
> first with `iteration_limit_reached`); and a task that entered `merged_gate`, because a merged
> task never goes back to work. The command adds the rule both returns now share, from `active`
> too: the target is a stage the task's compiled template runs and has enabled
> (`stage_not_in_template`), that the task has entered, at or before the stage it is at
> (`stage_not_reached`) — before backlog 483 a return checked none of it and an unknown stage id
> left the task `active` at a stage nothing would run. The parked attempt's `task_stages` row is
> closed `returned` with outcome `escalated` (it ended in the escalation, not in a verdict), and
> the person's note is its `return_reason`, so the target stage is handed it. `retry-stage` and
> `resume` out of `needs_human` are unchanged: they re-enter the stopped stage and spend no round.
> **Since WP-152 (PROGRESS backlog 491) the note no longer erases what a gate recorded there.** When
> the task is parked at a **gate** whose attempt closed `returned` with a failure — a spent `ci_fix`
> loop, whose reason is the failing jobs' log excerpts — the command first moves that failure to
> the row's `attached_feedback` (migration 0086), in the same transaction, and the target stage is
> handed **both**: the person's note and the gate's failure, as two `return_feedback` data blocks
> with platform-written `source` attributes (`person`, `gate`; technical/04). Before it, the note
> was written over the same `(task, stage, attempt)` row and the Developer was given the person's
> words alone. The failure is kept whatever the person chooses; `attach_gate_feedback`
> (technical/08), ticked by default, decides only whether the run is handed it — unticked, the note
> goes alone; asked for where there is nothing to attach (no reason, or an empty one), it is refused
> `no_gate_feedback` and nothing is recorded.
>
> **A run speaks only for its own attempt** (amended 2026-10-06, PROGRESS backlog 494). Every way
> back into a stage is a new attempt, so a run started for an attempt the task has since left —
> a `retry-stage` pressed while it ran, a return, a hand-back — is recorded with its spend and
> **completes nothing**: the stage executor asks the task aggregate's `isCurrentStageAttempt(task,
> stage, attempt)` before it writes a verdict, and the lease sweep does not escalate a task that is
> on a newer attempt of the swept run's stage. `retry-stage` also stops the stage's live run itself
> (technical/08's amendment of the same date), so the new attempt is not queued behind a run whose
> result would otherwise have won.
>
> **A merged task escalated after its merge finishes; it never goes back to work** (amended
> 2026-10-06 by the M9 architect pass, PROGRESS backlog 497, built at WP-152). Before this, a task
> escalated in `merged` or `retro` could only be cancelled — `resume` and `retry-stage` at the
> retrospective answered 409 because `needs_human → retro` was not an edge — while `hand-back` to
> an agent stage took `needs_human → active` and put a merged task back to work. **One edge is
> added, `needs_human → retro`**, and the Task aggregate admits it only for a task that entered
> `merged_gate` (the same fact `returnEscalatedTask` refuses on), only into a post-merge stage of
> the compiled template (the retrospective, the librarian), and only from a human command
> (`resume`, `retry-stage`, `hand-back`); a provider signal never takes it. Every command that
> would enter a pre-merge stage of such a task is refused by name (`task_merged`), with no event
> appended — `hand-back` included, which closes the side door for the hand-back as 483 closed it
> for returns. `needs_human → done` is **not** added: `cancel` already ends such a task without
> its retrospective, and a `done` reached that way would be a task in `done` whose post-merge
> stages never ran. *As built* (WP-152): the edge is the Task aggregate's `enterTerminalStage` guard
> (a merged task, a `user` actor); `enterStage` refuses any merged task (`TaskMergedError`), so no
> command takes one to `active`; `handBackTask` and `returnEscalatedTask` refuse a pre-merge stage
> by the same name; and the commands check the target first, so the refusal names the stage the
> person chose. A merged task parked **at `merged_gate`** resumes into the first post-merge stage
> (the move the gate would have made, since re-entering it would record the merge again); a
> `retry-stage` of `merged_gate` stays refused. A merged task escalated and then **paused** or
> **taken over** would be at a pause, not in `needs_human`, and `paused → retro` is not an edge, so
> it could only be cancelled; the M10 amendment below closes the door into that pause.
>
> **M10 amendment (2026-10-08, architect, session 14; Q117 answered as its recommendation (a),
> PROGRESS backlog 508): the residual is closed by closing the door into it, not by adding an
> edge.** A merged task is **never paused and never taken over**. *Pause* and *Take over* refuse
> it with `task_merged` and record nothing, and a run cancel on such a task stops the run and
> leaves the task where it was. The take-over panel's hand-back picker offers no stage for a
> merged task. `paused → retro` is **not** added. A merged task's branch is already in the
> default branch, so there is nothing to take over, and a pause would stop a pipeline that
> `needs_human` has already stopped. A merged task that was paused before this change keeps
> *Cancel*, and none is known to exist. Built at WP-165.
> *As built* (WP-165): `pauseTask` and `takeOverTask` throw `TaskMergedError` for a task
> `isMergedTask` holds for, before any event, so both commands answer `409 task_merged` and the
> routes write no `human_actions` row. `pauseForCancel` skips the pause for a merged task; the run's
> `cancel` row (a live lease) or its in-place ending is still recorded. That third door is real:
> an **ask** is a leased run on any task, so a merged task parked in `needs_human` can carry a live
> one (measured at WP-165). The picker's list is the domain's `handBackStages`, the stages the
> hand-back command admits for this task, held to the command in both directions by a test — so it
> is `[]` for a merged task and, for any task, leaves out `merged_gate`, the two stages after it
> and `done` (none has an edge from a pause), and `ready_for_merge` unless the task was paused
> there. Before it the picker offered those to every task, and the route refused each.
>
> **M10 head amendment (2026-10-08, architect, session 15; BD-031 decided by the product owner,
> TD-029): an optional human `qa` stage, a claimed ticket, and one human return over four signals.**
>
> **No new task state.** The `qa` stage is a `kind: 'human'` stage in the shared merge tail, between
> `rebase_gate` and `ready_for_merge`, declared `enabled: false`. It is enabled for a task whose
> `tasks.qa_stage` was set at creation, which happens when the binding maps a `qa` status (migration 0088).
> A task at `qa` is `active` with current stage `qa`, as a spike task at `human_review` is. Its edges
> are:
>
> | Event | Goes to | Meaning |
> |---|---|---|
> | `mr.review.comment` | `implementation` | every return form, `human_rounds` |
> | `ticket.status.changed` | `ready_for_merge` | QA passed |
> | `default_branch.moved` | `rebase_gate` | the default branch moved |
> | `mr.merged` | `merged_gate` | a person merged during QA |
>
> `RETURN_LOOPS` gains `qa → human_rounds`, and `RETURN_LOOPS_BY_EDGE` gains `qa → rebase_gate:
> rebase_rechecks` (WP-174), so a default-branch move during QA spends the re-check, not a human
> round, exactly as it does from `ready_for_merge` (WP-26). A reader that asks *"is this task waiting at a human stage
> where a person's word returns it"* asks for the current stage `qa` or `ready_for_merge`. It never asks
> only for `state === 'ready_for_merge'`. Today that check is in several places, and each is widened
> to `qa`:
> - the review window (`packages/application/src/pipeline/jobs.ts:1518`, `:1591`);
> - the comment handler (`saga.ts:1673`);
> - the merge handler (`saga.ts:1630`);
> - the default-branch handler (`saga.ts:1725`);
> - the merge-request poll's waiting set (`mr-poll.ts:623`).
>
> *As built at WP-178:* each of them asks `humanReturnStageOf`
> (`packages/application/src/pipeline/human-stage.ts`) — `ready_for_merge`, or `active` at the stage
> `qa` — and the poll's waiting set is the store's `readyMergeRequests` query
> (`postgres-ticket-poll.ts`). A merge during QA needed one state-machine edge, `active → merged`,
> which the aggregate allows from the stage `qa` only (the amendment under the diagram above). The
> dependency gate's Q91 set (`PAST_REVIEW_STAGES`) names `qa` too (WP-178 criterion (16)).
>
> **Return signal.** One window, the `mr.comment.debounce` queue (BD-007's batching), now covers both
> human stages. It is armed by five events: `mr.review.comment`, `ticket.comment.added`,
> `ticket.status.changed`, `ticket.updated` whose changed fields name the status, and — since WP-179
> (TD-029 decision 7 amendment (g)) — `task.stage.entered` for `qa` or `ready_for_merge`, so a word
> written while the review stages or the gates ran is decided on entry (WP-178 had the first four). When it fires it
> re-reads the ticket's status, the merge request's discussions and the ticket's comments, using TD-029's
> rules:
> - whose note it is: decision 6;
> - the horizon (the start of the latest implementation run): decision 7;
> - the acknowledgement rule: decision 8 — **replaced by M28 ruling R1 (S-28.2)**, below.
>
> *Amended at S-28.2 (M28 rulings R1 and R2, migration 0111):* **a return needs an explicit signal,
> language-independent.** At `qa` and `ready_for_merge` only a person's note in an **unresolved,
> resolvable** merge-request discussion, or the status form, returns the task (`humanReturnDecision`,
> `packages/domain/src/lifecycle/human-return.ts`); a ticket comment or a merge-request note that
> cannot be resolved never does, and the acknowledgement word list is deleted (`human_returns.
> acknowledgements` still parses and is read by nothing). **Forward wins over return:** when the
> ticket's status moved forward since the stage was entered (it differs from the entry status and is
> not a return status), no word written no later than the instant the window first saw that move
> (`task_stages.ticket_forward_seen_at`, written once by `observeTicketForward`) returns the task.
> Every person's word a firing read that did not return the task, and is not handled yet, is written
> to the **handled ledger** `task_conversation_handled` as `seen` — one row per thread or comment at
> its newest note — which the task read publishes as `conversation_seen` (the task page's
> *"commented — not treated as a change request"*). The `conversation_replies` duty writes `answered`
> rows and `review_threads_resolve` `resolved` rows (not in shadow mode). The decision ignores a
> handled thread unless a person wrote a newer note in it, and the conversation block marks a handled
> note `answered="true"` and a resolved thread `resolved="true"` (platform text on the marker).
> *Amended at S-28.3 (M28 ruling R3, reversing TD-029 decision 10's "a person's thread is never
> resolved"):* after `conversation_replies` posts the Developer's replies, a person's unresolved
> resolvable thread whose every entry is `fixed` or `documented` is **resolved** through the executor
> (`conversation_resolve:<task>:<run>:<n>`; shadow mode records `would_have`; a provider that cannot
> resolve it is logged and skipped) and recorded `resolved` in the ledger — **only when the run
> pushed** (the merge request's head, read live in the duty, moved past `tasks.mr_ref.head_sha`) and
> no person wrote in the thread after the run was created (re-read right before the resolve); such
> a reply ends with *Addressed in `<short sha>`* (the live head), and one after a run that pushed
> nothing says *Not pushed yet — still open* and resolves nothing. `not_changed` and `needs_person`
> reply and leave it open. The duty is owed after **every** Developer run, replies or none: a
> person's open thread the run did not answer, and the ledger does not cover, gets *"Not addressed
> in this run — still open."* (`conversation_open:<task>:<run>:<thread>`), left unresolved — once per
> thread until a person writes again. A Jira comment keeps its reply comment and its `answered` row (Jira has no
> resolve).
>
> Every form is passed to the interpreter as `mr.review.comment`, because per-task template snapshots
> already carry that edge (TD-003). The forms themselves are recorded in `task.human_return`. A return
> marks the ticket claim stale in its own transaction.
>
> *As built at WP-178:* the window is `reviewWindowHandler` (`jobs.ts`); the words are read by
> `mergeRequestWords` and `ticketCommentWords` and quoted by `humanReturnFeedback`
> (`review-threads.ts`). Two readings the paragraph above leaves open are decided there: a discussion
> the provider reports **resolved** gives no word (BD-007's *"a human resolved the threads inside the
> window"*, kept because the batching window is unchanged), and the horizon is the latest
> `implementation` run's `started_at` (`created_at` for a run that never started). The claim is marked
> stale with `stale_cause: human_return`, the one cause whose next claim takes the ticket back.
>
> *Amended at WP-178's review (TD-029 decision 7's amendment (a)–(d), migration 0089):* **the status
> form is a change, never a state.** The window records the ticket's status at the human stage's
> entry on the stage attempt's row (`task_stages.entry_ticket_status`, amendments (e) and (f): the `to`
> of the latest change recorded since the entry into any slot the platform writes — `in_review`,
> `approved`, `qa`, the platform's own moves echoed by a webhook — else the `from` of the earliest
> change recorded since the entry, else the first status it reads there; a second visit to the stage
> is a new row and records afresh) and returns the task by its
> status only when the current status is a return status **and differs from that entry status** — so
> a partially mapped project whose ticket reaches the stage at its `in_progress` or pick-up status is
> not returned by every acknowledgement. **The pass reads the same record:** at `qa`, a ticket whose
> entry status was the `qa` slot, or that was seen there since (`ticket_seen_at_qa`), and whose
> current status is neither `qa` nor a return status passes — beside a recorded change out of `qa`
> (`leftQa`). A person moving the ticket out of `qa` back to the `in_progress` status therefore
> returns the task on a webhook binding exactly as on a poll-only one, and a binding that only polls
> passes QA by status too. Two residuals: a move a person makes before the window first reads the
> ticket, with no change recorded, becomes the entry, and only a later move is a change (e); and a
> window that first fires before the platform's own move lands freezes the entry at the status it
> read — a gap of one provider round trip (f). **An `@agentic ask` ticket comment is not a return word** (Q119):
> ask-the-task answers it. **A discussion the provider reports resolved gives no word**, so a GitLab
> *comment and resolve* is not a return — stated, not closed.
>
> **Claim.** The claim is not an aggregate transition. It is a precondition of an agent run's admission,
> decided between the `stage.execute` job's transactions. A refusal is an ordinary escalation with the
> reason `ticket_assigned_elsewhere` or `ticket_claim_failed`. *As built at WP-177, with TD-029's
> review amendment:* the claim first asks the executor's re-validation questions (runnable state, the
> job's stage and attempt, an open stage row), so a task that has already stopped makes no tracker
> call. It asks again where it records the claim: a task that stopped **between** the two, after a real
> assign, records the claim stale and enqueues the release (cause `stopped`), which unassigns only while
> the ticket is still the binding's own. A **first** claim — none recorded, or one the platform
> released — reads the assignee before it assigns and refuses, without the assign, a ticket somebody
> else holds (unless `take_assigned_tickets`); only a stale claim (a human return) takes the ticket back. Release follows `task.cancelled` and the
> *Rework* command; escalation and take-over keep the claim. Built across WP-170…WP-183.
> *As built at WP-178 (PROGRESS backlogs 541 and 543):* a *Rework*'s release runs in the reworked
> task's next agent admission, **before** its claim, so a re-claim can no longer be undone by a
> release on another queue; and the stored claim records **why** it is stale (`stale_cause`:
> `stopped`, `rework`, `human_return`), so a claim stale because its task stopped between the assign
> and the record is a first claim whether or not its release ran.
> *As built at S-26.2 (BD-031's 2026-11-06 amendment 2, TD-031's 2026-11-06 amendment item 5):*
> **every** claim — first, re-claim after a human return, shadow, and one on a binding with
> `take_assigned_tickets` — reads the assignee before it writes and syncs the task's owner from that
> read. An assignee who maps to a **linked member** (`member` or above) of the project keeps the
> ticket: no assign, no re-read, the ticket still moves to `in_progress`, and the claim records
> `held_by: 'member'` (on `tasks.ticket_claim` and `ticket.claimed`); the release then never
> unassigns it. Intake takes such a ticket whatever `take_assigned_tickets` says. Everybody else (an
> unlinked account, a person below `member`, a machine) keeps the rules above; `take_assigned_tickets`
> now re-assigns only those. A claim that does assign writes the binding's account into
> `tasks.ticket_assignee` in its record transaction, and a release that unassigns writes `null`
> there, so the next owner sync reads no change (`claimPreReadDecision`, `recordPlatformAssign`,
> `recordPlatformUnassign` in the domain).
> *As built for a take (TD-031's amendment item 5 as amended for a take, backlog 1360's PR,
> 2026-11-07):* a task with a **platform-sourced owner** who may own in the project (`owner_source:
> platform` — the owner command's *Take it* or *Assign…*, or a pick — and `member` or above, not
> disabled, read live in the claim's sync transaction after the read is applied) **keeps** a ticket
> somebody else holds — anybody but nobody and the binding's own account — on every claim: no assign, no
> re-read, no `ticket_assigned_elsewhere`, the ticket still moves to `in_progress`, and the claim records
> `held_by: 'platform_owner'`, whose release unassigns nothing. So a maintainer's take of a task an
> unlinked tracker assignee holds unblocks its hand-back, and no re-claim writes the binding's account
> over that assignee; the tracker shows them until the owner write-back (S-26.3, `assign_owner`) or a
> person changes it. A linked member holding the ticket is still `held_by: 'member'` (asked first); a
> platform owner does not stop the assign over **nobody** or over the binding's own account; and a
> tracker change since the take clears the owner (latest change wins) before the claim decides. With
> `assign_owner` on, the take's write-back puts the owner on the ticket, so the claim reads a linked
> member and keeps it as `member` — the two never write the ticket against each other.
> *As amended by TD-031's second 2026-11-26 amendment:* `assign_owner` defaults to **true** (only an
> explicit `false` turns it off), and the write-back fires only for a person's act (`via` `command` or
> `pick`), never for a worker's automatic claim (`via: claim`). Because a manual Start enqueues its
> write-back beside the first stage, the claim may read the ticket before the starter is on it: when the
> platform owner's write-back is **owed** (a person's act, the switch not `false`, a `person` identity,
> a provider that assigns others, not shadow), the claim keeps the ticket as `held_by:
> 'platform_owner'` **whoever holds it, nobody and the binding's own account included**, and writes no
> assign. An owner a worker's automatic claim set gets the binding's account in the tracker as before.
> *As amended by TD-031's 2026-11-27 amendment (BACKLOG 1672–1674):* a project whose task-management
> binding is ambiguous (two bindings), missing, or whose lifecycle block fails its schema writes **no**
> owner back (`assignsOwner` reads `ProjectSettings.ticketLifecycleReading`, the task DTO's rule); a
> `via: pick` with no `task.owner` take-audit row of the same person and owner (an automatic claim
> recorded before the 2026-11-26 amendment) is read as `claim` by the write-back-owed reading
> (`lastOwnerChangeViaSql`); and a write-back the tracker **refuses for good** while the ticket names
> nobody, on a binding that claims, assigns the binding's own account instead (`assignToSelf`, keyed
> `ticket_owner_assign_fallback:<task>:<event>`), records it as a claim's assign and drops a live
> claim's `held_by: 'platform_owner'`, so the release unassigns it. A ticket a person holds is never
> touched. With **no** claim held yet, the assign is recorded as a claim stale `stopped` (a cancellation's
> release unassigns it, the next admission claims afresh), and a claim that keeps the ticket for the
> write-back while the **binding's own account** holds it records no `held_by`, so its release takes
> that account off (BACKLOG 1676). A write-back whose last try **expires** is re-enqueued once by the
> `expired_job` recovery row with `fallback_only: true` — no owner written back, only that fallback
> (`EXPIRY_FALLBACK_DUTIES`, BACKLOG 1675); it never escalates.
> *As built at S-26.5 (TD-031's 2026-11-06 amendment item 8):* a run waiting for a claimant is a
> **read**, never a state: no event and no column. The task read, the board and the Agents rows
> derive `waiting` from the open offer and the claim's own predicates (technical/08, *Why a run
> waits*); a task held elsewhere waits for a machine that takes everyone's tasks, and a task a
> linked member released is unassigned, exactly as the claim reads it.

*Which* limit a `returned` spends is decided by the transition and not only by the stage it leaves (WP-26). `ready_for_merge` has two outgoing returns (and since WP-174 the optional `qa` stage has the same two, spending the same two loops) — a human's comment, which is BD-008's `human_rounds`, and the default branch moving, which re-enters the rebase gate — and attributing the second to the first escalated a task with *"human_rounds iteration limit of 3 reached: main moved to …"* after three merges to `main` under a waiting merge request. The edges that need their own loop are enumerated in `RETURN_LOOPS_BY_EDGE` (`packages/domain/src/pipeline/interpreter.ts`); everything else is attributed by the stage, and an edge in neither table cannot return at all.

> **`paused → ready_for_merge` and `paused → merged` were added at WP-73** (PROGRESS backlog 244,
> Q104). `ready_for_merge` has always had an edge **into** `paused` — the header's **Pause**, and
> product/04:84's `@agentic hold` is the same act — and nothing led back, so a task paused while it
> waited for a merge could only be cancelled. *A task paused while waiting for a merge resumes
> waiting for it* — **if its branch head is still the one the gates judged; since WP-79 a moved or
> unreadable head re-enters `ci_gate` instead** (the paragraph below): the resume leads back into
> `ready_for_merge` or the gate, and either entry emits `task.resumed` like every other way out of
> a pause, so an ending deferred to the resume (the dependency policy's `block`) is performed. **A merge made on the provider ends the pause** (Q104, answer (a)): a
> human merging is BD-007's decision, made in the one place the platform cannot refuse it, so
> `mr.merged` for a task paused **at `ready_for_merge`** records `task.resumed` and the merge and
> the retrospective runs as for any merge — and so, since WP-165 (PROGRESS backlog 545, Q104 (a)
> extended to the M10 head's human stage), does one paused **at `qa`**, which sits after the gates
> and waits on the same human decision (TD-029 decision 9). A task paused at an agent or gate stage
> whose merge request is merged is escalated to `needs_human` with a brief rather than dropped, and so, since
> WP-73b (PROGRESS backlog 264), is a task still `active`, `returned`, `waiting_answers` or
> `waiting_approval` — a merge before Ready is not the decision Ready waits for; a task already in
> `needs_human` stays there with a log line naming the merge. **Both edges
> exist only for a task paused _at_ a human stage** (WP-73 review round 1; WP-165): `paused →
> ready_for_merge` from a pause at `ready_for_merge` only — a pause at `qa` does not resume into
> Ready, because QA's pass is the ticket's status, not a resume — and `paused → merged` from a pause
> at `ready_for_merge` or at `qa`. The table cannot say
> "from this stage", so the Task aggregate refuses them from a pause anywhere else, and a
> **hand-back cannot reach them** — handed back from a pause at `ci_gate` to `ready_for_merge` or
> `merged_gate` is refused (it would skip CI and rebase, or record a merge that never happened),
> and the hand-back command refuses `merged_gate` from a pause at Ready too, because only the
> provider's `mr.merged` may say a merge happened. `paused →
> returned` is still not an edge: `return-to-stage` from a pause is the same question for every
> paused stage, and nobody has asked for it.
>
> **A human's way into Ready is judged by the head, not by the edge** (WP-79, PROGRESS backlog
> 267). A take-over at Ready is a pause at Ready, so a human who takes over, pushes, and hands back
> to `ready_for_merge` — or simply resumes — used to put commits at Ready that neither `ci_gate` nor
> `rebase_gate` had read; and a hand-back into `ready_for_merge` from an `active` task (`active →
> ready_for_merge` is an edge) skipped both gates outright; and `retry-stage` at a task paused at
> Ready (and, on a template that ran something at Ready, `retry-run`) entered it the same way
> (WP-79 review round 1). Since WP-79 **no human command moves a task into Ready itself**: every
> command's stage entry is one function (`humanEnter` in `packages/application/src/pipeline/commands.ts`),
> the command-side apply refuses a Ready entry that bypassed it, and a `return-to-stage` or
> `rework` aimed at Ready is refused by this table (`returned → ready_for_merge` and `paused →
> returned` are not edges). The only ways into Ready are then the pipeline's — a passing rebase-gate
> settlement, or a fall-through from an agent or system stage on a template whose gates are
> disabled, which records no head — and the `ready_head_check` duty. **The rebase gate lets a task
> into Ready only for the head CI passed** (WP-79 review round 2, PROGRESS backlog 275): the CI
> gate's settlement records the head it passed (`tasks.ci_head_sha`, technical/03), and a passing
> rebase gate on a template that runs `ci_gate` compares its own head with it — equal, Ready, and
> that head is `ready_head_sha`; different or absent (a push between the two gates, the review
> stages run in between; or a human's hand-back at `code_review` or `rebase_gate` after a push) —
> **re-enter `ci_gate` as a forward move**. It is not a return and spends none of BD-008's failure
> loops, but it is **bounded** by the existing `rebase_rechecks` (default 10), which it shares with
> the default-branch re-check because both are *the branch moved under a gate that had passed*: a
> branch pushed after every CI pass is escalated to `needs_human` when the bound is spent, rather
> than looping CI ↔ rebase. One round re-runs the review stages too (the template's fall-through),
> which is the cost of judging the new commits.
> The task records the head its gates judged on the way into Ready
> (`tasks.ready_head_sha`, technical/03); the command validates the move against the aggregate,
> appends only what it always appended (`task.handed_back` for a hand-back, nothing for a resume
> or a retry), and enqueues the `ready_head_check` duty, which reads the merge request's live head **outside
> every transaction** (WP-15d) and then decides: the recorded head → **re-enter `rebase_gate`**
> (WP-105, PROGRESS backlogs 274 and 337, ruled option (c)), with `task.resumed` when the task was
> paused — one mergeability read, WP-26's conflict warning on the gate's entry, WP-102's
> confirmation in its settlement, and no loop — because the head does not vouch for the target
> branch (a `default_branch.moved` that arrived while the task was paused was dropped: the re-check
> below is taken only for a task whose state is `ready_for_merge`) nor for a plan a returned round
> changed without pushing; on a template that does not run `rebase_gate`, `ready_for_merge`
> directly, with the head recorded again (such a template runs no `ci_gate` either since WP-120, so
> no CI pass excused a path — backlog 338); anything else — a different head, no
> recorded head, or a head the platform could not read (fail closed on a mutation: *unreadable* is
> not *unmoved*) — **re-enters `ci_gate`**, the first enabled of `ci_gate` and `rebase_gate`, from
> which the template's own fall-through runs review and the rebase gate again before Ready. That
> entry is a **forward move and spends no loop**: the interpreter would call it a return, because
> `ci_gate` sits earlier than `ready_for_merge`, but a human's push is not a failure of any loop
> BD-008 bounds, so the duty applies an `enter` decision rather than interpreting a signal, and no
> counter moves. A task whose template enables neither gate enters Ready, because its front door
> judges no head either. The duty re-validates on fire: it acts only while the task is still in the
> state and at the stage the command saw, and drops the wake-up (with a log line) otherwise.
>
> **The CI gate runs BD-024's tamper check, and it is part of the gate's read** (WP-81, PROGRESS
> backlog 95, BD-024 §2) — not a stage of its own and not a reviewer's opinion; the Code review's
> confirmation of a *declared* change is read by the rebase gate's settlement (WP-102, below). When the pipeline
> for the live head is terminal (or the project has no pipeline for it), the gate computes, from
> three inputs: the **changed paths of existing files** in the merge request at that head — every
> file the provider lists as **modified or deleted**, and the **old** name of a rename, through the
> one coalesced diff read WP-59 made (`diff-coalescer.ts`). An **added** file is not flagged
> (BD-024 §2: *"modifications or deletions of existing tests and of CI/lint configuration"*; §3
> requires a bug fix to add a test — the orchestrator's WP-81 ruling), and a missing status reads as
> modified (fail closed). The workspace's path guard holds a write to the same policy since WP-99
> (technical/04's WP-99 amendment; until then it refused a new file too); the project's **effective protected paths**
> (`policies.protected_paths`, tests and CI/lint configuration by default); and the latest
> Implementation Plan's declared **`protected_path_changes`**, of which a path is excused only when
> the Code review also **confirmed** it (`ReviewVerdict.protected_path_changes_confirmed`). The
> remainder — changed ∩ protected, minus declared-and-confirmed — decides it:
>
> - **non-empty** → the gate **fails** and the task **returns to the Developer**, the return reason
>   naming the paths and whether each was undeclared or declared but not confirmed. It spends the
>   **`ci_fix`** loop (the stage's own, `RETURN_LOOPS.ci_gate`) exactly as a red pipeline does, and it
>   is a failing CI settlement: `tasks.ci_head_sha` is written `null`. The gate's row is closed
>   `returned` with the outcome word **`protected_paths_changed`**, which is the Checks panel's
>   *tamper check* item;
> - **empty** → the tamper check passes and the pipeline's own verdict decides the gate, and the
>   row is closed with the outcome word **`protected_paths_clean`** — on a pass and on a red
>   pipeline's return alike (WP-105, PROGRESS backlog 280). Until WP-105 such a row was closed
>   `pass` or `returned`, the words a CI settlement before WP-81 — which made no check — wrote too,
>   so the Checks panel reads those two as *not recorded* rather than *clean*; a red pipeline whose
>   check found only declared, unjudged paths closes its return `protected_paths_awaiting_review`.
>   The delivery statistics count a return by `state = 'returned'`, not by this word;
> - **a declared path the Code review has not judged yet** — the shipped templates run `ci_gate`
>   *before* `code_review`, so on the first pass no Review Verdict of the current change exists — is
>   excused **provisionally**: the gate passes with the outcome word
>   **`protected_paths_awaiting_review`**, records its head as `tasks.ci_head_sha` like any pass,
>   and records the excused paths (redacted) as **`tasks.ci_excused_paths`** (migration 0065; every
>   other CI settlement writes it empty). "Judged" is ordinal: the latest Review Verdict is newer
>   than the latest Implementation Notes (the Developer's report after its push). **The check's
>   second half lives in the rebase gate's settlement** (WP-102, Q109 answered (b)): a passing
>   rebase gate whose head agrees with `ci_head_sha` (`rebaseAgainstCi`, WP-79) compares the
>   recorded paths with the latest Review Verdict **in its own transaction, with no provider call**
>   — a path is confirmed when the latest plan still declares it and a review of the change
>   confirmed it. **Confirmed** → the task enters Ready and the rebase gate's row is closed
>   **`protected_paths_confirmed`**; **not confirmed** → the task **returns to implementation** with
>   the tamper reason, spending **`ci_fix`** — the return `ci_gate` would have made (its `fail_to`
>   and loop, through the interpreter), from the rebase gate, whose row is closed `returned` with
>   **`protected_paths_changed`**. A head that moved after the CI read still re-enters `ci_gate`
>   through WP-79's path, unchanged, and that settlement rewrites both columns. Until WP-102 the
>   provisional pass recorded no `ci_head_sha`, so the rebase settlement re-entered `ci_gate` and the
>   template's fall-through ran `code_review` and `business_review` a second time (measured on the
>   fake-Claude e2e: two runs of each; one since). **A template that would skip that
>   comparison is refused** (WP-120, PROGRESS backlog 338, ruled option (a)): `assertValidTemplate`
>   — which `compilePipeline` runs every time a task's template is compiled — refuses a template whose enabled `ci_gate`
>   has no enabled `rebase_gate` declared after it — disabled (the ruling's case) or, wider than the
>   ruling and kept as the fail-closed direction, missing or out of order — naming both
>   stages, so a pipeline cannot fall through `business_review` into Ready with an excuse nobody
>   confirmed. Until WP-120 that was a stated, latent residual: the per-stage `enabled` is still read
>   by nothing on this build, and a future reader of `stages.<s>.enabled` (backlog 220) must apply it
>   to the template *before* `assertValidTemplate`, or the refusal does not see it;
> - **cannot be decided** — the provider lists **no** changed file (a merge request's diff is
>   computed asynchronously, so `[]` is *not yet*, never *nothing*), or lists as many files as the
>   read's bound so the rest are unseen — is never read as *no tamper* (fail closed on a mutation):
>   an empty list keeps the gate `pending` until `pipeline.limits.ci_timeout_minutes` from the
>   gate's entry (WP-136; on every git binding since 2026-11-26) and then escalates
>   `undecided`;
>   a list at the bound escalates `unsupported` at once.
>
> **What a failed CI gate hands back** (BD-024 §5, Q55's remaining half): the failing job's names
> **and** the first failing job's log, read through `getJobLog`, redacted by the git binding's
> redactor (TD-012's two steps plus every minted-credential shape, WP-80) **before** it is cut, and
> bounded to its head and its tail. It is part of the return reason, which reaches the next
> Implementation run inside the `return_feedback` data block (technical/04); a cut the gate applied
> is announced as `truncated="true"` in that block's marker — carried by
> `task_stages.return_reason_original_chars` (technical/03) — and never as a line in the body. A log
> the platform could not read is stated as unreadable in the reason, never replaced by an empty
> excerpt. **Amended 2026-10-06 (PROGRESS backlog 485):** *every* failing, not-allowed-to-fail
> job's log, up to five, each labelled with its job's name and bounded to its share of the one
> 6 000-character budget, the end first; an unreadable log is stated by its job's name, and the jobs
> past the cap are named as not read (technical/04 has the rule).
>
> **Amended 2026-10-06 (PROGRESS backlog 490): a provider that does not answer is not an answer,
> and not a thrown job.** A gate's evaluation has a third ending beside *settled* and *pending*:
> when a provider read fails **transiently** — an `IntegrationError` the executor itself would
> retry (`unavailable`, `rate_limited`), or a bare transport error the adapter did not wrap,
> recognised by class or code only (`TimeoutError`, undici's `fetch failed`, the socket codes in
> `NETWORK_ERROR_CODES`) — the gate answers *unreachable*, and `stage.execute` re-asks after 30 s,
> doubling to a 5-minute ceiling, **without** spending `MAX_GATE_CHECKS` (a failed read is not a
> check). The bound is a time: on the CI gate (of every git binding since 2026-11-26), WP-136's own clock
> (`ci_timeout_minutes` from the gate's entry, the last re-ask moved up to it, so an outage never
> extends the configured wait); on every other gate, 60 minutes from the first failure in a row,
> which rides the job's payload (`provider_failing_since`, `provider_failures`; the payload is now
> parsed by a strict schema) and is cleared by any answer, a `pending` included. A backstop count
> bounds the chain if a clock is wrong. At the bound the task is escalated `undecided` with a brief
> naming the binding's host, the time and the code (*"gitlab.com did not answer for 60 minutes:
> unavailable"*). **Since BD-034 (2026-11-26)** the outage limit is 24 hours from the first failure,
> and the CI gate gets the later of that and its CI timeout. A gate that answers *pending* no longer
> parks after `MAX_GATE_CHECKS`: it waits by time from its entry, backing off from 30 s to 5 min, 60
> minutes for a provider computation and 24 hours for a custom gate's declared event (`gate-wait.ts`).
> The CI gate waits past its timeout for a pipeline that is still `pending` or `running`, one read
> every 5 minutes up to 24 hours from the entry (`ci-wait.ts`). A non-transient failure (`unauthorised`, `forbidden`, `not_found`,
> `invalid_response`, …) keeps the old ending: the job throws. Before this, AUT-6820's CI gate threw
> through pg-boss's two retries in ten minutes, and the stranded-stage recovery (WP-108) — which
> now says, when the entry's last job **failed**, that the job failed and with which error class
> and code, never its message — called it a stage that had *"never started"*. Code:
> `packages/application/src/pipeline/gate-outage.ts`.
>
> **Amended 2026-11-07 (backlog 1078): the CI gate's pending read is recorded, and a Retry on an
> unchanged held pipeline does not wait again.** AUT-6655's pipeline was held at a manual job on a
> draft merge request; `ci_gate` waited out its sixty-minute timeout, the person pressed Retry, and
> the second attempt waited another sixty minutes on the **same** pipeline. Two changes, no new
> state and no new words in any existing reason or brief:
>
> - **every pending read of the head pipeline** — one neither passed nor failed, on a poll-only
>   binding and on one a webhook reaches — is written on the open `ci_gate` attempt as
>   `task_stages.ci_pending_read` (technical/03): the pipeline's id and page, the live head it was
>   read for, its status, the held manual job's name and page (only for a pipeline whose own status
>   is `manual`; redacted, then cut at 100 characters), the draft flag, the read's instant and the
>   CI timeout bounding the wait (`null` on a webhook binding until 2026-11-26, the CI timeout since). A pending read that found no
>   pipeline writes `null`; a closed attempt keeps its last read. `GET /api/tasks/:id` serves the
>   open attempt's as `gate_wait` (technical/08) — only while the task is `active`, since a pause
>   closes no attempt and the CI job stops checking a paused task (BACKLOG 1301) — and so do the
>   board's items and the inbox's `ci_held` (BACKLOG 1300). A pending read never parks a task by itself;
> - **a retry nobody acted on escalates at once**: when an attempt's **first** read (the one made
>   while the attempt has no read recorded yet — not its first check by count, which a
>   stranded-stage re-enqueue starts again) shows the same pipeline, on the same head, still
>   `manual` at the same job, as the previous `ci_gate` attempt's last read, the task is escalated
>   `undecided` immediately with a brief saying the pipeline is still held at that job — start the
>   job on the provider (named as people know it, `GitLab`), or change the job's rule, then Retry.
>   Any other status (the person started the job, so it is `running`), another pipeline, another
>   head or another held job waits as before;
> - **the two endings are marked on the row**: the CI timeout (poll-only until 2026-11-26, every binding since) and the held retry record
>   `task_stages.ci_ending` (`ci_timed_out`, `ci_held_unchanged`) in the settling transaction, so
>   the task read words the stop (`stop.ci_ending`) and serves the parked attempt's last read
>   (`last_gate_wait`) without parsing `return_reason`, whose words are unchanged;
> - **job names in the gate's sentences are redacted**, then cut at 100 characters, as the
>   recorded read's are: the held job in the pending detail, the failing jobs in the failure
>   detail and its log labels (review of #89).
>
> Code: `packages/application/src/pipeline/ci-pending-read.ts`, applied in `jobs.ts`
> (`recordCiRead`).
>
> **Amended 2026-11-07 (S-27.2, BD-024's amendment of that date, TD-036): a manual job nobody
> started is not a check, unless it is a test.** The CI gate reads the live head's **latest**
> pipeline as before, and judges it by one pure rule (`ci-manual-jobs.ts`, `judgeCiPipeline`) on
> the poll, on a pipeline's event (`ci_settle`) and — through `manualJobsHolding` — in
> `mr_pipeline`. The port's meanings (`pipelineJobSchema`): a job `manual` does not run until a
> person starts it; `allow_failure: false` counts it toward the pipeline, so such a manual job is
> **blocking**; `stage` is the provider's stage or `null`; a pipeline `manual` is held at a blocking
> manual job (GitLab's *blocked*).
>
> - A `manual` pipeline **passes** when (a) no job is `pending` or `running` (a job queued behind the
>   held one is `created`, mapped to `pending`), (b) no job is `failed`/`canceled` unless it may
>   fail — otherwise the gate **fails**, a return spending `ci_fix` —, (c) at least one job
>   succeeded and (d) no unstarted blocking manual job is a **test job** (`isTestJob` in
>   `@platform/domain`, WP-143's `counted` made one predicate: stage `test` when the pipeline has
>   one, otherwise every job; a `null` stage counts). It also waits on a `manual` pipeline whose
>   read shows no blocking manual job. A `success` pipeline keeps the behaviour before TD-036 (the
>   coordinator's ruling on #114: GitLab lists `created` jobs on a green pipeline whose jobs
>   `needs:` an optional manual one) and is asked only the project's named jobs; `pending`/`running`
>   wait and `failed`/`canceled`/`skipped` fail exactly as before. The jobs include GitLab's
>   **trigger jobs** (bridges), which its API lists apart — a manual trigger for a downstream e2e
>   pipeline in stage `test` holds the gate as a manual test job does (the security review of #114).
> - `pipeline.ci.required_manual_jobs` (technical/12) replaces (d): `[]` drops it, `all` waits on
>   every held pipeline (before TD-036), a list of exact names waits for exactly those — still
>   `manual` waits even on a `success` pipeline, ran and failed fails, **skipped by the pipeline's
>   rules fails** ("the required manual job X was skipped by the pipeline's rules", BACKLOG 1493),
>   absent is not waited for. From the repository file the key only tightens (technical/12).
> - **`pipeline.ci.manual_jobs`** (S-28.7, the M28 ruling) gives a job a mode that wins over the
>   rest for that name: `wait` is a name in `required_manual_jobs`; `run` is the same check and the
>   judgement also lists the `run` jobs that are `manual` now (`toStart`, never a trigger job), which
>   the job that judged enqueues as one `pipeline.outbound` **`ci_play_manual`** wake-up per job
>   (`ci-play.ts`) — re-validated on fire (the attempt, the live head, that head's latest pipeline,
>   the job still `manual`, the name still `run`) and played through `IntegrationActionExecutor`
>   keyed `ci_play:<task>:<pipeline id>:<job id>` (digits only); the outcome (`started`, `refused`
>   on a `403`, `unsupported`) is `task_stages.ci_manual_started` (migration 0112), and a recorded
>   job is not offered again on that attempt. A `run` job's failure fails the gate even with
>   `allow_failure: true`. `ignore` is never waited for and its failure is not the gate's.
>   `mr_pipeline` never asks for a fresh pipeline because of a `run` job (`heldForPerson`).
> - **A cut job list never passes on this rule** (BACKLOG 1490): GitLab's list stops at
>   `max_pages` × 100 jobs and the port says so (`PipelineStatus.jobs_truncated`), so a held
>   pipeline — or a green one asked for names — on a cut list waits as before.
> - The pass is judged **before** the job's held-retry comparison (`recordCiRead` reads only a
>   pending answer), so a passing read never reaches `ci_held_unchanged`, and it settles through
>   `judgeCiSettlement` like a `success`, so the tamper check runs on it. A pass that left blocking
>   manual jobs unstarted records `task_stages.ci_manual_not_run` (migration 0109, technical/03) in
>   the settling transaction, which the task read serves (technical/08) and the workpad says.
> - A held pipeline's webhook is `ci.pipeline.held` (catalogue below); a wait it cannot settle is
>   the poll's, as before. A pending read names the job the wait is for: the test job before a
>   release step it is also held at.
>
> **`retro → retro` was added at WP-18b**, when the librarian stage went back into the shipped
> templates (technical/12's example has always carried it). The retrospective phase now has **two**
> stages — the facilitator's report and the Librarian's curation of the proposals it produced — and
> both run with the task in `retro`. The alternative would have been moving the task back to
> `active`, which `retro` deliberately has no edge to: a merged task never goes back to work.
>
> **`active → done` was added at WP-21**, and it closes a gap rather than widening a guarantee. The
> diagram above has only one edge into `done` (`retro → done`), so a template that finishes without
> a merge could not finish at all: the interpreter asked for `complete`, the machine refused, and
> the task was escalated to `needs_human` with a blocker brief blaming the template. Two shipped
> shapes need it — the **discovery** template of product/06 § "Step 2" (one read-only agent stage
> that drafts a knowledge base; no ticket, no branch, no merge request) and product/04's **spike**
> template, which "ends at a human with no MR" and has therefore never been runnable. It takes
> nothing away from BD-007: *which* stage a task ends at is the interpreter's decision from the
> template, and every ticket template still runs `ready_for_merge → merged → retro → done`, so no
> ticket can reach `done` without a human merge.
>
> **A third shape uses the same edge since WP-24**: the **review_only** template of product/04
> § "Operating modes that reuse stages" — `intake → code_review → done`, the Reviewer alone on a
> human's merge request. It opens no merge request of its own (product/18 level 0), so it ends the
> same way discovery does; and both of the Reviewer's verdicts point at `done`, because product/18
> requires the summary to *never block merge* and the interpreter reads a missing `return_to` as
> "escalate". `packages/domain/src/pipeline/templates.ts` carries that argument.
>
> **A fourth uses it since WP-25**: the **ticket_lint** template of product/18's readiness linter —
> `intake → ticket_lint → done`, the Product Manager alone on a ticket nobody handed to the agent.
> Its stage is declared `advisory` (`agentStageSchema`), which is the one thing the other three did
> not need: a `RefinedSpec` normally *decides* the transition, and the artifact a lint produces for
> an unready ticket is exactly the one that would park the task on blocking questions (`decision:
> ask`) or escalate it (`reject`). An advisory stage always advances, and the platform reads the
> artifact afterwards to write the comment.

### Run
`created → starting → running → (completed | failed | cancelled | budget_exceeded | timed_out | stalled)`. `running` emits `run.output` stream events (not stored in the domain log; stored in the transcript store, see 03) and heartbeats; `stalled` after no output for `stall_timeout` (default 5 min, research/01).

> **Amended at WP-275b (TD-031's 2026-11-04 amendment §4): the lifecycle follows the offer.** `created` is **persisted** — the run's row is written with its offer in the stage (or ask) executor's transaction 1b, and the run enters the log there with `run.created` and `run.offered`. The **claim** is `created → starting` (`run.claimed`), and the **CLI spawn marker** is `starting → running`: `run.started` is appended in the transaction that writes `runs.cli_spawn_requested_at` and `runs.started_at` (`pipeline/cli-spawn.ts`), fenced on the claim's `(epoch, owner)` — a stale fence withholds the `spawn` frame and is `lease_lost`. So `run.started` states that the platform asked for the run's CLI, and a run that ends before it — a start failure, a stop, the lease sweep, a cancel — has **no** `run.started` and a null `started_at`; every such ending is a legal edge from `starting` (a property test, `run.model.test.ts`). The table gains two edges: **`created → cancelled`** (WP-276's withdrawal of an offer no claimant took) and **`starting → created`** (WP-281's release, which undoes the claim only). Readers of `started_at` order by `created_at` where they pick "the newest run" (`postgres-stranded-stage-store.ts`), and the lease sweep's wall-clock backstop reads `coalesce(started_at, created_at)`. A `starting` run is live: it can be cancelled, its leaked handle is reported as one, and a steer of it is recorded and queued for its holder (`steerRunCommand`; a `created` run, which no claim holds, is refused).

### Question
`open → answered | expired → (escalated)`; one reminder before the deadline (BD-006; amended at WP-84 — the offsets are not configurable, below); `expired` after 1 working day by default (Q8).

> **As built at WP-56.** `deadline_at` is written in the transaction that stores the question, from `pipeline.limits.question_timeout` on the organisation's working calendar (`APP_WORKING_DAYS`/`APP_WORKING_HOURS`/`APP_HOLIDAYS` in `TZ`); the timer is one `deadline.sweep` job armed after commit by the `pipeline.deadlines` handler — the catalogue's *timer (15)* below — on `task.question.asked`, and it re-validates on fire.

> **As built at WP-84 (PROGRESS backlog 165) — BD-006's *"with a reminder before escalation"*.** A reminder is **one more `deadline.sweep` kind** (`question_reminder`), armed by the same *timer (15)* handler beside the expiry, due **halfway through the working time between `asked_at` and `deadline_at`** on the same calendar (`reminderTimeOf`), so a project that lengthens its `question_timeout` moves its reminder with it. **One** reminder per question; *configurable offsets* are not built, and nothing reads a setting for them. On fire the job re-validates (an answered or expired question, a finished task, or a reminder already sent do nothing), enqueues a `notify` duty of class **`reminder`** — posted as text naming the task page, never with buttons — and then counts it through `QuestionRepository.recordReminder`, a narrow `reminders_sent + 1` guarded by `status = 'open'`; the enqueue comes before the count so a crash between them repeats the reminder's enqueue rather than losing it, and the notification's unique key (a cause id derived from the question) keeps that to one row and one post. Since WP-84's review round 1 a `question` row and a question's `reminder` row carry `notifications.question_id`, and the notify duty posts nothing for a question answered or expired since — on a retry and on the recovery pass's re-post alike — and since review round 2 the digest applies the same check to what it carries, and such a row is closed `delivered_as = 'withheld'` (technical/03) rather than left undelivered. `reminders_sent` counts reminders **raised**: a project with no chat binding is told nothing, as for every notification. A reminder timer whose arming was lost **is recovered since WP-108** (PROGRESS backlog 291): the fourth row of `recovery/deadline.ts`'s table finds an open question with `reminders_sent = 0` (a pending approval by its next reminder since S-27.1, below) whose reminder instant (`reminderTimeOf`, the live timer's) passed more than the pass's grace ago and whose deadline has **not** passed, and reminds it once through the timer's own path. The same row reminds a row the backfill gave its first deadline — counted from the backfill, so its reminder instant is usually already past and it is reminded on the next pass — and a row open since before WP-84. A row past its deadline is not reminded; it is the expiry's.

### Approval
`pending → approved | rejected | expired`; `expired` is an earlier build's expiry, or a cancelled task's withdrawn approval (below).

> **An approval waits until a person decides it** (S-27.1, BD-006's 2026-11-07 amendment, superseding WP-56's Q95 rule for approvals). Nothing expires a plan or budget approval: both gates create it with **no deadline** (`createApproval` takes no deadline rule), the approval expiry command is deleted, and so are the approval halves of the deadline recovery — the overdue sweep and the backfill that gave an undated row its first deadline. While it waits the task is `waiting_approval`, a *Needs you* item, and holds no run, offer, lease or budget reservation. **`expired` stays** in `ApprovalStatus` and in `task.approval.decided`'s vocabulary, because rows and events an earlier build wrote carry it: an `expired` decision that is dispatched (queued at an upgrade, or replayed) still escalates its task (`approval.expired`), and an approval already `expired` stays so. A stored `deadline_at` an earlier build wrote is **history** and is read by nothing; the API publishes every approval's `deadline_at` as `null`. A queued `approval_timeout` timer still parses and ends `settled` with a named log line, so it does not spend its retries. **A human command never moves a task past a pending approval** (BACKLOG 854): `waiting_approval → active` is an edge of the task's table — the approval's own decision takes it — so a resume, a retry-stage or a retry-run of a `waiting_approval` task with a pending approval is refused by the domain (`assertNoPendingApproval`, asked by `humanEnter`) for **every** role, as `409 approval_pending` naming the approval; a `waiting_approval` task with no pending approval (decided, its saga move lost) still resumes. **A pause does not get round it either** (BACKLOG 1480, the coordinator's ruling): a task paused while it waited for an approval goes back to `waiting_approval` when it is resumed (`resumeIntoApprovalWait`, the edge `paused → waiting_approval`, which no other command takes) and never enters the stage; the approval the pause interrupted is the one requested at or before the task's newest `task.paused` and still pending or decided after it (`approval-wait.ts`, over `TaskRepository.pauses`). A decision made while the task was paused — the saga ignores it then — is applied on the resume's `task.resumed` (`pipeline.approval.resumed`, the same code as `pipeline.approval`). **Every** human entry into a stage — resume, retry-stage, retry-run and hand-back — and every human **return** — `return-to-stage` and `rework` (BACKLOG 1481) — is refused `409 approval_pending` while the task has a pending approval, **in any state** and whatever the role; a maintainer moves the task on by deciding the approval, and a reject already rewinds it as it should (the review of #113: a pause or a take-over followed by a hand-back at Implementation, or a take-over left to time out into `needs_human`, went round it); the one way on is the resume back into the wait, from `paused` or from `needs_human` (`needs_human → waiting_approval`, also only `resumeIntoApprovalWait`'s — `requestApproval` asks only of an `active` task). **A cancelled task's pending approval is withdrawn** (`withdrawApproval`): recorded as `expired` with the reason *the task was cancelled* and no decider, on the approval's stream as a decision is, so it leaves the Inbox and its chat message loses its buttons (worded *Withdrawn: the task was cancelled*, never as an expiry); the task page shows no decided approval and closes the stage row `cancelled`, so nothing says it expired; `expired` is not a new status because `approval_status` is a database enum. A taken-over task (product/19 §19) still rides the deadline timer: 5 working days after the holder's last activity with no hand-back, resume, stage entry, completion or cancellation since, the task escalates.

> **What a decision does (as built; PROGRESS backlog 495, BD-006's 2026-10-06 amendment).** `task.approval.decided` is consumed by the saga's `pipeline.approval` handler (priority 10). **`approved`** re-asks the interpreter the question the gate interrupted, and the next stage is entered by `applyDecision` like any other. **`rejected`** on a **plan** approval goes through `resumeAtStage` (`packages/application/src/pipeline/transitions.ts`): the parked attempt's `task_stages` row is closed `returned` to its own stage with outcome `plan.rejected` and the (redacted) reason, then `task.resumed` and `task.stage.entered` (attempt N+1) are appended, the new attempt's row is opened (`caused_by_event_id` = the decision), `architecture_revisions` is spent, and `stage.execute` is enqueued after commit — so the next architect run is handed the reason as its `return_feedback` block. With the loop spent it is `task.escalated` instead and nothing runs. **`rejected`** on a **budget** approval escalates (`budget.rejected`), and **`expired`** — only ever an earlier build's (S-27.1) — escalates (`approval.expired`). `knowledge` and `rework` are declared kinds that no writer creates in this build. An answered question resumes through the same `resumeAtStage`, without the returned row. Before backlog 495 neither resumption opened a row, and the run of the new attempt was stored with no stage.

> **As built at S-25.1 (TD-035, BD-006's 2026-11-06 amendment) — an approval records what it approves and why.** The gate that asks writes both **once, at insert** (`approvals.subject_artifact_id`, `subject_detail`, `reasons`, migration 0103); `ApprovalRepository.save` never names them. The **plan** gate stores the `ImplementationPlan` it loaded and every reason `planApprovalReasons` found — the domain's replacement for the boolean `requiresPlanApproval`, evaluating every rule in a fixed order (risk class, probation, then the policy) with no short-circuit; a non-empty list is exactly the old `true` (a property test). The **budget** gate stores the estimate, the threshold, the basis and the sample count as the subject and `estimate_above_threshold` as the reason. The reasons are a closed vocabulary (`approvalReasonSchema`: `risk_class`, `probation`, `policy_always`, `size_at_or_above`, `estimate_above_threshold`), worded by the UI, never by the server. The task and inbox reads publish them as `subject` (plan: artifact id and version, stage, attempt, `basis: recorded | derived`; budget: the figures) and `reasons`; **`null` is *not recorded*** — a row from before 0103 — except that a plan subject may be **derived** by the one exact chain `artifacts.produced_by_run_id → runs.task_stage_id → task_stages(task, stage, attempt)` with exactly one plan at its end, labelled `derived`. Reasons are never derived. **Approving a plan echoes the plan shown** (`subject_artifact_id` on the decide request): an absent or different echo is `409 approval_subject_mismatch`, a subject that is no longer the task's latest plan `409 approval_subject_superseded`, and a plan approval with no subject `409 approval_subject_unrecorded`; a reject is never refused for its subject. The `task.approval.requested` payload is **unchanged** (an older build reading a newer event during an additive rollback would refuse an unknown key). A chat button decides through the Approval aggregate and does not echo a plan (BACKLOG 1200).

> **As built at S-28.8 (the M28 ruling amending BD-006) — low-risk plans go ahead, the rest wait.** A project may opt in to `policies.plan_approval_risk` (off by default; `max_risk` low, `min_confidence` high, `max_size` M and every factor in `always_ask` when switched on). When it is on **and the dial asked for its policy reasons alone** (`size_at_or_above`, `policy_always` — TD-037 decision 4), those reasons may be waived by `planApprovalDecision` (`packages/domain/src/policies/plan-risk.ts`): the platform's own facts (`planRiskFacts` — every matched risk class, protected paths, data and API changes, dependency manifests, more than ten files, the size, a split proposal, an unclear specification, and an empty or wildcard file list) and the Architect's optional `self_assessment` on the `ImplementationPlan` (confidence, risk level, closed `risk_factors`, reasons, open questions). Either can only **add** a reason to wait — no assessment value removes a fact's ask, and a plan with no assessment waits (both are property tests); probation and the risk-class rule are asked as before. The new reasons are `risk_factor{factors, source: platform | plan}`, `confidence_below`, `risk_level_above`, `size_above`, `open_questions`, `assessment_missing`, `files_not_listed`, `size_unknown`; a waiting plan carries the dial's reasons and these. When nothing asks, the gate still writes the approval — its subject, the one reason `low_risk_auto{confidence, risk_level, size, files}`, status `approved`, no decider and `approvals.auto_decided = true` (migration 0113) — through `autoApproveApproval`, appends the ordinary `task.approval.decided` with `decided_by_user_id: null` (no new payload key), and the task goes on in the same transaction; no `task.approval.requested` is appended and nothing asks a person. The reads publish `auto_decided` on the approval. A plan the dial lets through is untouched (no row), a risk class or probation waits as before, and with the rule off the gate is unchanged — the rule only ever asks less (property tests). `files_to_change` is model-declared, so a plan that omits a path escapes the path facts; the check of the real diff against the plan is BACKLOG 1562.

> **As built at S-28.16 (BD-010's 2026-11-10 amendment, TD-035's 2026-11-10 amendment) — an estimate is not money spent.** The budget gate asks only when the estimate rests on at least `MIN_ESTIMATE_SAMPLES_FOR_APPROVAL` (3) finished tasks: `budgetApprovalReasons(preset, {usd, samples})` answers no reason below it, so the gate has no second check, and a below-floor estimate is stored and shown as *rough* while the task cap bounds the spend. The budget approval's `subject_detail` also records `spent_usd`, `cap_usd` (the task's effective cap at the ask), `size` and `size_weight`. **Approving** a budget whose estimate is above the task's cap raises the cap to the estimate rounded up to the cent (`capAfterBudgetApproval`, never lowering it, never above `numeric(12,6)`) in the decision's transaction, through `TaskRepository.raiseBudgetCap` — the same narrow write `POST /api/tasks/:id/budget` makes — on both doors (the decide route and a chat button, `pipeline/budget-approval.ts`); `task.approval.decided` then carries `cap_before_usd` and `cap_after_usd` (optional payload fields, absent on every other decision), and so does the decision's `human_actions` row. A reject and an estimate within the cap change nothing. **A pending budget approval an earlier build asked below the floor** is settled by the recovery row `budget_approval_settle` (`packages/application/src/recovery/budget-approval-settle.ts`) through `settleBudgetApprovalNotRequired`: `approved`, no decider, `auto_decided = true` (written by `save`, which may set the flag and never clears it), the decision reason `estimate_basis_too_thin: …` with the samples and the floor, the ordinary `task.approval.decided` under the system actor `recovery.budget_approval_settle`, and the task goes on through `pipeline.approval`; no cap change. It is one-off without a revision mark because nothing below the floor is asked any more and a settled row is no longer pending.

> **As built at WP-84 (PROGRESS backlog 165, Q95), amended at S-27.1 (BD-006's 2026-11-07 amendment).** An approval is reminded about through an `approval_reminder` kind on the same queue, counted in `approvals.reminders_sent` (migration 0059) through `ApprovalRepository.recordReminder`, guarded by `status = 'pending'` and the count it read. **At most five** (`APPROVAL_REMINDER_LIMIT`): the *n*-th is due at *(n − ½)* question timeouts after `requested_at` on the working calendar (`approvalReminderAt` — the *n*-th is halfway through the *n*-th timeout laid end to end from the request), so the first is where WP-84's one reminder was, and with the default `1 working day` the rest follow once a working day. The job's payload stays `(aggregate, id, kind)` (`deadlineSweepDataSchema` is strict and gains no index): *n* is `reminders_sent + 1`, and the timeout the project's `question_timeout`, both read when the job fires. The `pipeline.deadlines` handler arms only the **first** on `task.approval.requested`; each reminder arms the next **after** its count has committed, because the running job still holds the timer's singleton key (`approval:<id>:approval_reminder`, a `stately` queue). Each is one notification, its cause `reminder:approval:<id>` for the first (unchanged) and `…:<n>` after it. After the fifth there is no timer at all, and the approval's ending is a decision or the task's end. **No reminder is sent while the task is paused** (BACKLOG 1480): an approval is reminded about only while its task is `waiting_approval` — the timer, the notify duty's re-check and the recovery read all ask — and the resume back into the wait arms the next one (`pipeline.deadlines` on `task.resumed`). Every instant is shifted by the working time the task spent paused since the request (`approvalReminderDueAt`), so the schedule resumes rather than catching up, and the count is `reminders_sent`, so the cap of five holds. The reminder is text naming the task page; its row names the approval (`notifications.approval_id`, what a retry or a re-post re-checks — WP-84 review round 1) but carries no `message_ref`, so the settled-approval edit, which reads only rows with one, never mistakes it for the message whose buttons it removes; the notify duty withholds a reminder for an approval decided meanwhile. A lost arm is found by the reminder row of `recovery/deadline.ts`: a pending approval with reminders left whose **next** reminder is more than the pass's grace overdue. Like the question's, it appends no event and is not on `ApprovalRecord`.

### KnowledgeProposal
`scored → (discarded | queued | auto_applied) → (applied | rejected)`, and since WP-124
`(queued | auto_applied) → apply_failed → (queued | rejected)`.

> **Read at WP-18b, which built the machine.** There is no state between "a human said yes" and "a
> commit carries it", and that is deliberate rather than an omission: **`queued` with `decided_at`
> set is the approved state**, `auto_applied` is the same fact decided by BD-018's policy instead of
> by a person, and both become `applied` when a commit carries them (`applied_commit_sha`). A sixth
> status would have meant a migration, a new label in three enums and a state the UI would have to
> learn, for a fact two existing columns already carry. `discarded` is written rather than skipped —
> technical/07's "below `discard_below` → dropped (audit only)" is an audit only if the drop is
> visible.

> **A seventh status at WP-124 (PROGRESS backlog 366, TD-004's M7 amendment, migration 0075), for a
> fact no column carried.** An approved proposal whose apply job failed or never ran read `queued`
> with `decided_at` for ever — the same card as an undecided one — while the nightly hygiene pass
> re-asked for an apply every night. The recovery pass's `knowledge_apply` row now re-enqueues one
> apply per project under `apply_recovery_attempted_at`, and an hour later moves a still-uncommitted
> proposal to **`apply_failed`** with a platform sentence in `apply_failure_reason`. It is not
> awaiting apply, so nothing retries it; a maintainer's **approve** moves it back to `queued` (the
> decision clears the mark and the reason) and asks for an apply, and **reject** ends it.

> **No new status at WP-125 (PROGRESS backlog 369, migration 0076): a deferral is a reason, not a
> state.** An approved proposal whose page an earlier, still-open knowledge merge request already
> creates stays `queued` with its decision (or `auto_applied`) and carries
> `apply_deferred_reason` naming that merge request; the apply pass leaves it out of the commit
> until the merge request merges, and then applies it as an `update`. It is still awaiting apply —
> which is what the next pass reads — but outside the `knowledge_apply` recovery's predicate, so it
> never reaches `apply_failed` for waiting on a person's merge. `markApplied` and a decision clear
> the reason.

## Event catalogue

Naming: `<aggregate>.<past-tense>`; payload always includes `task_id` when task-scoped and `project_id`. `actor` lives in the **event envelope**, not in each payload (implemented that way in WP-01, matching `events.actor` in technical/03); the `actor` column in the catalogue below therefore describes the envelope value for that event, not a payload field. Priorities: 0–99 platform core, 100–199 integrations, 200–299 notifications/UI, 300+ custom project handlers.

> **`run.created` (added at WP-02).** The catalogue originally started the Run's history at `run.started`, leaving the `created→starting` transition silent and the run's existence unreplayable — which contradicts this document's own rule that every state change is recorded as an immutable domain event. Question `expired→escalated` and question reminders remain deliberately event-free: the former is recorded by `task.escalated`, the latter changes no aggregate state worth replaying. **Since WP-84 reminders are built, for questions and approvals both, and stay event-free**: the counter is on the row (`reminders_sent`), the timer is a `deadline.sweep` kind, and the notification it causes carries a name-derived cause id rather than an event's.

**The "Core consumers" column is normative, not illustrative** (TD-005's WP-15a amendment). An entry
naming any consumer declares the event **consumed**: a process that sweeps the outbox must register a
handler for it, or it destroys a work item belonging to another process in the deployment. An entry of
**`—` declares the event unconsumed** — nothing is expected to handle it, and a sweeper needs no handler
for it. `packages/application/src/events/consumption.ts` is that column as code, its keys held to
`DOMAIN_EVENT_TYPES` so a new event type cannot be added without answering the question. **It differs
from this column on 17 rows today** (18 before WP-60, which consumed `mr.updated`; 22 before WP-41, which closed `task.review.observed`, `task.lint.posted`,
`task.rebase.checked` and `task.conflict.warned`; 23 before WP-29, which closed `run.steered`; 25 before WP-32,
which closed `budget.threshold.reached` and `budget.exhausted`; 28 before WP-19, which closed
`run.finished`, `run.failed` and `artifact.created`) — the column states the finished product's consumers and the declaration states
this build's, so each divergent entry names the work package that closes it (TD-005's amendment records the
trade). `mr.updated` was the one entry that named a backlog entry instead — its payload carries no author, so no
*activity* consumer can read it — until WP-60 consumed it for the one thing it does carry, the head sha.

> **The Slack consumer at priority 210 exists, since WP-32.** The six task rows below that name it —
> `task.created`, `task.stage.returned`, `task.question.asked`, `task.escalated`, `task.cancelled`
> and `task.completed` — and the two budget rows are served by one handler, `notify.chat`
> (`packages/application/src/notify/handlers.ts`), which **decides** and enqueues; the
> `pipeline.outbound` duty makes the call, because a provider call inside a handler's transaction
> holds a pooled connection and the dispatch slot for the length of an HTTP round trip (WP-15d).
> One consumer this column names is still absent and is named here rather than left to be
> inferred: the whole **UI band** at 220 (WP-20's realtime projection). The **buttons** on
> `task.approval.requested` were the second until WP-43, which opened the Socket Mode connection the
> inbound half needed: the same `notify.chat` handler now serves that type too (class `approval`),
> posting Approve / Request changes when the binding can receive a click and text naming the task
> page when it cannot, and a click is decided by the Approval aggregate rather than appended. An **organisation**-scoped budget cannot be notified at all — a chat binding
> belongs to a project and that payload carries no `project_id` — which `decideNotification` says at
> the line.

> **The human-time projector at priority 230 exists, since WP-29** (`human-time/projector.ts`,
> product/19 §16). It is a **second** consumer of four types this column already marks consumed —
> `mr.review.comment`, `mr.merged`, `task.question.answered` and `task.approval.decided` — plus
> `run.steered`, which had none, and whose row below now names it — and, since WP-60, `mr.approved`,
> whose only consumer it is.
>
> **One of the three review anchors has no event in this catalogue, and that is the projector's
> stated residual.** product/19 §16 starts the review window at *"the first human MR activity
> (comment, approval, review start)"*. Until WP-60 there was **no `mr.approved`** type either, so a
> reviewer who approved a merge request without writing a comment contributed **zero minutes**;
> since WP-60 the approval is an event (PROGRESS backlog 90) and the projector folds it like a
> comment. There is still **no review-requested type**, and a *withdrawn* approval is not read.
> Under-counting is the honest direction: the alternative is to guess minutes for an event the
> platform never saw. `mr.updated` is **not** read by the projector, and deliberately — it carries no
> author at all, so it could attribute a minute to nobody, and it fires for the platform's own
> pushes; its consumer since WP-60 is the pipeline, for the head sha (row below).

| Event | Producer | Payload (key fields) | Core consumers (priority) |
|---|---|---|---|
| `ticket.matched` | task-management adapter | ticket ref, rule, priority, type, epic, links | Intake (10) |
| `ticket.created` | task-management adapter | ticket ref, issue type | Ticket readiness linter (10, WP-25), bug trace (120, WP-61 — the job decides whether the type is a bug) |
| `ticket.updated` | task-management adapter (WP-60; emitted **beside** `ticket.matched`/`ticket.status.changed`, never instead) | ticket ref, the provider's `updated_at`, the changed field names (bounded, `truncated`), actor | Snapshot freshness (10, `pipeline.ticket.signal` — Q61 (b); since WP-145 it reaches a task by the ticket's stable id first and by the key only for a task with none, and moves a live task whose id it carries under another key to that key, appending `task.ticket.rekeyed`); bug re-trace (120, `pipeline.bug.retrace`, WP-90 — a ticket whose defect trace is not `linked` is traced again, PROGRESS backlog 192); re-lint on edit is **not** built (it waits on a measurement of update frequency); the owner sync (120, `pipeline.owner.sync`, S-26.1 — wakes the `owner_sync` duty for the ticket's live task, which re-reads the ticket only while its snapshot is older than the newest signal, so a burst costs one read, and follows its assignee — and, since BACKLOG 1510, the recovery pass's `owner_backfill` row enqueues the same duty with `owner_backfill: true` for a live task with no stored assignee, which reads whatever the snapshot's freshness, so a task created before S-26.1 whose ticket never changes is read too — once on a definitive answer, at most three times across passes after transient failures, BACKLOG 1511); product/18:60's *"edited within 48 h"* is a statistics read over this event (WP-61, `lintEdits`), not a consumer; the human-return window (10, `pipeline.review.comment`, WP-178) — armed for a task at `qa` or `ready_for_merge` when the changed fields name the status, **or are empty or truncated**: a polled edit names no field, and on a binding that only polls it is the one signal a ticket comment or a status move produces |
| `ticket.comment.added` | adapter | ticket, comment id, author identity, text | The human-return window (10, `pipeline.review.comment`, WP-178): arms it for a task at `qa` or `ready_for_merge`, unless the comment opens with a platform marker; Question answering (20), Feedback intake (30) |
| `ticket.status.changed` | adapter (Jira's webhook since WP-60; declared unconsumed until WP-178) | ticket, from, to, actor | The human-return window (10, `pipeline.review.comment`, BD-031, since WP-178): it arms the window only for a task at `qa` or `ready_for_merge`, and the window decides between return and pass — a pass needs a recorded change whose `from` is the `qa` slot (`leftQa`, WP-178 criterion (14)); at an agent stage the event is logged and nothing else; since S-28.5 the reverse sync (120, `pipeline.ticket.status.recheck`, M28 ruling 4, TD-029 amendment B) enqueues the `pipeline.outbound` duty `ticket_status_recheck` for the ticket's live task — also on a `ticket.updated` that may name the status — which re-reads the ticket and, by `ticketStatusStopDecision`, cancels a queued task (`ticket_closed_in_tracker` / `ticket_taken_by_person`) or stops a working one into `needs_human` with a brief naming who moved it and when — and since S-28.14 (M28 ruling 4b), under `on_ticket_closed: cancel` (the default), **cancels** every live task whose ticket is closed, `needs_human` included, through the person's cancel steps (`pipeline/task-cancel.ts`), its `task.cancelled` outcome a sentence naming the ticket, the status and an open merge request, which is never touched; never at `qa`/`ready_for_merge`/`merged_gate` or after the merge, never for a status the platform writes (a slot, `returned`, a `status_mapping` target when no slot is mapped) |
| `ticket.claimed` | the claim (`ensureTicketClaim`, WP-177) | task, ticket, the binding's own account id, `in_progress` written or not, `shadow`, and `held_by: 'member'` when a linked member holds the ticket and nothing was assigned (S-26.2), or `held_by: 'platform_owner'` when somebody else holds it on a task a person on the platform owns and nothing was assigned (a take) | — (the record is the row, `tasks.ticket_claim`; `GET /api/tasks/:id` publishes it from WP-181, criterion 6, and not before) |
| `ticket.claim.refused` | the claim | task, ticket, reason (`ticket_assigned_elsewhere` \| `ticket_claim_failed` \| `ticket_not_startable` \| `ticket_closed_in_tracker` — the last two since S-28.4: the pre-read found the ticket moved to a status work does not start from, or to a finished one), the assignee's identity when known | — (the escalation it causes is `task.escalated`) |
| `ticket.released` | the `ticket_release` duty (WP-177) | task, ticket, unassigned or not, `pick_up_from` written or not, cause (`cancelled` \| `rework` \| `stopped`, the last when the task stopped between the claim's assign and its record) | — |
| `ticket.intake.skipped` | intake (`runIntakeCheck`, WP-177) | project, ticket, reason (`assigned` \| `status_not_startable` since S-28.4), and for the second the tracker's `status` name (redacted, ≤ 255) | — (audit only) |
| `task.human_return` | the human-return window (WP-178) | task, stage left (`qa` \| `ready_for_merge`), forms (`status` \| `mr_diff` \| `mr_note` \| `ticket_comment`), counts, the status when one returned it | — (the return itself is `task.stage.returned`) |
| `task.created` | Intake | task, template, mode, estimate | Workpad (110), Slack notify (210), UI (220) |
| `task.queued` / `task.dequeued` | Scheduler | task, reason (wip) | UI |
| `task.stage.entered` | Pipeline | task, stage, attempt — a new attempt, except for a resume of a **paused attempt that never had a run**, which re-enters it with the attempt unchanged (S-28.1, M28 ruling 4: attempt numbers grow only when something ran; `resumePausedAttempt`) | Stage executor (10), the human-return window's fifth armer for `qa` and `ready_for_merge` (10, `pipeline.review.comment`, WP-179), WIP scheduler (30, S-25.21 — only at `ready_for_merge` and `merged_gate`, the entries that leave the active set), status mapping (110), workpad (120), personal notification (220, `notify.personal` — `qa_waiting` at `qa`, `ready_to_merge` at `ready_for_merge` where a person merges; S-31.5) |
| `task.stage.completed` | Stage executor | task, stage, artifact ids, verdict | Pipeline transition (10), the review conversation's three duties on a `ReviewVerdict` or `ImplementationNotes` (120, `pipeline.review.conversation`, WP-179, TD-029 decision 10), custom stages (300+) |
| `task.stage.returned` | Pipeline | task, from, to, reason, feedback ref, iteration | Stage executor (10), workpad (120), Slack (210) |
| `task.question.asked` | Stage executor | question | Ticket comment (110), Slack (210), UI inbox (220), personal notification (220, `notify.personal`, S-31.5), timer (15 — the expiry and, since WP-84, the reminder) |
| `task.question.answered` | Question | question, answer, author, channel | Pipeline resume (10), other channels update (110) |
| `task.question.expired` | Timer | question | Escalation (10) |
| `task.approval.requested` / `.decided` | Pipeline / Approval (`.decided` with `expired` only from an earlier build's timer — none since S-27.1) | approval | Slack buttons (210), personal notification (220, `.requested` — `notify.personal`, S-31.5), pipeline (10), timer (15, `.requested` — WP-56; only the first reminder since S-27.1); `.decided` also edits the posted message to remove its buttons (210, `approval_settled` duty — WP-65) |
| `task.escalated` | Pipeline | task, reason, blocker brief | Ticket (110), Slack (210), personal notification (220, `notify.personal`, S-31.5) |
| `task.paused` / `task.resumed` | Budget/Human | task, reason — and, for a `budget` pause, `budget_scope` (WP-131: which cap — `task`, `organization`, `project`, `shadow`, `maintenance`, `bootstrap` or `run`; optional, so an earlier pause parses and names none) and `budget_figures` (S-28.1, M28 ruling 1: `stage`, `spent_usd`, `held_usd`, `held_runs` (how many runs nobody measured are in it), `reserve_usd` — the run budget that did not fit, a ceiling and never spend — `cap_usd` and `required_cap_usd` = spent + held + reserve, the smallest cap that admits the run; for a `budgets` row or a feature cap `held_usd` also counts what live runs have committed; optional and absent for a `run` pause, whose figures the platform does not know) | UI, workpad; `.resumed` also performs a deferred dependency-gate ending (120, WP-67) — and a lost wake-up of that handler is recovered by the `deferred_dependency` row of the recovery pass (WP-84, backlog 240), keyed on the newest `task.resumed` |
| `task.taken_over` / `task.handed_back` | Human | task, branch, session, stage; `task.taken_over` also the interrupted run (nullable — none was live; absent on an event before WP-73) | Workspace export (10), ticket (110), timer (15, `.taken_over` — WP-56) |
| `task.cancelled` / `task.completed` | Pipeline | task, outcome, totals — `totals.cost_usd` sums the runs that **have** a figure, and `totals.unmeasured_runs` (WP-131, optional so an earlier event parses) counts the ones it therefore excludes; `is_estimate` is set only when a run was **priced** by the platform | Ticket transition (110), Slack (210), stats (230) |
| `task.review.observed` | Review-only (WP-24) | task, mr, head sha reviewed and now, threads posted/resolved/accepted/dismissed/unresolved | stats (230) |
| `task.lint.posted` | Ticket readiness linter (WP-25) | task, ticket, score, missing elements, questions posted, the ticket's `updated_at` | stats (230) |
| `task.rebase.checked` | Rebase gate (WP-26) | task, mr, conflicts, attempt, outcome (`clean`/`resolved`/`conflicted`/`exhausted`) | stats (230) |
| `task.conflict.warned` | Rebase gate (WP-26); since WP-59 appended on **both** tasks' streams when the gate finds an overlap (PROGRESS backlog 65) | task, mr, the other task and its ticket key, overlapping paths, how many, whether the comparison was cut | stats (230) |
| `task.owner.changed` | the owner decisions (`owner-sync.ts`, S-26.1, TD-031's 2026-11-06 amendment item 1), on the **task** stream in the transaction that wrote `tasks.owner_user_id` through `saveOwner`: intake's sync (in the insert's transaction), a stage's re-read, the claim's pre-read (S-26.2) and the `owner_sync` duty, the owner backfill's included (`via: tracker_sync`; a backfill's event names no cause, `cause_event_id: null`), `POST /api/tasks/:id/owner` (`command`, the person as actor), a link adopting the owner (`link`, S-26.6's hook) and a pick (`pick`, S-26.4: *take this one* of an unassigned stage offer, in the run claim's own transaction after the offer and the run are locked — the one lock order — with the picker as actor; `decidePickOwner` refuses another person's task, which rolls the claim back); since TD-031's 2026-11-26 amendment also a **manual Start's starter** (`command`, the starter as actor: intake's sync in the insert's transaction, before the first offer, decides `decideStarterOwner` over what the tracker read would write — since the second 2026-11-26 amendment **the starter always wins**, whoever the tracker shows, when they may own, folded with the sync into one write and one event; intake never skips a manual start as `assigned`; the intake job learns the starter from `ticket.matched`'s `rule: 'manual'` and `user` actor, carried as the duty's `starter_user_id`, and `pipeline.intake.reconcile` re-emits a lost Start with that actor, BACKLOG 1660) and a **worker's automatic claim** of a stage offer whose task has no owner (`claim` since the second 2026-11-26 amendment, `pick` before it; the worker's person as actor, `decideClaimOwner` in the claim's transaction: as a pick, but another person's task is claimed with its owner kept, never refused; no `human_actions` row, because it is the machine's policy rather than a person's act; an ask and the server claimant assign nothing) | task, `owner_user_id` and `previous_owner_user_id` (either `null`), `source` (`tracker` \| `platform`), `via`, and since S-26.3 `owner_changed_at` (the instant the same write stored; optional, absent on an event written before it); a read that only replaces an unmapped assignee changes no owner and records nothing | Owner write-back (120, `pipeline.ticket.owner_assign`, S-26.3, TD-031's amendment item 4): a `source: platform` change naming somebody by a person's act (`via` `command` or `pick`, never `claim`), on a binding that does not set `lifecycle.assign_owner: false` (default on since TD-031's second 2026-11-26 amendment), enqueues the `pipeline.outbound` duty `ticket_owner_assign`, which re-validates the owner and `owner_changed_at` on fire, presets `ticket_assignee` to the owner's `person` identity, calls `assignTo` through the executor (`would_have` in shadow mode) and puts the previous value back on a refusal; a release, a tracker sync, an owner with no identity for the provider and a switched-off binding call nothing |
| `task.ticket.rekeyed` | `pipeline.ticket.signal` (WP-145, PROGRESS backlog 437), on the **task** stream, system actor, in the handler's transaction after `rekeyTicket` | task, the ticket ref it holds now, the key and URL it held before; the branch (`agentic/<old key>`) and the merge request keep the old key | — (an audit record; nothing reacts to it) |
| `task.mr.measured` | Merge measure duty (WP-61), on the **project** stream, after a merge request the platform made merged | task, mr, the provider's diff stats from `getMergeRequestDiffStats` — `null` when it answered none, never zeros, and never the merge event's own field (GitLab sends `null` there) | — (read at request time by the statistics query, first measurement per cause `mr.merged`, so a redelivered job counts once). Since WP-90 a lost project-stream sequence race is retried in the duty with the provider's answer held, never a second read (PROGRESS backlog 193) |
| `task.merge.attempted` | `platform_merge` duty (S-28.15, TD-038 decision 6), on the **project** stream, system actor, in the transaction that writes its `task_merges` row — once per task and reviewed head | task, mr, the head the merge was pinned to, `outcome` (`merged` \| `refused` \| `failed`), the port's status word, the merge commit, `plan_decision` (`approved_by_person` \| `approved_by_platform` \| `not_required`) and its approval row | Notify (210): a merge as `task_completed`, a refusal or a failure as `escalation`, once (the notify duty's idempotency on the cause). It moves nothing — the task leaves `ready_for_merge` only through `mr.merged` (webhook, poll, or the recovery pass's record of a lost one) |
| `ticket.bug.traced` | Bug trace duty (WP-61), on the **project** stream, for a ticket whose issue type the project routes to the `bug` template — and since WP-90 again on a `ticket.updated` for a ticket whose trace is `no_link`/`unreadable` (PROGRESS backlog 192) | ticket, the `ticket.created` instant, outcome (`linked`/`no_link`/`unreadable`), how the merge request was found (`ticket_link` only — never a title scan, never adjacency), the merge request and the platform task owning it | Bug re-trace (120 on `ticket.updated`, reads it through `PipelineStore.bugTraces`); read at request time by the statistics query's defect escape — the ticket's latest trace, `linked` final — which joins it to the deliveries (Q87) |
| `run.created` | The run's creating job (`stage.execute` or `task.ask`), on the **run** stream, in the transaction that writes the run's row (status `created`, persisted) and its offer — since WP-275b no longer the `created → starting` transition, which is the claim's | run, task, stage, role, mode, attempt, run key | UI (220) |
| `run.started` | The process holding the claim, in the transaction that writes the CLI spawn marker (`starting → running`, `runs.started_at`), fenced on the claim — since WP-275b; a run that ends before it has none | run, model, effort, prompt version, context pack | UI (220) |
| `run.offered` | The run's creating job (`stage.execute` or `task.ask`, WP-274, TD-031 decision 1), on the **run** stream, in the run's creation transaction, after `run.created` | run, offer, kind (`stage` \| `ask`), stage (`null` for an ask), attempt (`runOfferedEvent`) | — (an audit record: a claimant learns of an open offer from the `run_offers` row, never from this event) |
| `run.claimed` | The one claim (`claimRunOffer`, WP-274, TD-031 decision 2), on the **run** stream, in the claim's transaction — the run's `created → starting` since WP-275b — before `run.started`; a remote worker's **automatic** claim is narrowed by its claim scope and, since S-26.4, its claim policy (`workerPolicyTakesSql`: the offer's task owned by the worker's user, or unassigned, read live), and a pick of an unassigned stage offer appends `task.owner.changed` (`via: pick`) in the same transaction | run, offer, claimant kind (`server` \| `worker`), worker (`null` for the server's runner; a remote worker's claim names it since WP-281), the epoch the claim holds (`runClaimedEvent`) | Since S-28.1 (M28 ruling 6): the merge request's draft state (`pipeline/merge-request-ready.ts`, priority 120) — the claim of a run of an agent stage after Ready puts the merge request back to draft (`mr_draft`): on the run **admitted** at the offer and at the claim's re-check (whose refusal rolls the claim back), never on the stage's entry |
| `run.offer.withdrawn` | A transition that left the stage entry while its offer was still `open` (WP-276, TD-031 decision 3, `pipeline/offer-withdrawal.ts`), on the **run** stream, in the transition's own transaction — followed by the run's `run.finished` (`cancelled`, `created → cancelled`, at the measured zero); a claimed offer is never withdrawn (a `cancel` run command is recorded instead) | run, offer, the reason (platform text) (`runOfferWithdrawnEvent`) | — (an audit record) |
| `run.offer.released` | A claim handed back **unspent** before the run's CLI spawn marker (WP-281, TD-031 decision 6 and its 2026-11-04 amendment §4, `pipeline/remote-runs.ts`): a remote worker's `release` — the claimant's own act; a credential the core could not mint after a claim settles the run `not_started` instead (TD-031's 2026-11-05 amendment) — on the **run** stream, in the release's transaction, after `run.claimed`; the run is `starting → created`, the offer `claimed → open` at the same epoch, nothing is charged | run, offer, worker (`null` for none), the released claim's epoch, the reason (`usage_limited` \| `image_missing` \| `provision_failed` \| `shutdown`) (`runOfferReleasedEvent`) | — (an audit record) |
| `run.finished` / `run.failed` | Runner | run, status, usage, cost, exit reason — `cost` is **`null` when nothing measured the run**: a stop (a human's, a stall, the wall clock) whose interrupted turn sent no `result` inside the interrupt grace, and a crash with no `result`, is **unmeasured, not zero**, and a `run.failed` then carries no usage either. Nullish on both events since WP-119 (PROGRESS backlog 334), so a `run.finished` appended before it, whose `cost` is always an object, replays unchanged; the ledger writes no row for a `null`. **`run.failed.start_failure`** (nullish, PROGRESS backlog 453) is present exactly when the run never started: the platform's diagnosis beside the launcher's redacted, bounded words, untrusted — the object `runs.exit_detail` holds (technical/03); `error` stays closed vocabulary; **`run.finished.start_failure`** (nullish, WP-154 (b′), PROGRESS backlog 502) is the same object for a run **stopped before its CLI spawn marker** — a person's cancel, ended in place or applied by the holder — with platform text naming who stopped it and the step it had reached, never a `workspace_failed` word, while `status` stays `cancelled` (its `attempt` is `1` when the cancel ended the run in place, because no process held the run to know the count, so it is not then a count of earlier start attempts); a hand-back at shutdown before the marker carries it on `run.failed`; a `run.finished` appended before it replays unchanged; **`saved_work`** (nullish, PROGRESS backlog 467, on both) is present when the run's workspace was asked to save its unfinished work — `{branch, commit_sha, pushed}`, the object `runs.saved_work` holds | Cost ledger (10), stage executor (20), UI |
| `run.steered` | Human | run, message, author | Runner (10), human time (230, WP-29) |
| `artifact.created` | Stage executor | artifact | Workpad (120), UI |
| `workspace.provisioned` / `.destroyed` / `.exported` | Workspace manager | workspace | UI |
| `mr.opened` / `mr.updated` / `mr.merged` / `mr.closed` | git adapter | mr ref, actor, draft, head sha, diff stats | Pipeline (10; on `updated`, since WP-60, the recorded head follows a push the platform did not make, **forward only** by the provider's `updated_at`, which `mr.updated` alone carries — PROGRESS backlog 182; what bounds the ordering residual is that the CI gate does not read the recorded head at all but asks the provider for the live one, on its poll and in `ci_settle`), review-only (10 on `opened`, 120 on `merged`/`closed`, WP-24), merge measure (120 on `merged`, WP-61), resolve on merge (120 on `merged`, a bug task only, WP-111 — enqueues the `resolve_on_merge` duty, which resolves the ticket's linked Sentry issues on a binding that sets `resolve_on_merge`), review-thread refresh (120 on `updated` carrying `blocking_threads_resolved`, WP-90 — GitLab's `changes.blocking_discussions_resolved`, sent only by a project that requires resolved threads; a count-only re-read, never the return decision, PROGRESS backlog 210), stats (230) |
| `mr.approved` | git adapter (WP-60; GitLab's `approval` action only) | mr ref, approver identity, the provider's instant (`null` before GitLab 18.10) | Human time (230, the review window's *"approval"* anchor — PROGRESS backlog 90) |
| `mr.review.comment` | git adapter | mr, thread id, author identity, text, resolved | Batching/debounce (10) — the human-return window, at `qa` or `ready_for_merge` since WP-178, whatever the note's `resolvable`, feedback intake (30), review-thread refresh (120 on `resolved: true`, WP-90 — the count only), human time (230, WP-29) |
| `ci.pipeline.finished` | git adapter | mr, head sha, status, failed jobs, log refs, coverage | CI gate (10 decides, and since WP-60 review round 2 the `ci_settle` duty settles **only** a pipeline that ran on the merge request's live head, read from the provider outside the transaction), flaky detector (15) |
| `ci.pipeline.held` | git adapter (S-27.2, TD-036 decision 6; GitLab maps a Pipeline Hook whose status is `manual`, its UI's *blocked*) | project, mr, head sha, pipeline id — its **own** payload, no status and no failed jobs, so `ci.pipeline.finished` stays terminal (`terminalCiStatus` still excludes `manual`) | CI gate (10 decides; the `ci_settle` duty does not judge from the event but re-reads the live head's **latest** pipeline and asks the manual-job rule, `ci-manual-jobs.ts`, settling a pass or a failure and leaving a wait to the gate's poll) |
| `default_branch.moved` | git adapter | project, new head | Rebase gate (10), KB index (40) |
| `budget.threshold.reached` / `budget.exhausted` / `budget.reset` | Budget projection | scope, window, pct | Scheduler (10), Slack (210, WP-32 — `reset` excepted: a window rolling over is not news; an **organisation** window, which has no project, goes to the organisation's own chat account's channel since WP-65 — the flagged one, `notifications.organisation_default`, when there are several, and inside the organisation's quiet hours a threshold waits for the organisation's digest while an exhaustion does not, since WP-93) |
| `feedback.received` | Feedback | feedback | Feedback projection (250, M32 S-32.2, TD-041: the `feedback` table the maintainers' Inbox reads); the Feedback intake agent (30) is not built (BACKLOG 1696) |
| `knowledge.proposal.created` / `.applied` / `.rejected` | Librarian / Human | proposal | Index rebuild (40), UI |
| `knowledge.index.rebuilt` | Indexer | project, commit | — |
| `readiness.evaluated` | Discovery (the `onboarding.discovery` recorder) / the post-merge re-check (WP-64) — one per recorded `readiness_evaluations` row, in that row's transaction, since WP-73 (PROGRESS backlog 228; `source` is `discovery`, `rediscovery` — a maintainer's re-evaluate, WP-94 — or `recheck`) | project, level, criteria (`{id, passed, evidence, not_checked?}` — `not_checked` since BD-026's 2026-10-06 amendment), source | Policy suggestions (20), UI — **neither built**, so it is declared `unconsumed` |
| `config.changed` | Settings / repo sync — **since S-25.21 its one producer** is a raised WIP limit: `PUT /api/projects/:id/config` (scope `project`) and `PATCH /api/org` (scope `org`, one per project whose limit in force rose), on the **project** stream after the write commits (`pipeline/wip-raised.ts`); the diff names the raised `pipeline.wip.*` keys, in force before and after | project, scope, diff (secrets redacted), actor | WIP scheduler (30, S-25.21 — the place the raise opened starts a queued task); audit (0) and effective config rebuild (10) are not built |
| `integration.action.performed` / `.failed` | adapters | integration, action, payload (redacted), result | Audit (0), health (20) |
| `shadow.report.created` | Shadow report duty (WP-34) | task, artifact ref | Batch completion (40), UI |

**Amendment (WP-26): the conflict warning is a consumer of `task.stage.entered`, not of `default_branch.moved`.** This table listed *"conflict warning (20)"* against the default branch moving, which is one of the two moments product/04 S6b names and not the other: a warning is also owed *before Ready*, when two open merge requests touch the same files and nothing has moved. Both moments are the same stage entry — `ready_for_merge`'s `on` list sends a moved default branch back to `rebase_gate`, so the gate is entered in both cases — so `pipeline.conflict.warning` listens to `task.stage.entered` and filters on the gate (priority 120, the integrations band, because it tells the outside world about a transition the core band has decided). The row above now names the consumer this build actually registers for that event. The KB indexer (WP-18a) is the other one.

Custom project stages (product/04) register handlers on `task.stage.completed` for a predecessor and emit `task.stage.entered` for themselves; the platform validates the template graph at load.

## Sagas (long-running application processes)

- **PipelineSaga** (one per task): owns the task state machine, listens to stage/gate/question/approval/MR/CI events, applies templates and policies, starts runs, enforces iteration limits and budgets. Implemented as a durable workflow (TD in 04/01).
- **QuestionSaga**: reminders, expiry, escalation.
- **ReviewCommentBatcher**: debounces `mr.review.comment` for 2 minutes per MR then emits one `task.stage.returned`.
- **BudgetProjector**: folds cost entries into budget spent; emits threshold events.
- **KnowledgeSaga**: retro → proposals → Librarian → apply policy → index rebuild.
- **ShadowSaga**: like PipelineSaga, plus a comparison step. Nothing is replaced: outbound actions go through the same `IntegrationActionExecutor` as a normal task, and its shadow guard refuses every *mutating* one — the task's `mode` is a required, zod-parsed field on a mutating request, and a shadow task's write is recorded `would_have` without reaching the provider (technical/06 § "Outbound: actions"). Reads are performed normally, because a shadow task needs its context.
- **MaintenanceScheduler**: creates chore tasks on schedule within budget. **Built at WP-36** as a daily cron (`maintenance.schedule`, `exclusive`) rather than as an event-driven saga — there is no event to react to — walking the projects and creating one ordinary `chore` task per due chore type per period (`packages/application/src/maintenance/scheduler.ts`). **Since WP-94 (Q100 per its recommendation) the dial's level binds it:** a project whose autonomy level in force is Observe gets no chore (a named `info` line; the maintenance card says *paused at Observe*; **since WP-113, Q111 (c)**, one digest line on the pass the pause begins and one on the pass it ends — the pass compares its blocker with the one it recorded last, `projects.maintenance_last_blocker`, and says nothing on the days between), and at the other three positions a chore still carries no frozen dial. Three of product/18:31's five chore types are **refused by name** on this build (`flaky`, `docs`, `lint`) and the reason per type is `MAINTENANCE_CHORES` in the domain ring; the *"within budget"* half is `features.maintenance.budget_usd`, enforced at every chore run's admission by the stage executor against `cost_entries` **and against the chore runs the ledger has not recorded yet**, in the mechanism WP-34 built for shadow mode (the ledger writes from a handler that commits after the run's own transaction, so a cap read from its rows alone admits one run per dispatcher lag — measured, and stated at `packages/application/src/cost/pending.ts`).

## Jobs, and what a job that spent its retries does (WP-124)

Every job queue is declared once, in `JOB_QUEUE_DEFINITIONS` (`packages/application/src/ports/job-queues.ts`,
WP-86), and every one declares **what its exhaustion does** in `JOB_EXHAUSTION`
(`packages/application/src/ports/job-exhaustion.ts`) — TD-004's M7 amendment, built at WP-124 (PROGRESS
backlog 366). The table is held to the registered set by `job-exhaustion.test.ts`, and the
administrator's failed-jobs list (`GET /api/org/failed-jobs`, Settings) publishes each row's shape beside
the job. There is no re-queue from that list in 0.1.

| shape | what happens when the job spends its retries | queues |
|---|---|---|
| **recovery row** | a row of `recovery/stranded.ts`'s table finds the lost effect by its database trace, re-enqueues it once under a mark, then makes it visible (BD-034's follow-ups: `stranded_stage` re-plans an owed re-plan once per ended run, and re-enqueues a stage whose job keeps failing for a transient reason once per failed job, backing off, up to eight) | `deadline.sweep`, `task.ask`, `knowledge.proposals`, `bootstrap.history`, **`knowledge.apply`** (`knowledge_apply`: the proposal reads `apply_failed`), **`onboarding.discovery`** (`discovery_record`: the discovery task escalates with a brief) |
| **bound and escalate** | the job carries a task a person waits on; its **last** try escalates the task with a brief (since BD-034's follow-ups the last of 25 tries over about five hours on `pipeline.outbound` and `mr.comment.debounce` — a provider's refusal, `IntegrationError.retryable` false, escalates at the third try and ends the job; TD-004's 2026-11-26 amendment) (or, for a task already `done`, tells its people by an escalation notification — Q113) before the throw ends the job (`pipeline/job-escalation.ts`). A last try that **expires** never throws — pg-boss fails it from the worker's own timer or from the supervisor (measured at WP-156, backlog 421) — so the `expired_job` row of `recovery/stranded.ts`'s table escalates its task instead, once per job id (`expired_job_escalations`, migration 0087), and never re-enqueues it. Every such queue declares its `expireInSeconds` | `stage.execute` (the archetype: its own start bound, then `stranded_stage`; its expiry is the `run_lease` and `stranded_stage` rows'), **`mr.comment.debounce`** |
| **notification-shaped** | listed only: the next transition or tick re-derives the effect, or what is lost is a notification (rule 20) | `pipeline.intake.reconcile`, `ticket.poll`, `mr.poll`, `knowledge.index`, `knowledge.hygiene`, `notify.digest`, `maintenance.schedule`, `price.list.maintain`, `db.partitions.maintain` |
| **per duty** | `pipeline.outbound` carries forty-three duties of all three shapes (since S-28.15's `platform_merge`, which bounds itself — the queue's tries, the last recording `failed` and telling the people — and is declared notification-shaped; S-28.13's notification-shaped `ready_merge_check`, after S-28.5's `ticket_status_recheck`, S-26.3's `ticket_owner_assign` and S-26.1's `owner_sync`; WP-179's `review_findings_post`, `conversation_replies` and `review_threads_resolve` are notification-shaped too), declared one by one in `OUTBOUND_DUTY_EXHAUSTION` | recovery rows: `intake_check`, `notify`, `notify_organisation`, `close_superseded_mr`, `revoke_run_credential`, `dependency_gate_resume`; bound and escalate: `review_only_post`, `ticket_lint_post`, `spike_report`, `breakdown_create`, `dependency_gate`, `ready_head_check`, `mr_pipeline`, `mr_ready` (backlog 486; `mr_draft` is notification-shaped); notification-shaped: the rest, among them `workpad` and `status` |

`pipeline.outbound` polls at its own **0.5 s** (`PIPELINE_OUTBOUND_POLLING_INTERVAL_SECONDS`, WP-124,
PROGRESS backlog 392); every other queue keeps `APP_JOBS_POLL_INTERVAL_SECONDS`. A worker takes one job
per fetch (`batchSize: 1`) and pg-boss's burst trigger is not used: its ready-count cache refreshes on
a 60-second cadence, measured too late to matter for a burst that drains in under two minutes.

## Invariants (enforced in domain)

- A task has at most one active run at a time.
- Iteration counters never exceed their limits without an `task.escalated` event.
- No run starts when any applicable budget is exhausted; running runs are never killed by org/project budgets (BD-010).
- Shadow tasks never produce `integration.action.performed` for mutating actions — **with one declared exception since WP-76** (Q98 (a), TD-028 decision 7 as superseded): a `read`-scoped git credential mint, which a shadow run needs to fetch a private repository, and a git credential revoke of any scope (revoking only removes access). The carve-out is declared on the request, carries no idempotency key, and is checked in every mode: declared on any other action, or on a mint of any other scope, it is refused.
- Only events from verified identities can trigger `question.answered`, `approval.decided`, `task.stage.returned` by human, `feedback.received` (BD-022).
- Artifacts are versioned; a stage re-run creates a new version, never overwrites.
