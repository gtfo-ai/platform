# 04 — The pipeline

The **pipeline** is the flow a task goes through from "picked up" to "merged and learned from". It is modelled after how a good engineering team works, not after how an LLM loop works. Every stage is an **agent with a role**, a **deterministic gate**, or a **human step**.

Decisions: [BD-005 stage set](../decisions/business/BD-005-pipeline-stages.md), [BD-006 human checkpoints](../decisions/business/BD-006-human-checkpoints.md), [BD-007 human merges](../decisions/business/BD-007-human-merges.md), [BD-008 bounded loops](../decisions/business/BD-008-bounded-loops-and-escalation.md).

## Vocabulary

- **Task** — one unit of work, 1:1 with a ticket in the task-management integration. Has a *pipeline instance*, a state, artifacts, runs, cost.
- **Pipeline template** — an ordered, branching set of stages. Defaults: `feature`, `bug`, `chore`, `spike`. Selected at intake by rule or by the Triager.
- **Stage** — a step. Kinds: `agent` (a Claude run with a role), `gate` (deterministic check, e.g. CI result), `human` (waits for a person), `system` (side effects like transitions).
- **Run** — one execution of an agent stage. A stage can have many runs (retries, returns). Runs are what carry prompts, model, cost, transcript.
- **Artifact** — a structured output of a stage stored on the task (Refined Spec, Plan, Root Cause, Review Verdict, MR reference, Retro report). Artifacts are markdown + structured JSON (schema per artifact type).
- **Return** — a transition backwards with a reason and structured feedback. Returns are normal.
- **Question** — a stage's request for human input. Pauses the task until answered (or timed out → escalation).
- **Escalation** — the task is parked in `Needs human` with a reason; no agent runs until a human acts. Every escalation and question carries a **blocker brief**: what is missing, why it blocks, the exact human action needed (research/01: Symphony, no_human).
  *Amended 2026-10-06 (PROGRESS backlog 483).* The human who acts may **retry** the stage the task stopped at, **resume** it, or send it **back to an earlier stage** — *Return to stage* with a note, or *Rework* with instructions — under the same rules as from a running task: a stage the task has already run, at or before the one it stopped at; one human round spent (BD-008); the note handed to that stage, redacted. The person handling an escalation is the one who knows which earlier stage should run again (found on the first local test: a task escalated at the CI gate because its developer stage opened no merge request could not be sent back to implementation). A merged task is not sent back.
- **Workpad** — the single sticky comment on the ticket (and MR) that the platform edits in place with state, checklist, cost and links (BD-023).

## Default stages (feature template)

```
Intake ─► Refinement ─► Architecture ─► Implementation ─► CI gate ─► Code review ─► Business review ─► Ready for merge (human) ─► Merged gate ─► Retrospective ─► Done
              │ ▲            │  ▲             ▲   │              │ ▲               │                          │
              │ └─questions─┘  └── return ────┘   └── fix ───────┘ └──── return ───┘                          │
              └──── reject / needs human ──────────────────────────────────────────────── human MR comments ──┘
```

### S0 — Intake (system + optional cheap agent: *Triager*)
- **Trigger:** task-management event (label added, status changed, epic membership, JQL match on poll) or manual "Start" in UI.
- **Does:** checks project WIP limits (max parallel, max in pipeline — BD-010), skips tickets blocked by open tickets (issue links, BD-030), creates the Task, classifies it (`feature | bug | chore | spike`) using the ticket type mapping first and, if ambiguous, a Haiku call; selects the pipeline template; posts the "picked up" comment; transitions the ticket status.
- **Outputs:** Task created, `task.intake.completed` event.
- **Never:** reads the codebase deeply or spends more than cents.

### S1 — Refinement (*Product Manager*)
- **Inputs:** ticket (title, description, comments, attachments text, linked issues), the parent epic description and short summaries of sibling tickets (BD-030), business knowledge base (product overview, glossary, business rules, roadmap), recent related tasks, and the **cost estimate** from project history by size (product/18) written into the workpad; above the project's approval threshold the task waits for budget approval.
- **Does:** rewrites the ticket into a **Refined Specification**: goal, user value, in scope, out of scope, acceptance criteria (Given/When/Then), non-functional requirements, dependencies, size (S/M/L/XL), *business drift* assessment against the documented product direction (label only, never blocks — BD-005), and **open questions**.
- **Gate:** *Definition of Ready.* If there are blocking questions → post them, set `Waiting for answers`, wait. Unanswered after 1 working day (configurable) → reminder, then `Needs human`. Non-blocking assumptions are stated explicitly and proceed.
- **Returns:** can *reject* (duplicate, already done, not actionable, out of product scope) → `Needs human` with reason.
- **Validation section:** the spec must contain *runnable* validation (commands, test names, or manual steps) for each acceptance criterion; downstream stages treat it as a contract (research/01: Symphony, Backlog.md). If the ticket author wrote a "Test plan"/"Validation" section, it is copied verbatim and is non-negotiable.
- **Why high demands here:** every downstream stage is cheaper when the spec is precise; underspecified tickets are the #1 upstream cause of failure across every system studied (research/01). This is the stage where a bad ticket costs $0.50 instead of $30.

### S2 — Architecture (*Architect*)
- **Inputs:** Refined Spec, technical knowledge base (architecture overview, module map, conventions, ADRs, lessons), the codebase (read-only exploration), CI configuration.
- **Does:** produces an **Implementation Plan**: approach and alternatives considered, affected modules/files, data model and migration changes, API/contract changes, test plan, rollout/feature-flag notes, risks, estimated effort, *split proposal* if the task is too large for one MR.
- **Gate (policy per project):** auto-continue, or require human plan approval above a size threshold (default: require for L/XL — BD-006). **Probation mode** (default on for new projects): approval required for the first 5 tasks regardless of size until a maintainer ends probation. Approval via UI, Jira comment `approve plan`, or Slack button, by a mapped maintainer. **A rejected plan** goes back to Architecture as a new attempt that is given the maintainer's reason as its return feedback, and counts as an architecture revision (default limit 2, BD-008); past the limit the task goes to `Needs human` (BD-006's 2026-10-06 amendment). *Amended 2026-11-07 (BD-006).* **An approval waits until a person decides it**: it never expires. While it waits the task is *Waiting for approval* and a *Needs you* item, and the project's chat gets at most five reminders: half a question timeout after the request, then one per question timeout. Questions keep their timeout. *Amended 2026-11-10 (BD-006, TD-037).* A project may opt in to **risk-gated plan approval** (`policies.plan_approval_risk`): a plan whose only ask is the size policy, with the Architect's self-assessment low-risk and confident and the platform's own facts within limits, is approved by the platform — recorded as an approval decided by the platform, with its reasons. Probation and risk classes still ask.
- **Validation contract first:** the plan names, before any code exists, the checks that will prove each acceptance criterion (test files, commands, expected observations) — Factory's validator-wall result (36% → 90% parity) and Anthropic's harness guidance (research/01).
- **Optional planning critic:** a project policy can run a cheap, read-only critic pass on auto-approved plans (Jules reports −9.5% task failures). Off by default; on for probation mode.
- **Returns:** to Refinement when the spec is contradictory or infeasible; to `Needs human` for split decisions.
- **Never:** writes code.

### S3 — Implementation (*Developer*)
- **Inputs:** Refined Spec, Plan, technical KB, rules, review findings (on return), human MR comments (on return).
- **Does:** in an isolated workspace (branch `agentic/<KEY>-<slug>`, own checkout — technical detail in Round 2): implements the plan, writes/updates tests, runs the project's test/lint commands (from KB *how to run*), commits in logical steps with conventional messages, pushes, **opens a Draft MR early** and keeps its description updated (summary, plan link, checklist, deviations from plan, test evidence).
- **Outputs:** MR reference, *Implementation Notes* artifact (what was done, deviations, known gaps).
- **Self-check before handoff:** a short built-in checklist (tests pass locally, no debug leftovers, no secrets, description complete).
- **Scope-creep valve:** improvements discovered outside the scope are never implemented; the agent files a *separate* ticket (title, description, acceptance criteria, `related` link) via the platform tool and notes it in the workpad (research/01: Symphony).
- **Test integrity (BD-024):** existing tests and CI/lint config are modified only when the plan says so and why; otherwise the CI gate/reviewer blocks.
- **Dependency policy (BD-030):** adding a third-party dependency follows the project policy (`ask` by default → a question with license and maintenance status; `allow` for allow-listed packages; `block`).
- **Returns:** to Architecture when the plan proves wrong (with evidence) — max once per task by default.

### S4 — CI gate (gate)
- **Trigger:** git-provider event `pipeline finished` for the MR's head commit.
- **Pass:** continue. **Fail:** return to Implementation with the failing job's **error block only** (timestamps and progress noise stripped, head/tail truncated — research/01: Sweep, SWE-agent), counted as an iteration. Three identical failures in a row stop the loop early (convergence detection). The gate also runs the **tamper check** (diff touches protected tests/CI config without a plan entry → blocker) and, for bugs, the **reproduction gate** (regression test fails on base, passes on head) — BD-024. Flaky detection: if the same job passes on plain retry, mark `flaky` in the retro input.
- If the project has no CI, the gate is skipped and the local test run is the evidence (recorded in the Implementation Notes).
- *Amended 2026-11-07 (BD-024, TD-036).* **A manual job nobody started is not a check.** A pipeline whose only unfinished jobs are manual jobs passes when every job that ran is green, at least one ran, and no unstarted manual job is a test job (a job in stage `test`). An optional release step therefore never blocks, and a test is never skipped. A job still queued or running, including one queued behind the held job, keeps the gate waiting. `pipeline.ci.required_manual_jobs` overrides the default: `[]` passes every manual job, `all` waits for every one, and a list of names waits for exactly those. The task records and shows which manual jobs were not run. *Amended 2026-11-10 (TD-036).* A project may name manual jobs in `pipeline.ci.manual_jobs` as `run` (the platform starts it and waits for it, and it then counts even if optional), `wait` or `ignore`; `run` and `ignore` only from the project settings. An unlisted manual job is never started by the platform.
- **What the platform does today (WP-81), and where it stops short:** the return carries the failing job names **and** the failing jobs' logs — every failing job's since 2026-10-06 (PROGRESS backlog 485; up to five, each labelled with its job and given a share of one budget, the end of the log first; the first job's only until then) — redacted by the binding's redactor and every minted credential's shape (Q55 closed), inside the return feedback's data block. The **tamper check** runs as part of the gate's read: a modified, deleted or renamed-away existing test or CI/lint file that the plan did not declare, or that the code review did not confirm, fails the gate (additions are not flagged; on the shipped templates the confirmation is read by the rebase gate's settlement before Ready, so a task that edits an existing test pays one review round, not two — Q109 (b), WP-102). The **reproduction gate** and **flaky detection** are not implemented; timestamps and progress noise are not stripped from the excerpt. Since S-32.1 (TD-040) the gate also stops on a failure the Developer did not change: when it fails with exactly the signature its previous attempt returned with (same status, failing jobs and head commit) and an Implementation attempt completed in between, the task goes to *Needs human* at once (outcome `converged`), with TD-040's brief and the Developer's last stored summary (redacted, cut at 600 characters); no return is written and no `ci_fix` round is spent. Such a stop's row holds its reason rather than the failing job's log, so a person's return out of it has no gate failure to attach (BACKLOG 1698), and the task page words both `converged` CI stops alike, *CI failed the same way again* (telling them apart there is BACKLOG 1699).
- *Amended 2026-11-30 (TD-040, BD-034's amendment).* **A failure the Developer did not change stops the loop at once.** Suppose the gate fails with exactly the failure its previous attempt recorded: the same status, the same failing jobs and the same head commit. If an Implementation attempt finished in between, the task goes to *Needs human* at once instead of returning again. Another round can only re-read the same pipeline, so the cause is outside the branch, for example a permission the pipeline's identity lacks. The brief says so and quotes the Developer's last summary. A person's retry at the gate, a re-run that fails with different jobs and a new push never trigger it. The three-in-a-row rule above still applies.

### S5 — Code review (*Reviewer*)
- **Inputs:** diff, Plan, Refined Spec, technical KB, conventions/rules, security checklist. **Fresh context, different session, ideally different model family or at least different run** than the implementer (BD-005: independence of review).
- **Focus (default checklist):** correctness vs plan; security (input validation, authz, secrets, injection, unsafe deserialisation, dependency changes); clean architecture (layering, boundaries, coupling, naming); tests (coverage of acceptance criteria, meaningful assertions); error handling and logging; performance smells; migrations safety; conventions from KB; MR hygiene (size, description, commits).
- **Outputs:** **Review Verdict** artifact: `approve | request_changes` with findings (severity, file:line, explanation, suggested fix). Findings are posted as MR discussion threads (so a human can see and resolve them too).
- *Amended 2026-10-08 (BD-031; until then this sentence was not built — backlog 537).*
  - Each finding is a thread on the merge request, anchored to its file and line where the diff allows, and each review round adds one summary note.
  - On the fix run, the Developer replies on every thread it addressed. A person's note may mix three kinds of request:
    - a code change: the Developer does it;
    - a documentation-only change: the Developer does it;
    - an action only a person can take: the Developer answers on the merge request, names who must act, and never claims the action is done.
  - The Reviewer resolves a finding's thread only after a re-review confirms the fix, and never resolves a person's thread.
  - Every agent at every stage reads the whole merge-request conversation (diff threads and general notes, from bots and people) and the ticket's comments, through a read-only tool and its context pack, as untrusted data.
- **Returns:** `request_changes` → Implementation (fast path: only address findings). Bounded: default 3 iterations, then escalate to `Needs human` (BD-008). **Convergence detection:** if a re-review reports the same findings as the previous round, stop immediately and escalate instead of burning the remaining iterations (research/01: pi-review-loop).

### S6 — Business review (*Acceptance Tester*)
- **Inputs:** Refined Spec acceptance criteria, diff, MR description, test results; where feasible runs the tests or the app (project-provided commands).
- **Does:** verifies each acceptance criterion with evidence (test name, screenshot/log, or reasoning), checks scope creep and missing pieces, checks user-facing texts and edge cases from the business rules.
- **Outputs:** **Acceptance Verdict** artifact per criterion; approve or return with concrete gaps.
- **Returns:** Implementation (bounded, default 2).

### S6b — Rebase gate (gate, BD-030)
- Runs before Ready and again whenever the default branch moves while the MR waits: rebase (or merge, per project), resolve conflicts (bounded, default 2 attempts, by a short Implementation run), re-run CI. Escalates with a blocker brief when conflicts cannot be resolved. The board warns when two active tasks touch the same files.
- Resolving a conflict changes the code, so each attempt re-enters CI and re-runs the review tail (code review, then business review): at the shipped defaults two attempts can commit up to $26 of stage caps against the $50 task default, and two re-reviews that return spend two of code review's three rounds — the derivation is beside `CONFLICT_RESOLUTION_STAGE` in `packages/domain/src/pipeline/templates.ts`. Whether a re-review of a merge commit typically returns is not yet measured.

### S6c — QA (human, optional; BD-031, amended 2026-10-08)
- **Active only when the project maps a `qa` status** (see § "Ticket lifecycle" below). It sits after the rebase gate and before Ready for merge, so a person tests a branch that already applies. With no `qa` status mapped, the task goes from the rebase gate straight to Ready for merge, as before.
- The merge request stays open, and still a draft, while QA runs. The ticket is moved to the project's `qa` status.
- **Ends** when the ticket leaves the `qa` status for a status that is not a return status — or, when the binding sets `qa_pass` (TD-029 amendment G, S-28.24), only when it reaches one of those statuses; any other status waits, and the platform's merge waits for one too. The task then goes on to Ready for merge and to a person's merge, as today. A person who merges during QA ends it too. A default-branch move sends it back through the rebase gate.
- **Returns** to Implementation on any form of a human return (below). The same human-rounds bound applies as at Ready for merge (BD-008).

### S7 — Ready for merge (human)
- MR is marked ready — it stays a **draft** until the task gets here, through CI and the review stages, and goes back to draft if the task returns to an agent stage (product owner, 2026-10-06: *"Not marking the MR ready until it is green and verified"*; this reversed WP-138's *ready before CI*); reviewers assigned from CODEOWNERS/project config; **risk classes** derived from touched paths (auth, payments, migrations, infra…) are labelled on the MR and can require a named reviewer, plan approval or a stricter checklist (BD-030); the Checks panel shows coverage delta and dependency status; ticket status → `In review`; Slack notification with summary and cost. *Amended 2026-11-07 (TD-036).* When CI passed with a blocking manual job not run, Ready says that the provider shows the pipeline as blocked, and that it won't merge until the job has run if the project requires pipelines to succeed. The platform never says such a merge request can be merged.
- **Human MR comments** by mapped users create `mr.review.comment` events; unresolved threads are batched (2-minute window opened by the first comment, re-read when it fires — not an extending debounce; see WP-05) into one return to Implementation — the reviewers' own words go back to the Developer (redacted, one line per comment, inside the prompt's feedback data block; the chat notification carries only the thread count — WP-46) — then a fast Code review, then back to Ready (BD-007). `@agentic hold` pauses; `@agentic rework` restarts from Architecture.
- **While waiting, nothing runs.** The task sleeps and is woken only by events (comment, approval, CI result, merge) — never by a polling agent (research/01: Cursor subscriptions, Devin sleeping sessions).
- **Human rejection = reset, not patching.** If a human requests a fundamentally different approach (explicit `@agentic rework` or MR closed with a reason), the task returns to Architecture with the human's reasoning; the old MR is closed, a fresh branch is created and the new plan must state what will be done differently (research/01: Symphony). Ordinary review comments follow the fast path above. A human decision resets the agent-to-agent iteration counter (Paperclip).
- **Human merge** (or MR close/decline → `Needs human` with reason; a closed MR after human comment "won't do" → task `Cancelled`).
- *Amended 2026-10-08 (BD-031).* **Every form of a human return counts, here and at QA:**
  - a person moves the ticket to one of the project's `returned` statuses, or back to its `in_progress` or `pick_up_from` status;
  - new merge-request diff threads;
  - new general notes on the merge request, including notes the provider marks as not resolvable;
  - new comments on the ticket.

  All of them are batched by the same window into one return to Implementation. The return carries every person's word since the last implementation run, as untrusted data. A status change with no new comment still returns the task: the Developer reads the conversation, and asks a question if it finds nothing to fix. A pure acknowledgement ("thanks", "LGTM") does not return the task, and the rule that decides this is TD-029 decision 8. Notes and comments the platform wrote never return a task.
- *Amended 2026-11-10 (BD-031, TD-029 amendment A).* **A return needs an explicit signal, in any language:** a return status, an unresolved resolvable merge-request thread a person opened or added to, or *Send back* on the task page. A ticket comment or a plain merge-request note alone no longer returns the task (the acknowledgement word list above is removed); the task page shows it with *Send back to Implementation*, and the next run still reads it. A status move forward in the same delivery wins over a return. After the Developer fixes or documents a person's thread, the platform replies naming the commit and resolves it; a thread it did not address gets a *not addressed* reply and stays open.
- *Amended 2026-11-19 (BD-031, TD-029 amendment F).* **Moving the ticket back to review is a return.** At QA and at Ready for merge, a person moving the ticket back to the project's `in_review` or `approved` status returns the task to Implementation like a `returned` status (batched, one human round); `ready_for_merge` and `done` stay forward, and moving it back to `qa` at Ready for merge still returns nothing by status. A status the platform wrote itself never counts.
- *Amended 2026-11-10 (BD-007, TD-038).* **The platform may merge.** A project setting, *Who merges* (`policies.merge.by`), is *a person* (the default) or *the platform*. With *the platform*, the merge happens when everything holds at that moment: every review stage approved, CI passed on the commit that was reviewed, the git provider says the merge request can be merged under its own rules (pipeline, conflicts, draft, threads, approvals), no person's comment is still being collected, the ticket is not closed or taken by a person, and the project is not in shadow mode. The merge pins the reviewed commit, so a push in between refuses it; it uses the repository's own merge method, squash and branch-deletion settings, and never approves, force-merges or changes a provider rule. The plan decision is the human checkpoint: a task whose plan a person approved, or whose plan needed no approval (approved by the platform as low-risk, or no approval asked), is merged this way — probation and risk classes act by forcing a person's plan approval, not by holding the merge. The page says it beforehand — *Merging automatically when GitLab reports it mergeable — now: 2 unresolved threads* — and a refused or failed merge says what, why and what to do, and is left to a person (one merge call per reviewed commit). When GitLab's only objection is that the branch must be rebased (a fast-forward or semi-linear project), the platform asks GitLab to rebase, waits for the pipeline on the new commit, and merges only if the change is provably the same (the same added and removed lines, the same number of commits, no other push); a rebase that conflicts goes to the rebase gate, and after three rebases in one wait it leaves the merge to a person. With *a person merges* the page says *GitLab wants a rebase first*. A merge by the platform is recorded as its action, naming the plan decision it rests on, and announced once; the task then moves to the merged gate through the same `mr.merged` signal as a person's merge.

### S8 — Merged gate (gate)
- Trigger: `mr.merged`. Records merge time, final diff stats (LOC added/removed/changed), cycle time. Optional post-merge hook: transition ticket to a "deployed" status when a later CI event says so (future).
- *Amended 2026-10-08 (BD-031).* When the project maps a `done` status, the ticket moves there when the task enters this gate. A merge is the fact the tracker records. Before this amendment the move to Done was at the retrospective (S9). The "deployed" hook stays future.

### S9 — Retrospective (*Retrospective Facilitator*)
- **Inputs:** everything on the task: spec, plan, all runs' summaries, returns and their reasons, review findings, human comments, cost, time, flaky notes.
- **Does:** writes a **Retro Report**: what went well, what caused returns/iterations, human corrections and why, and — the important part — **proposed knowledge updates**, split into *business* (domain facts, rules, glossary terms learned) and *technical* (architecture facts, conventions, gotchas, how-to). Each proposal is a small, deduplicated diff to the knowledge base with provenance (task key, run id).
- **Outputs:** knowledge update proposal (MR or direct commit per project policy — BD-012), ticket → `Done`, Slack summary.
  *Amended 2026-10-08 (BD-031):* the ticket's move to `done` now happens at S8, and only when the project maps a `done` status.
- Followed by the **Librarian** (see [05](05-knowledge-base-and-memory.md)) which merges proposals into the KB structure and keeps it tidy.

## Ticket lifecycle (BD-031, 2026-10-08)

Status names belong to each tracker, and the platform assumes none. A project maps **slots** to its tracker's own statuses. It picks them from the list loaded from the tracker, and the mapping is checked against that list when saved. **Every slot is optional.** An unmapped slot means no transition at that point, and the stage still runs. A project that maps nothing behaves as before.

| Slot | When the platform moves the ticket there |
|---|---|
| `pick_up_from` | Never. Intake starts only tickets in this status. A pick-up label still works instead. On cancel or rework the ticket is moved back here. |
| `in_progress` | When the platform claims the ticket before its first run, and again every time a developer stage starts, including after a return. |
| `in_review` | When the agent's code review starts. |
| `approved` | When the agent's own review has passed and its findings are fixed: the last agent review stage approves. |
| `qa` | When the task enters the QA stage (S6c). |
| `returned` (one or more) | Never. A person moving the ticket into one of these statuses returns the task. |
| `done` | When the task enters the merged gate (S8). |

*Amended 2026-11-10 (BD-031, TD-029 amendments B and C).* **The ticket's status bounds the task.** A ticket starts only from a `start_from` status (default: the tracker's *To Do* category), whatever its label. A ticket moved to a `closed` status (default: *Done* category) cancels a queued task and stops a live one with a brief naming who moved it, unless the project sets `on_ticket_closed: ignore`; a person moving it to a hands-off status takes it from the platform. The platform's own moves never count. A move the tracker refused is shown on the task page as *ticket status out of sync*, with Retry; an optional `ready_for_merge` slot is written only after the merge request reads back non-draft.

The common flow is *backlog → in progress → waiting for review → approved → QA → merge*. The platform resolves the transition into a status by itself, and never stores a transition's label.

**Claim.** Before the first run is admitted, the platform:
1. assigns the ticket to its own account;
2. moves the ticket to `in_progress`, if that slot is mapped;
3. reads the ticket again.

If someone else holds the ticket, the task stops in `Needs human` with the reason *assigned elsewhere*, a comment is posted on the ticket, and no run starts. Intake skips a ticket that is already assigned to a person, unless the project opts in. On cancel or rework the platform unassigns itself and moves the ticket back to `pick_up_from`, if that slot is mapped. A project whose tracker binding was set up before 2026-10-08 does not claim until its lifecycle is saved once (TD-029 decision 1).

> **Amendment 2026-11-06 (BD-031's and BD-032's 2026-11-06 amendments, M26): the task's owner.**
> - **Owner.** Every task may have an owner: a platform user who is a member of the project. The owner follows the
>   ticket's assignee when that assignee is a linked member. A person can also take, assign or unassign the task on
>   the platform, and the latest change wins.
> - **Intake and the claim.** A ticket assigned to a linked member is taken at intake. The claim leaves it with that
>   member (it still moves to `in_progress`); it is not re-assigned to the platform's account and not refused as
>   *assigned elsewhere*. *Take tickets already assigned to someone* applies only to an assignee who is not a linked
>   member.
> - **Routing.** The owner's machine gets the run first. Each machine takes what its owner chose: *my tasks and
>   unassigned ones*, *only my tasks*, *everything* or *only what I pick*. The server's runner takes anything its
>   execution mode allows.

## Steering and taking over (any stage)
- A maintainer or member can **steer** a running agent from the run page (a user turn injected into the session, audited).
- A human can **take over** a task: the pipeline pauses, the branch and a resume command are posted to the ticket and UI, the workspace is exported; the human can hand the task back to any stage. See product/18.

## Bug template (differences)

`Intake → Refinement (bug-flavoured: expected vs actual, impact, repro steps) → Investigation → Architecture (fix plan, regression test) → Implementation → CI → Code review → Business review → Ready → Merged → Retro`.

### S1b — Investigation (*Investigator*)
- **Inputs:** ticket, linked Sentry issue(s) (events, stack traces, breadcrumbs, release, frequency), Loki logs around the incident window (queries derived from the project's observability config: labels, service names), the codebase, recent merged tasks touching the same modules.
- **Outputs:** **Root Cause Analysis** artifact: reproduction (or evidence), root cause with confidence (`high | medium | low`), affected scope, proposed fix direction, regression test idea. `low` confidence → asks for more evidence (question) instead of proceeding, unless the project policy says "attempt anyway".

## Chore template
Small, mechanical tasks (dependency bump, config change, rename): `Intake → Refinement (light) → Implementation → CI → Code review → Ready → Merged → Retro (light)`. No Architecture, no Business review.

## Spike template
Research/analysis tickets: `Intake → Refinement → Architecture (produces a document instead of a plan) → Human`. Output is a markdown report attached to the ticket and stored in the KB under `research/`. No MR. Variant **epic split** (opt-in): the input is an epic and the output is a proposed ticket breakdown with acceptance criteria for the PM to accept.

## Operating modes that reuse stages
- **Review-only mode:** the Code review stage alone, on human MRs (product/18).
- **Shadow mode:** the full pipeline on closed or parallel tickets with all outbound actions disabled and a comparison report instead of an MR (product/18).
- **Ticket readiness linter:** a light Refinement pass on unlabelled tickets that posts one comment (product/18).
- **Maintenance pipeline:** scheduled `chore` tasks within their own budget (product/18).

## Customisation model

A pipeline is data, not code. The platform ships the four templates above; a project can:

- **Enable/disable** stages (e.g. disable Business review, disable plan approval).
- **Reorder** within constraints (a stage declares which artifacts it requires; the platform validates the template).
- **Change** model, effort, prompt (override or append), tools allowed, max iterations, timeouts, budget per stage.
- **Add custom stages** declared as: trigger event, kind (`agent|gate|human|system`), prompt, required artifacts, produced artifact, success/return transitions. Example: a `Security scan` gate after CI, a `Docs update` agent before Ready, a `Translate strings` agent for i18n projects.
- **Map** stage states to ticket statuses per project.
  *Amended 2026-10-08 (BD-031):* the mapping is the ticket lifecycle's slots above. The free per-stage mapping (`status_mapping`) still applies to a project that maps no slot, and is not applied once any slot is mapped (TD-029 decision 3).

Where: global defaults in platform settings → project settings in the UI → `.agentic/pipeline.yml` in the repository (highest precedence for non-secret settings; see [12](12-agentic-directory.md)). Every change is audited and every run stores the effective config it ran with.

### Events (business-level names; technical shape in Round 2)

`task.created`, `task.stage.entered`, `task.stage.completed`, `task.stage.returned`, `task.question.asked`, `task.question.answered`, `task.escalated`, `task.paused`, `task.resumed`, `task.cancelled`, `task.completed`, `run.started`, `run.output` (stream), `run.finished`, `run.failed`, `artifact.created`, `mr.opened`, `mr.updated`, `mr.review.comment`, `mr.merged`, `mr.closed`, `ci.pipeline.finished`, `ticket.comment.added`, `ticket.status.changed`, `budget.threshold.reached`, `budget.exhausted`, `feedback.received`, `knowledge.update.proposed`, `knowledge.update.applied`.

Handlers subscribe to events with a **priority**; multiple handlers for one event run in priority order; a handler may emit further events (chaining). Custom stages are handlers on `task.stage.completed` for a given predecessor.

## Stage defaults: model, effort, limits (proposed — BD-013)

| Stage | Agent role | Default model | Effort | Max turns | Per-run budget | Max iterations | Tools |
|---|---|---|---|---|---|---|---|
| Intake classification | Triager | Haiku 4.5 | low | 3 | $0.10 | 1 | none (ticket text only) |
| Refinement | Product Manager | Opus 5 | medium | 30 | $2 | 2 (question rounds) | KB read, ticket read, repo read (light) |
| Investigation (bug) | Investigator | Opus 5 | high | 60 | $5 | 1 | KB, repo read, Sentry, Loki, ticket |
| Architecture | Architect | Opus 5 | high | 60 | $5 | 2 | KB, repo read, ticket |
| Implementation | Developer | Opus 5 | high | 200 | $15 | 3 (review returns) | KB, repo write, shell (tests/lint), git, MR, ticket |
| Code review | Reviewer | Opus 5 | high | 60 | $5 | — | KB, repo read, diff, MR comments |
| Business review | Acceptance Tester | Sonnet 5 | medium | 40 | $3 | — | KB, repo read, shell (tests) |
| Retrospective | Facilitator | Sonnet 5 | medium | 30 | $2 | 1 | task history, KB write (proposal) |
| Librarian | Librarian | Sonnet 5 | medium | 30 | $2 | 1 | KB read/write |
| Feedback intake | Librarian | Sonnet 5 | low | 10 | $0.50 | 1 | KB write (proposal) |

Rationale: Opus 5 is the price/quality sweet spot for reasoning-heavy stages; Fable 5.1 is offered as an opt-in upgrade for Architecture and Code review on hard projects; Sonnet 5 where the task is structured verification or summarisation; Haiku for classification. Effort `high` where mistakes are expensive to undo (plan, code, review). Every value is overridable at global, project and repository level. Prompts and role descriptions: [13](13-agents-prompts-skills.md).

## Task states (human-visible)

`Queued` (WIP limit) → `In pipeline: <stage>` → `Waiting for answers` → `Waiting for approval` → `Ready for merge` → `Paused (budget | manual)` → `Needs human` → `Done` | `Cancelled`.

## What makes the pipeline "real life" and not a loop

- Separation of *what* (Refinement), *how* (Architecture), *doing* (Implementation), *checking* (CI, Code review, Business review), *learning* (Retro).
- Independent reviewers with fresh context.
- Questions are a normal outcome, not a failure.
- Human review comments re-enter the pipeline instead of dying in the MR.
- Bounded loops with explicit escalation. Nothing spins forever, nothing silently gives up.
- Every stage leaves an artifact a human can read in 2 minutes.
