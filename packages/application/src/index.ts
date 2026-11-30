/**
 * `@platform/application` — use cases, event handlers, sagas and ports.
 *
 * The second ring of technical/01: it may name `@platform/domain` and `@platform/contracts` and
 * nothing else (enforced by `lint/style/noRestrictedImports` in `biome.json`). Everything that
 * touches the outside world arrives as a **port** — an interface this ring defines and
 * `packages/infrastructure` implements — so the pipeline can be exercised with fakes and the
 * adapters can be swapped without a single change here.
 *
 * What WP-04 put in it: the event store and dispatch-queue ports (TD-005), the priority dispatcher
 * (`EventBus`), the outbox worker, the `Broadcast` port (TD-014) and the in-memory doubles the
 * property tests run against. WP-05 added the `Jobs` port (TD-004) and the working-day calendar.
 * WP-07 added the five integration **type ports** (BD-017, technical/06) — the interfaces the
 * pipeline, the UI and the knowledge base depend on instead of on Jira, GitLab, Slack, Sentry or
 * Loki — together with the `IntegrationActionExecutor` that every outbound call goes through, and
 * the `SecretRedactor` port (TD-012) that its audit path defines. WP-12 added the `ClaudeRunner`
 * port and its collaborators (technical/04), which consume that same redactor. WP-14 added the
 * `WorkspaceProvider` port (TD-021), which the pipeline asks for an isolated workspace per run.
 * WP-16 added the knowledge ports (`VaultSource`, `KnowledgeStore`, `SymbolExtractor`,
 * `CodeMapStore`), the indexer, the context-pack assembler, the `kb_search` tool and the code
 * mapper — technical/07, TD-008, TD-010. WP-19 added the cost ledger, the budgets projection and
 * the task estimate (`cost/`), plus `events/replay.ts` — the backfill that serves a handler
 * registered after the events it needs were already dispatched. WP-29 added `human-time/`, the
 * projector technical/03:88 has described since the schema existed and nothing implemented.
 */

// The cost ledger, its budgets projection and the task estimate (WP-19, BD-010, BD-011)
// The TD-012 artifact write: the per-field policy applied, and its refusal (WP-52)
export * from './artifacts/redaction.js';
// Ask-the-task: the thread, the run with no stage and the ticket mirror (WP-31)
export * from './ask/commands.js';
export * from './ask/executor.js';
export * from './ask/mirror.js';
export * from './ask/planner.js';
export * from './ask/runtime.js';
export * from './ask/settings.js';
export * from './ask/store.js';
// The history bootstrap: the batch command, the collection, the recorder and their runtime (WP-35)
export * from './bootstrap/batch.js';
export * from './bootstrap/collect.js';
export * from './bootstrap/ports.js';
export * from './bootstrap/record.js';
export * from './bootstrap/runtime.js';
export * from './bootstrap/sample.js';
// The repository layer of the effective configuration and the configuration export (WP-63)
export * from './config/default-branch-reading.js';
export * from './config/export.js';
export * from './config/project-prompts.js';
export * from './config/prompt-reread.js';
export * from './config/repository-config.js';
export * from './config/repository-grades.js';
export * from './config/settings-grades.js';
export * from './cost/estimate.js';
export * from './cost/guard.js';
export * from './cost/late.js';
export * from './cost/ledger.js';
export * from './cost/pending.js';
export * from './cost/ports.js';
export * from './cost/runtime.js';
export * from './cost/window.js';
// Event dispatch (TD-005)
export * from './errors.js';
export * from './events/concurrency.js';
export * from './events/consumption.js';
export * from './events/dead-letter.js';
export * from './events/event-bus.js';
export * from './events/handler.js';
export * from './events/live-hint.js';
export * from './events/open-transaction.js';
export * from './events/outbox.js';
export * from './events/replay.js';
export * from './events/requeue.js';
// Feedback: the projection the maintainers' Inbox reads (M32 S-32.2, TD-041)
export * from './feedback/ports.js';
export * from './feedback/projector.js';
export * from './feedback/runtime.js';
// Human time accounting: the projector product/19 §16 defines (WP-29)
export * from './human-time/minutes.js';
export * from './human-time/ports.js';
export * from './human-time/projector.js';
export * from './human-time/runtime.js';
// A person links their own tracker or git account, proven by the provider (S-26.6, TD-031 item 9)
export * from './identity/identity-links.js';
export * from './identity/link-codes.js';
export * from './identity/link-thread.js';
// Outbound integration actions (technical/06, WP-07)
export * from './integrations/action-executor.js';
export * from './integrations/credential-shape.js';
export * from './integrations/egress.js';
export * from './integrations/inbound.js';
export * from './integrations/inbound-connections.js';
export * from './integrations/inbound-decisions.js';
export * from './integrations/merge-request-lifecycle.js';
export * from './integrations/rate-limiter.js';
export * from './integrations/redaction.js';
// A project SSH deploy key: read, check against its public key, sign (WP-146, TD-028 decision 13b)
export * from './integrations/ssh-deploy-key.js';
// The knowledge base (WP-16): indexer, context packs, `kb_search`, code map
export * from './knowledge/apply.js';
export * from './knowledge/code-mapper.js';
export * from './knowledge/context-pack.js';
export * from './knowledge/decide.js';
export * from './knowledge/hygiene.js';
export * from './knowledge/index-job.js';
export * from './knowledge/indexer.js';
export * from './knowledge/kb-search.js';
export * from './knowledge/librarian.js';
export * from './knowledge/ports.js';
export * from './knowledge/research.js';
export * from './knowledge/runtime.js';
export * from './knowledge/text-search-record.js';
// The maintenance pipeline — product/18:31's scheduled chores (WP-36)
export * from './maintenance/ports.js';
export * from './maintenance/scheduler.js';
// The notification band, the digest and quiet hours (WP-32)
export * from './notify/approval-refused.js';
export * from './notify/approval-settled.js';
export * from './notify/approval-text.js';
export * from './notify/channel-send.js';
export * from './notify/digest.js';
export * from './notify/handlers.js';
export * from './notify/maintenance-report.js';
export * from './notify/options.js';
export * from './notify/organisation.js';
export * from './notify/personal-channel.js';
export * from './notify/personal-decide.js';
export * from './notify/personal-duty.js';
export * from './notify/personal-ports.js';
export * from './notify/personal-render.js';
export * from './notify/policy.js';
export * from './notify/ports.js';
export * from './notify/question-settled.js';
export * from './notify/render.js';
export * from './notify/slack-dm-address.js';
export * from './notify/telegram-link.js';
export * from './notify/undelivered.js';
// Onboarding: the wizard's discovery run and the readiness evaluation (WP-21)
export * from './onboarding/ci-rules.js';
export * from './onboarding/discovery.js';
export * from './onboarding/evaluate-readiness.js';
export * from './onboarding/interview.js';
export * from './onboarding/ports.js';
export * from './onboarding/recheck.js';
export * from './onboarding/record.js';
export * from './onboarding/rediscovery.js';
export * from './onboarding/runtime.js';
// The pipeline (WP-15): interpreter-driven sagas, the stage executor and their ports
export * from './pipeline/binding-lifecycle.js';
export * from './pipeline/ci-config-location.js';
export * from './pipeline/ci-manual-started.js';
// Backlog 1078: the CI gate's recorded pending read, which the task-detail projection serves.
export * from './pipeline/ci-pending-read.js';
export * from './pipeline/claim-admission.js';
export * from './pipeline/claimant.js';
export * from './pipeline/cli-spawn.js';
export * from './pipeline/commands.js';
export * from './pipeline/conversation-read.js';
export * from './pipeline/dead-letter.js';
export * from './pipeline/deadline-rules.js';
export * from './pipeline/deadlines.js';
// WP-137 review round 1: the leak search, so the loader's composition can be held to it.
export { staticRunTokenLeaks } from './pipeline/dependency-gate.js';
export * from './pipeline/epic-split.js';
export * from './pipeline/gates.js';
export * from './pipeline/intake-reconcile.js';
export * from './pipeline/integrations.js';
export * from './pipeline/job-escalation.js';
export * from './pipeline/jobs.js';
export * from './pipeline/lease.js';
export * from './pipeline/live-runs.js';
export * from './pipeline/manual-start.js';
export * from './pipeline/merge-request-tool.js';
export * from './pipeline/mr-poll.js';
export * from './pipeline/observability-prefetch.js';
export * from './pipeline/offer-withdrawal.js';
export * from './pipeline/offers.js';
export * from './pipeline/outbound.js';
// S-26.1: a task's owner — the tracker sync, the command, the link adoption, the duty
export * from './pipeline/owner-sync.js';
export * from './pipeline/owner-write-back.js';
export * from './pipeline/planner.js';
export * from './pipeline/progress-tool.js';
export * from './pipeline/project-stream.js';
export * from './pipeline/release.js';
export * from './pipeline/reminders.js';
export * from './pipeline/remote-run-calls.js';
export * from './pipeline/remote-runs.js';
// WP-179: the review conversation's duties and its markers (the contract tier drives them over the fake).
export * from './pipeline/review-conversation.js';
export * from './pipeline/review-notes.js';
// S-23.15: the switch the project pipeline read asks (`apps/server/src/queries/pipeline-graph-queries.ts`).
export { resolveReviewOnlySettings } from './pipeline/review-only.js';
export * from './pipeline/run-commands.js';
export * from './pipeline/run-package.js';
export * from './pipeline/run-redaction.js';
export * from './pipeline/runtime.js';
export * from './pipeline/saga.js';
export * from './pipeline/settings.js';
export * from './pipeline/settings-snapshot.js';
export {
  MAX_RUN_START_ATTEMPTS,
  MAX_SHUTDOWN_HAND_BACKS,
  MAX_TURNLESS_REPLANS,
  MAX_USAGE_LIMITED_REPLANS,
  type RunEnding,
  type SettleOptions,
  type SettleRunDeps,
  type SettleRunRequest,
  type SettleRunResult,
  settleRun,
} from './pipeline/settle.js';
export * from './pipeline/stage-executor.js';
export * from './pipeline/stop-reasons.js';
export * from './pipeline/store.js';
export * from './pipeline/task-conflict.js';
export * from './pipeline/ticket-claim.js';
export * from './pipeline/ticket-lifecycle.js';
// S-23.15: the switch the project pipeline read asks, beside review-only's.
export { resolveTicketLintSettings } from './pipeline/ticket-lint.js';
export * from './pipeline/ticket-poll.js';
export * from './pipeline/ticket-search.js';
export * from './pipeline/ticket-snapshot.js';
export * from './pipeline/ticket-status-recheck.js';
export * from './pipeline/transitions.js';
export * from './pipeline/unfinished-work.js';
export * from './pipeline/verdicts.js';
// S-25.21: a raised WIP limit appends `config.changed`, which the scheduler hears.
export * from './pipeline/wip-raised.js';
export * from './pipeline/workpad.js';
// Ports
export * from './ports/broadcast.js';
export * from './ports/dead-letters.js';
// Integration type ports (technical/06, BD-017)
export * from './ports/dependency-metadata.js';
export * from './ports/dispatch-queue.js';
export * from './ports/event-store.js';
export * from './ports/handler-executions.js';
export * from './ports/identity-links.js';
export * from './ports/integrations/audit.js';
export * from './ports/integrations/bindings.js';
export * from './ports/integrations/common.js';
export * from './ports/integrations/communication.js';
export * from './ports/integrations/git-provider.js';
export * from './ports/integrations/inbound-connection.js';
export * from './ports/integrations/inbox.js';
export * from './ports/integrations/notification.js';
export * from './ports/integrations/observability-errors.js';
export * from './ports/integrations/observability-logs.js';
export * from './ports/integrations/task-management.js';
export * from './ports/job-exhaustion.js';
export * from './ports/job-queues.js';
export * from './ports/jobs.js';
export * from './ports/logger.js';
export * from './ports/organisation-settings.js';
export * from './ports/run-plan-sealer.js';
export * from './ports/runner.js';
export * from './ports/secrets.js';
export * from './ports/transaction.js';
export * from './ports/unit-of-work.js';
export * from './ports/workspace.js';
// The lost-wake-up recovery — PROGRESS backlog 101's table (WP-36)
export * from './recovery/budget-approval-settle.js';
export * from './recovery/deadline.js';
export * from './recovery/deferred-dependency.js';
export * from './recovery/discovery-record.js';
export * from './recovery/expired-job.js';
export * from './recovery/knowledge-apply.js';
export * from './recovery/notification-repost.js';
export * from './recovery/orphan-workspaces.js';
export * from './recovery/owner-backfill.js';
export * from './recovery/personal-notification.js';
export * from './recovery/ready-merge-check.js';
export * from './recovery/run-credential.js';
export * from './recovery/run-lease.js';
export * from './recovery/stranded.js';
export * from './recovery/stranded-stage.js';
export * from './recovery/superseded-mr.js';
export * from './recovery/ticket-status-sweep.js';
export * from './scheduling/working-calendar.js';
export * from './scheduling/zoned-time.js';
// Scheduling (WP-05)
// Shadow mode — product/18:24, product/19 §13 (WP-34)
export * from './shadow/batch.js';
export * from './shadow/human-merge-request.js';
export * from './shadow/ports.js';
export * from './shadow/report.js';
export * from './shadow/reviewer-minutes.js';
// Statistics: the four metric events nothing read, and the delivery row (WP-41)
export * from './stats/metrics.js';
export * from './stats/ports.js';
export * from './stats/projector.js';
export * from './stats/runtime.js';
// Test doubles (technical/10: fakes are first-class code)
export * from './testing/fixture-vault.js';
export * from './testing/fixtures.js';
export * from './testing/memory-ask.js';
export * from './testing/memory-bootstrap.js';
export * from './testing/memory-cost.js';
export * from './testing/memory-eventing.js';
export * from './testing/memory-feedback.js';
export * from './testing/memory-human-time.js';
export * from './testing/memory-integrations.js';
export * from './testing/memory-knowledge.js';
export * from './testing/memory-notifications.js';
export * from './testing/memory-personal-notifications.js';
export * from './testing/memory-pipeline.js';
export * from './testing/memory-proposals.js';
export * from './testing/memory-readiness.js';
export * from './testing/memory-remote-run-calls.js';
export * from './testing/memory-shadow.js';
export * from './testing/memory-stats.js';
export * from './testing/project-stream-race.js';
export * from './testing/run-offers.js';
export * from './testing/run-plans.js';
export * from './testing/run-start-hooks.js';
export * from './testing/ssh-deploy-key-fixtures.js';

export const packageId = '@platform/application' as const;
