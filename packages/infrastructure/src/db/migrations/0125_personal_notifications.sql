-- migration-class: additive; raises-rollback-floor
-- 0125 — personal notifications (BD-036 and its amendment, TD-039 decisions 1–5 and amendments A–B,
-- M31). The one migration of M31: every slice after S-31.1 writes into these tables and adds none.
--
-- **`notification`** joins `integration_type`: a personal notification channel (`smtp`,
-- `telegram`, `slack-dm`) is an `integrations` row of this type, org-scoped and never bound, whose
-- `name` is its provider id — so the existing `unique (org_id, type, name)` allows one channel per
-- provider. The zod `integrationTypeSchema` gains the value in the same change (TD-039 decision 1);
-- `test/integration/db/enums.integration.test.ts` compares the order. Appended, like 0100's
-- `rate_limited`. **Nothing in this file writes or compares the label** — no check, default or
-- partial index names it — which is what lets it run inside the migrator's transaction.
--
-- **The personal classes** are TD-039 amendment A's six, a closed set held by a check on every
-- `class` column (`personalNotificationClassSchema` in `packages/contracts` is the same list):
-- `escalation`, `question`, `approval`, `reminder`, `qa_waiting`, `ready_to_merge`. A check rather
-- than a new enum type: the set is the contract's, and widening a check is a later file's
-- `not valid` constraint, never an `alter type` that cannot run in a transaction.
--
-- Five tables:
--
-- - `notification_preferences` — a person's choice per class × provider (BD-036 decision 1); a
--   missing row is the class's default (all six on, the amendment's item 1).
-- - `personal_notifications` — one row per decided message, unique on
--   `(user_id, channel_id, cause_key, class)` so a redelivered cause writes nothing new (TD-039
--   decision 5). `status` is `pending` until the `notify_personal` duty ends it `delivered`,
--   `skipped` (with its `reason`, `no_longer_waiting`…), `failed` (with a `reason` when the platform
--   knows one: `stranded`) or `would_have` (a shadow task). `held_until` is
--   quiet hours' instant (amendment B): the job starts after it. `recovery_attempted_at` is the
--   stranded-recovery row `personal_notification`'s once-only mark (TD-039 decision 5): a row with
--   no outcome is re-enqueued once and stamped; a stamped row found again is ended `failed`.
-- - `notification_addresses` — where a person is reached on a channel that has no address of its
--   own: Telegram's private chat id (decision 4). `unreachable` after a send the provider refused.
-- - `notification_link_tokens` — *Connect Telegram*'s one-time tokens: the SHA-256 (hex) of 32
--   random bytes, never the token; valid 30 minutes, single use (`used_at`).
-- - `notification_quiet_hours` — a person's daily window (amendment B); `time_zone null` is the
--   organisation's zone. A window may cross midnight; its two ends may not be equal.
--
-- **Telegram's `getUpdates` offset is not stored**, decided here because no later slice gets a
-- migration: the single poller keeps it in memory, and after a restart Telegram answers the updates
-- nobody confirmed again — reading them twice links nothing twice, because a token is single use
-- and the link is keyed on `(user_id, channel_id)`.
--
-- **Additive** (TD-032 §1 and amendments A/B): an enum value already in the contract, five tables
-- this file creates with their checks, indexes and registry rows. Every reference to a table this
-- file did not create states `on delete cascade` (amendment B): a person's notifications, address,
-- tokens and window go with the person, a channel's with the channel, a task's with the task.
-- **It raises the rollback floor** (TD-032 §2) from 4 to 5: a build before this one cannot parse an
-- `integrations` row of type `notification` — `integrationTypeSchema` refuses it — so its
-- integrations list and every reader of that table would fail on the first channel an admin saved.
alter type integration_type add value 'notification';

create table notification_preferences (
  user_id uuid not null references users (id) on delete cascade,
  class text not null,
  provider text not null,
  enabled boolean not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, class, provider),
  constraint notification_preferences_class check (
    class in ('escalation', 'question', 'approval', 'reminder', 'qa_waiting', 'ready_to_merge')
  ),
  constraint notification_preferences_provider_shape check (provider ~ '^[a-z][a-z0-9-]{0,63}$')
);

create table personal_notifications (
  id uuid primary key default uuidv7(),
  user_id uuid not null references users (id) on delete cascade,
  channel_id uuid not null references integrations (id) on delete cascade,
  task_id uuid not null references tasks (id) on delete cascade,
  class text not null,
  cause_key text not null,
  status text not null default 'pending',
  reason text,
  held_until timestamptz,
  recovery_attempted_at timestamptz,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint personal_notifications_class check (
    class in ('escalation', 'question', 'approval', 'reminder', 'qa_waiting', 'ready_to_merge')
  ),
  constraint personal_notifications_cause_key_shape check (
    char_length(cause_key) between 1 and 200
  ),
  constraint personal_notifications_status check (
    status in ('pending', 'delivered', 'skipped', 'failed', 'would_have')
  ),
  constraint personal_notifications_reason_shape check (
    (status = 'skipped' and reason ~ '^[a-z_]{1,64}$')
    or (status = 'failed' and (reason is null or reason ~ '^[a-z_]{1,64}$'))
    or (status not in ('skipped', 'failed') and reason is null)
  ),
  constraint personal_notifications_finished_shape check (
    (status = 'pending') = (finished_at is null)
  )
);

create unique index personal_notifications_cause_key
  on personal_notifications (user_id, channel_id, cause_key, class);
-- A person's own history, newest first; and a task's, for the task page.
create index personal_notifications_user_idx on personal_notifications (user_id, created_at);
create index personal_notifications_task_idx on personal_notifications (task_id);

create table notification_addresses (
  user_id uuid not null references users (id) on delete cascade,
  channel_id uuid not null references integrations (id) on delete cascade,
  address text not null,
  status text not null default 'linked',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, channel_id),
  constraint notification_addresses_address_shape check (char_length(address) between 1 and 255),
  constraint notification_addresses_status check (status in ('linked', 'unreachable'))
);

create table notification_link_tokens (
  id uuid primary key,
  user_id uuid not null references users (id) on delete cascade,
  channel_id uuid not null references integrations (id) on delete cascade,
  token_sha256 text not null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  used_at timestamptz,
  constraint notification_link_tokens_token_shape check (token_sha256 ~ '^[0-9a-f]{64}$'),
  constraint notification_link_tokens_expiry_after_creation check (expires_at > created_at)
);

create unique index notification_link_tokens_token_key on notification_link_tokens (token_sha256);
-- The poller's question: does an unexpired, unused token exist for this channel?
create index notification_link_tokens_channel_idx
  on notification_link_tokens (channel_id, expires_at);

create table notification_quiet_hours (
  user_id uuid primary key references users (id) on delete cascade,
  starts_at time not null,
  ends_at time not null,
  -- An IANA zone name, checked against `Intl.supportedValuesOf('timeZone')` at save; null is the
  -- organisation's zone.
  time_zone text,
  updated_at timestamptz not null default now(),
  constraint notification_quiet_hours_window check (starts_at <> ends_at),
  constraint notification_quiet_hours_time_zone_shape check (
    time_zone is null or char_length(time_zone) between 1 and 64
  )
);

-- `read_write`: preferences and windows are replaced in place, a notification's status and
-- `held_until` are updated by its duty, an address turns unreachable, a token is used.
insert into platform_table_policy (table_name, app_access) values
  ('notification_preferences', 'read_write'),
  ('personal_notifications', 'read_write'),
  ('notification_addresses', 'read_write'),
  ('notification_link_tokens', 'read_write'),
  ('notification_quiet_hours', 'read_write');

comment on table notification_preferences is
  'A person''s personal-notification choice per class x provider (BD-036); no row = the class default (on).';
comment on table personal_notifications is
  'One decided personal notification per (user, channel, cause_key, class) (TD-039 decision 5); held_until = quiet hours (amendment B).';
comment on table notification_addresses is
  'Where a person is reached on a channel with no address of its own: Telegram''s private chat id (TD-039 decision 4).';
comment on table notification_link_tokens is
  'Connect Telegram one-time tokens: SHA-256 of 32 random bytes, never the token; 30 minutes, single use (TD-039 decision 4).';
comment on table notification_quiet_hours is
  'A person''s daily quiet window (TD-039 amendment B); null time_zone = the organisation''s zone.';
