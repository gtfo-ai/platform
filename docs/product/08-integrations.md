# 08 — Integrations

Decision: [BD-017 pluggable by type](../decisions/business/BD-017-pluggable-integrations-by-type.md). Evidence: [research/03](../research/03-integration-tooling.md).

## Integration types and contracts

| Type | Responsibilities (contract) | Events emitted | Actions | Agent tooling exposed |
|---|---|---|---|---|
| **Task management** | Pick-up rules (label / status / epic / query), read ticket (title, description, comments, attachments text, links, type, priority), read issue links (blocked-by) and the parent epic with sibling tickets, map pipeline states to statuses, maintain the workpad comment, ask/answer questions, set labels/fields, link MR, create follow-up tickets, lint new tickets (opt-in) | `ticket.matched`, `ticket.updated`, `ticket.comment.added`, `ticket.status.changed` | `transition`, `comment`, `label`, `link`, `assign` | read ticket, add comment (via platform tool, not raw credentials) |
| **Git provider** | Clone/push with a bot identity, branches, open/update MR (draft/ready), MR discussions, reviewers (incl. CODEOWNERS lookup), CI status, job logs and coverage artifacts, diff stats, rebase/conflict detection, merge/close events, review-only mode on human MRs, history export for bootstrap | `mr.opened`, `mr.updated`, `mr.review.comment`, `mr.approved`, `mr.merged`, `mr.closed`, `ci.pipeline.finished` | `open_mr`, `update_mr`, `comment`, `resolve_thread`, `set_reviewers`, `get_ci_logs` | CLI (`glab`/`gh`) with a project-scoped token in a skill |
| **Communication** | Notify (task picked up, question, ready for merge, escalation, budget), threaded Q&A with buttons and free text, daily digest with quiet hours, ask-the-task threads | `message.reply`, `action.clicked` | `post`, `post_question`, `update`, `digest` | none directly; `ask_human` / `notify_human` platform tools |
| **Observability — errors** | Fetch issue, latest event (stack trace, breadcrumbs, tags, release), search issues, link MR, resolve on merge (opt-in per binding; no comment, Q43); optionally create tasks from alerts | `error.issue.created` (optional) | `get_issue`, `get_latest_event`, `search`, `link`, `resolve` | `sentry-mcp` (SaaS) or thin CLI script |
| **Observability — logs** | Query logs by time window/labels/ids, label discovery, aggregate before raw lines; pre-fetch excerpt for bug tasks | — | `query_range`, `labels` | `logcli` + skill of recipes |
| *(future)* **Knowledge sources** | Confluence/Notion/Google Docs import during onboarding | — | `fetch_page` | none |
| *(future)* **CI** (separate from Git provider if needed) | External CI systems | `ci.pipeline.finished` | `rerun` | — |

Every provider declares: `type`, `config_schema` (with secret fields marked), `capabilities` (subset of the type's optional features), `health_check`, `webhook_verify` (signature), `event_normalize` (provider payload → platform event with verified actor identity — BD-022), `actions`, `agent_tooling` (which CLI/MCP/skill to mount and what env it needs), and `docs` (setup guide rendered in the UI).

## Two audiences, two access paths (research/03 pattern)

- **The platform** performs deterministic, auditable actions (transitions, comments, MR updates, notifications) through typed thin clients against REST APIs and receives webhooks. No LLM in that path. The platform holds the high-privilege credentials.
- **The agent** explores through CLIs and skills (`glab`, `acli`/`jira`, `logcli`) and at most one third-party MCP (`sentry-mcp`), plus a platform-owned MCP with `ask_human`, `notify_human`, `report_progress`, `get_task_context`, `kb_search`, `add_ticket_comment`. Agents hold read-mostly, project-scoped credentials injected as environment variables for the run only, never printed.

## Providers for v1

### Jira (Task management)
- Pick-up rules per project: label (default `agentic`), status (the binding's `pick_up_from` slot, chosen from the tracker's own statuses — no name is assumed, BD-031 ruling 1), epic membership, or JQL; ticket type → template mapping (Bug → `bug`, Task/Story → `feature`, configurable); priority ordering for the queue.
- Inbound: Jira admin webhook with secret (or a per-project Automation rule "Send web request" when the operator has no site-admin) and a JQL poll fallback (every 60 s, configurable) so the platform works without a public URL.
- Outbound via REST v3 (Cloud) / v2 (Data Center): transitions resolved at runtime by target status name with required fields supported; ADF comments generated from markdown; labels for state hints (`agentic:refinement`, `agentic:needs-human`) optional; custom-field alternative for admins.
- Status mapping per project and template, with names chosen from the tracker's loaded statuses — for example `Refinement → "Doing"`, `Waiting for answers → "Waiting for review"`, `Ready for merge → "Reviewed"`, `Done → "Finished"` (invented names; one tracker's *In Progress* / *In Review* / *Done* are one vocabulary among many, BD-031 ruling 1, amended 2026-10-17). Unmapped stages leave the status unchanged, and a binding with a `lifecycle` block supersedes `status_mapping` (TD-029 decision 3).
- The platform maintains one **workpad** comment per ticket (BD-023); questions are posted as separate numbered comments so they notify; answers = a reply by a mapped user (or Slack/UI).
- Agent tooling: `acli` (Cloud) or `jira-cli` (DC) behind a skill with 5–6 recipes; read-only scope plus comment.

### GitLab (Git provider)
- Bot identity: dedicated bot user ("Agentic Bot") + PAT on gitlab.com Free; project/group access token on Premium and on self-managed (both gitlab.com and self-managed GitLab are MVP targets — the dogfood projects use one of each, Q17). Every MR and comment carries a footer with the task link and "Requested by <human>" (Q18). Branch namespace `agentic/*`; MR opened as draft immediately; description template; labels; reviewers from project config; `remove_source_branch`.
- Webhooks: MR (open/update/approved/merge/close), Note (comments), Pipeline (terminal statuses) with secret token; verified actor identity.
- CI gate uses pipeline events and job logs (trimmed to failing jobs).
- Findings from Code review are posted as MR discussion threads; resolved threads on re-review.
- Agent tooling: `glab` with `GITLAB_TOKEN`/`GITLAB_HOST` in a skill; `git` with token-based push limited to `agentic/*`.
- GitHub is the second provider on the same contract (`gh`, PR ⇄ MR mapping) — designed now, implemented later.

### Slack (Communication)
- Bolt app in Socket Mode (no public URL; internal app so the 2025 rate-limit changes do not apply). One channel per project (configurable) + one thread per task.
- Messages: picked up, question (Block Kit buttons for choices + "reply in thread"), plan approval request (Approve / Request changes buttons), ready for merge (summary, MR link, cost, iterations), escalation, budget thresholds, daily digest.
- Answers/approvals from Slack are attributed to the Slack user mapped to a platform user (mapping by email). Unmapped users cannot answer or approve (Q10).
- Agent has no Slack credentials; `ask_human` goes through the platform.

### Personal notifications (BD-036, added 2026-11-30)
The project channel above tells a team. A **personal notification** tells one person about **their own work**.
- **Channels:** email (SMTP), a Telegram bot, Slack direct messages. An admin configures each one once under *Settings → Notification channels*, following that channel's setup guide, and checks it with *Send test*. A credential (SMTP password, bot token) is pasted once and is never shown again: the screen says *set* and when. To change it, paste a new one.
- **Who:** the task's owner. A task with no owner tells nobody personally, and nobody is told about what they did themselves.
- **What:** only what waits for the owner. That is *needs you* (escalation), *question*, *approval waiting*, *reminder*, *QA waiting* and *ready for you to merge*, the last only where a person merges. All are on by default and can be turned off per channel under *Settings → Notifications*. Started, returned, completed, cancelled, budget and maintenance messages are never personal; they stay in the project channel.
- **Quiet hours:** each person may set a daily window in their own time zone (the organisation's by default). Messages that fall inside it are held and sent when it ends. A message about something already resolved by then is not sent.
- **Addresses:** email goes to the account's address once the person has verified it. Slack goes to the person's linked Slack account. Telegram goes to the chat the person connected by opening the platform's one-time *Connect Telegram* link. Each person has their own *Send test*.
- **Text:** plain text, short, with a link to the task page. Ticket text is quoted, never formatted (BD-022).
- **Recipients:** the task owner only (Q137).
- **Future scope:** weekly digests.

### Sentry (Observability — errors)
- Internal Integration token for the platform (`event:read`, `project:read`, `org:read`, `event:write` for resolve/comment); webhooks optional (issue created → create ticket → pipeline) as a later feature.
- Bug tasks: the platform pre-fetches the linked issue's latest event (stack trace, breadcrumbs, release, frequency, first/last seen) into the Investigation context.
- Agent tooling: `sentry-mcp` (hosted with static bearer header, or stdio) on SaaS; thin REST script on self-hosted.
- On merge (optional, per binding: `resolve_on_merge`, off by default): resolve each Sentry issue a bug task's ticket links — without a release, since the platform does not know which release carries the merge. *Amended at WP-111 (session 11):* this line used to read *"comment on the Sentry issue with the MR link; optional resolve-in-next-release"*. Commenting on the issue with the MR link is not possible on Sentry's documented API (Q43) — link code to an issue with Sentry's own `Fixes <SHORT-ID>` commit convention; Sentry's `resolvedInNextRelease` status is not sent (PROGRESS backlog 376).

### Loki (Observability — logs)
- Config: base URL, auth mode (none / basic / bearer / Grafana Cloud access policy), tenant id, default label selectors per project/environment, max time window and line limit for agents.
- Bug tasks: optional pre-fetch of a small excerpt around the Sentry event timestamp filtered by request/trace id.
- Agent tooling: `logcli` with env auth and a skill with LogQL recipes (labels → series → narrow range → aggregate → raw lines). `mcp-grafana` only when Loki is reachable only via Grafana.

## Cross-cutting rules

- **Setup UX:** each provider renders a form from its config schema, has *Test connection*, shows required scopes and a copy-paste setup guide (Jira webhook JQL, GitLab webhook URL + secret, Slack manifest, Sentry integration scopes).
- **Health:** last event received, last action succeeded, token expiry warnings (GitLab tokens ≤ 400 days, Jira API tokens, Claude OAuth tokens).
- **Health, amended 2026-11-06 (M25).** Health is read from **traffic**: the last outbound call that succeeded or
  failed, and the last inbound delivery, each with its age. The *Test connection* probe is one more data point.
  "Healthy" is never shown on a probe older than the stale bound alone: the row then reads *Not checked recently* and
  offers *Test again* in place.
- **Identity, amended 2026-11-06 (M25).** Each provider has an icon. The list is grouped by what an integration does
  for a project: *Tickets*, *Code & merge requests*, *Chat*, *Errors*, *Logs*. A row names the projects that use it and
  links to them. The detail page says what each project uses it for (for example "tickets from AUT with the label
  `agentic`"). Raw configuration keys are not shown. The icon is a neutral glyph for the provider's role, with the provider's name beside it, never a brand logo, because the brands' own terms refuse or constrain that use (research/21 § 8). The screen carries a one-line trademark statement.
- **Idempotency:** every inbound event has a dedup key (Jira webhook identifier, GitLab event + object id + updated_at); every outbound action is idempotent (comment with marker, transition only if not already in status).
- **Rate limits:** back off on 429 with `Retry-After`; per-provider concurrency caps.
- **Audit:** every inbound event and outbound action stored (product/09).
- **No public URL required** for a working v1: Slack Socket Mode + Jira/GitLab polling fallbacks; webhooks are the recommended, lower-latency option.
- **Adding a provider** = one module implementing the type contract + contract tests + a setup guide. Nothing else changes (BD-017).
