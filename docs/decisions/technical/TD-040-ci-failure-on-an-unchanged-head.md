# TD-040 — A CI failure the Developer did not change escalates at once

- **Status:** accepted
- **Date:** 2026-11-30
- **Deciders:** architect (M32), on the orchestrator's chosen direction
- **Relates to:** product/04 S4 (amended), BD-034 (amended), BD-008, BD-022, TD-012, technical/03 `task_stages`, M32 S-32.1

## Context
A pilot instance measured this. The merge request pipeline runs as the identity that pushed (the run credential's
project-access-token bot). It could not pull a base image from another project's registry
(`insufficient_scope`), which the repository cannot fix. The gate returned the task to Implementation three
times. Each time the Developer said, correctly, that only a person could fix it, and pushed nothing. The head
stayed at one SHA, and the gate re-read the **same** failed pipeline. About 5.4 USD and three rounds were spent
before the `ci_fix` limit escalated.

The "three identical failures" rule did not fire, by design. `ciConvergence`
(`packages/application/src/pipeline/jobs.ts:1934`) collapses consecutive signatures of the same pipeline into
one failure (`distinctPipelines`, :1987; WP-60 review round 3). The signature is
`ci:<status>:<sorted failing jobs>@<head sha>` (`ciFailureSignature`, `gates.ts:195`). It is stored once per
attempt row: `recordStageSignature` upserts on `(task, stage, attempt)`
(`postgres-pipeline-store.ts:1635`). So the poll and the event that observe one attempt write **one** row.
`recentStageSignatures` returns bare strings (`store.ts:1598`) and is shared with the code-review rule
(`saga.ts:1124`).

## Decision
1. **The rule.** A `ci_gate` attempt *n* that settles **failed** with signature *S* escalates to `needs_human`
   at once, with escalation outcome **`converged`**, instead of returning, when all three hold:
   - (a) attempt *n − 1* of `ci_gate` (the **immediately preceding** attempt, no other) recorded exactly *S*.
     That means the same status, the same failing jobs and the same head SHA.
   - (b) that row closed `returned`, with `returned_to` = *T*. On the shipped templates *T* is `implementation`.
   - (c) an attempt of *T* closed `completed` after attempt *n − 1* exited and before attempt *n* was entered.
2. **What it does not fire for.**
   - *The poll and the event within one attempt*: there is one row, and the rule only looks at *n − 1*.
   - *A person's retry or hand-back at `ci_gate`*: no *T* attempt completed in between, so (c) fails and the
     gate returns as usual.
   - *A re-run on the same head that fails with different jobs*: the signature differs.
   - *A new push*: the SHA differs.
   - *A retry before the pipeline is re-run*: the gate re-reads the same failed pipeline. With no *T* in between it
     **returns** as usual, which costs one Developer round. The brief therefore tells the person to re-run first.
   - *After its own escalation*: a hand-back to `ci_gate` compares only with *n − 1* and has no *T* in between.
     The rule fires again only after another Developer attempt that again changes nothing. "Any earlier
     attempt" was rejected because a hand-back would then match attempt *n − 2* and re-escalate at once.
3. **Ordering.** The rule is checked before the three-in-a-row streak, in the same settling transaction. The
   streak stays as it is (`converged` too). No `ci_ending` word is added: older builds parse that column
   strictly (technical/03, migration 0107), so the reason and the brief tell the two endings apart.
4. **The read.** Add a new narrow port read, for example `TaskRepository.previousCiAttempt(tx, taskId, stage,
   attempt)`. It answers attempt *n − 1*'s signature and `returned_to`, and whether a *T* attempt completed in
   the window, with that attempt's number. One statement over `task_stages`, ordered by `clock_timestamp()`
   stamps (WP-55). `recentStageSignatures` keeps its signature; its code-review caller does not change. The
   memory store implements the same read.
5. **The brief.** Platform text first: *"CI failed on `<head short sha>` with the same jobs as before
   (`<jobs>`), and the Developer's last attempt pushed nothing. Another attempt cannot change this result.
   Usually the cause is outside the repository, such as a permission or a missing image. Read the job log and fix
   the cause. Then re-run the pipeline in GitLab, or push a fix, before you retry the CI gate."* Then a labelled quote of the `summary` from the `ImplementationNotes`
   that attempt *T* produced (the run of that attempt, not `artifacts.latest`). The quote is **untrusted model
   output**: it is read as stored (redacted at the write, TD-012, technical/03 `artifacts`), then cut at
   **600 characters**, with the cut announced in platform text. It is never interpreted. If attempt *T* left
   no notes, the brief says so. Escalation reason: `the same CI failure on a head the Developer did not change`.
   No integration is resolved inside the transaction: the open-transaction guard forbids it, and the stored
   redacted artifact is enough.

## Rejected alternatives
- *Compare heads only.* A same-head failure with different jobs (a flaky job) is new information that a return may still use.
- *Let the Developer declare "blocked outside the repository".* This needs an artifact field and a prompt
  change. It is filed as a recommendation (BACKLOG 1697), not built here.
- *Lower `ci_fix`.* That would starve the real fixes the loop exists for (BD-034).

## Consequences
- A head the Developer could not fix costs one Developer round instead of three. No migration is needed.
- Residual: if the Developer pushes a commit and then force-pushes back to the old SHA, the rule sees an
  unchanged head and escalates. That is acceptable, because the result really is the same pipeline.
- Residual: the quote is model text inside a brief that the chat notification and the M31 personal channels also
  carry (`notify/handlers.ts:26-28`, `notify/personal-duty.ts:131`). It is redacted and bounded but not
  neutralised. The same queue already carries a model's question and the provider's failing job names.
