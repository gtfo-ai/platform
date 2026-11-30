-- migration-class: additive
-- 0126 — `feedback`: the projection of `feedback.received`, and the maintainers' handled mark
-- (TD-041, technical/03's 2026-11-30 `feedback` amendment, M32 S-32.2).
--
-- On a pilot instance a person left feedback on a task and nobody learned it existed: the command
-- only appended `feedback.received`, which nothing consumed. The reader is a person — a maintainer
-- of the project, in the Inbox — and this table is what that list reads.
--
-- **The body of a row is a projection.** Every column but the two `handled_*` is the published
-- `feedbackRecordSchema` (`packages/contracts`), written by one idempotent handler on
-- `feedback.received` (`insert … on conflict (id) do nothing`, TD-005 priority 250), plus the
-- event's `event_position`. Rows for events appended before this build are back-filled by
-- `events/replay.ts` at every worker start, after the handler is registered — not here: the
-- additive scanner refuses an `insert … select`, and a `contract` file would raise the rollback
-- floor for a read model.
--
-- **`handled_at`/`handled_by_user_id` are the table's own state**, not a projection. Their one
-- writer is `POST /api/feedback/:id/handled`, which writes one `human_actions` row in the same
-- transaction; the handler's `do nothing` never resets them. A rebuild of this table from the log
-- would therefore lose every mark, and **there is no rebuild path** (TD-041 item 3).
--
-- `processed_at` is left for the Feedback-intake run to add (BACKLOG 1696). No check holds `scope`
-- or `source_channel` to today's values: they are the contract's, and a projection that refused a
-- value a later contract adds would park its stream.
--
-- References: a project's or a task's feedback goes with it (`cascade`); a deleted author or
-- marker leaves the row with `null` (`set null`, TD-032 amendment B).
--
-- **Additive** (TD-032 §1 and amendments A/B): a table this file creates, its checks, its indexes
-- and its registry row; the previous build never names it.
create table feedback (
  id uuid primary key,
  project_id uuid not null references projects (id) on delete cascade,
  task_id uuid references tasks (id) on delete cascade,
  event_position bigint not null,
  scope text not null,
  stage text,
  artifact_id uuid,
  rating smallint,
  text text not null,
  author_user_id uuid references users (id) on delete set null,
  author_identity jsonb,
  source_channel text not null,
  created_at timestamptz not null,
  handled_at timestamptz,
  handled_by_user_id uuid references users (id) on delete set null,
  constraint feedback_rating_range check (rating is null or rating between 1 and 5),
  constraint feedback_handled_pair check ((handled_at is null) = (handled_by_user_id is null))
);

create unique index feedback_event_position_key on feedback (event_position);
-- The maintainers' list, newest first, per project.
create index feedback_project_created_idx on feedback (project_id, created_at desc);
-- The Inbox badge's count: unhandled rows per project.
create index feedback_unhandled_idx on feedback (project_id) where handled_at is null;

-- `read_write`: the handled mark is set and cleared in place.
insert into platform_table_policy (table_name, app_access) values ('feedback', 'read_write');

comment on table feedback is
  'Projection of feedback.received (TD-041); handled_* are the table''s own state, lost by a rebuild from the log, and there is no rebuild path.';
