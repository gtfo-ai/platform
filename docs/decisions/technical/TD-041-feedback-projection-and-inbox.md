# TD-041 — Feedback gets its first reader: a `feedback` projection, a maintainer's list in the Inbox, a handled mark

- **Status:** accepted
- **Date:** 2026-11-30
- **Deciders:** architect (M32)
- **Relates to:** technical/03 `feedback` (amended), technical/02 `feedback.received`, BD-003, BD-022, BD-035 / TD-022 visibility amendment, BD-036, TD-005, TD-032, product/07, M32 S-32.2

## Context
On a pilot instance a person left feedback on a task, and nobody learned it existed. The feedback command
(`POST /api/tasks/:id/feedback`, `apps/server/src/routes/commands.ts:855`) only appends `feedback.received`,
which `events/consumption.ts:310` marks `unconsumed`. technical/03 (lines 78–95) reserves a `feedback` table
"owed to the reader that needs one". That reader is a person. The Feedback-intake run (product/07) is not built.
`feedbackRecordSchema` (`contracts/records.ts:156`) is the published row shape. `replayEvents`
(`events/replay.ts:127`) is the backfill, and nothing in production calls it yet. An additive migration may not
`insert … select` (`migration-scanner.ts:1086`).

## Decision
1. **Table** (migration **0126**, `-- migration-class: additive`, with a `platform_table_policy` row, `read_write`).
   - Columns: the published `feedbackRecordSchema`, plus `event_position` (unique), `handled_at` and
     `handled_by_user_id`. The exact list, checks and indexes are in technical/03's amendment of this date.
   - Indexes: `(project_id, created_at desc)` and a partial index on unhandled rows.
   - technical/03's older column list (`source`, `author`, `body`, `sentiment`, `processed_at`) is
     **superseded**. `processed_at` remains the Feedback-intake run's to add.
2. **Writer.** A projection handler on `feedback.received` (TD-005, idempotent:
   `insert … on conflict (id) do nothing`). It is registered in the projection band after
   human time (230) and statistics (240), for example at 250. `consumption.ts:310` moves the event from
   `unconsumed` to handled, and its `UNCONSUMED_OWNERS` row (:429) is removed.
   **Backfill**: the worker composition runs `replayEvents` once at every start, for this handler alone
   (`types: ['feedback.received']`, served by `events_type_occurred_at_idx`), **after** the handler is
   registered. Overlap with live dispatch is safe through the `handler_executions` claim. A second start
   is a no-op. A failure is logged and does not block start-up.
3. **The handled mark is the table's own state, not an event.** The body of a row is a projection. Only
   `handled_at`/`handled_by_user_id` belong to the table. The command that writes them also writes one
   `human_actions` row in the same transaction (BD-003's record), and the handler's `do nothing` never
   resets them. A rebuild from the log would lose the marks. No rebuild path exists, and this is stated at
   the migration. A `feedback.handled` event was rejected: it would add a new event type and a live-event
   census row for a mark that only this list reads.
4. **Permissions.** Two new actions: `feedback.read: 'maintainer'` and `feedback.handle: 'maintainer'`.
   They are judged by the **effective role per project** (`users.role` or a `project_members` row,
   `effectiveRole` in `apps/server/src/auth/rbac.ts`).
   - `GET /api/org/feedback?state=unhandled|all&project_id=&cursor=` filters in SQL to the intersection of
     `visibleProjects(actor)` and the projects where the effective role is maintainer or above.
     An admin therefore sees every project.
   - A caller who may read none gets `200` with no rows. `unhandled_total` in the response uses the
     **same** filter, so the count never names a hidden project.
   - A hidden or missing `?project_id=` gets an identical `404`.
   - `POST /api/feedback/:id/handled` (`Idempotency-Key` required; an `undo` body clears the mark):
     - `404` for a hidden or missing row, byte-identical;
     - `403` for a visible project below maintainer;
     - `409 feedback_already_handled` for a second mark.
   - `visibility-census.test.ts` classifies both routes, and `client-census.test.ts` names them.
5. **UI, with the least new surface.** The existing **Inbox** gains a **Feedback** filter in its left
   NavList. It is drawn only when the read covered at least one project. A row shows the rating, the first
   line of the text (rendered through `ui/untrusted.tsx`), who wrote it, where (`PROJ · KEY · stage`), and
   when, and it links to the task. *Mark handled* sits on the row. The shell's Inbox count adds
   `unhandled_total`. No new nav entry and no new screen are needed. The form's confirmation changes from
   *Feedback recorded* to *Sent to this project's maintainers. They see it in their Inbox.*
6. **Out of scope** (recorded, not built):
   - Notifying maintainers over M31 channels. BD-036 is "task owner only", so this is **Q138**.
   - The Feedback-intake (Librarian) run of product/07 (BACKLOG 1696).

## Rejected alternatives
- *Read feedback straight from `events`.* A handled mark still needs storage. A list of a JSON payload
  filtered by visibility in SQL is the projection anyway, without an index.
- *A new Feedback screen in the nav.* It would add surface for a list that is usually empty. The Inbox is where
  "waits for a person" already lives.
- *Backfill in the migration.* The additive scanner refuses it, and a `contract` class would raise the
  rollback floor for a read model.

## Consequences
- Risk is **high (authorisation)**: a new org-level list is gated per project.
- The feedback text is one more stored copy of untrusted text. It was already stored redacted at the command and is rendered as text nodes.
- A maintainer of nothing sees no change. A non-maintainer who leaves feedback is told who sees it.
