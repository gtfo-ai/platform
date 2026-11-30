/**
 * Every endpoint of technical/08 this app talks to, as one function each.
 *
 * The response schema is always the one `@platform/contracts` publishes — including the three that
 * used to be composed here. `GET /api/projects`, `GET /api/projects/:id/tasks` and
 * `GET /api/integrations` had no published envelope while nothing served them, so this file built
 * one from the published item (`projectSummarySchema`, `taskRecordSchema`,
 * `integrationSummarySchema`); **Q45 said to move them into `packages/contracts` when the work
 * package that implements the route lands**, and WP-15h part 2 is that work package. The shapes are
 * byte-for-byte what was composed here, so nothing this client parses changed.
 *
 * **What is not here, and why.**
 *
 * - ~~`GET /api/org/stats`~~ **is here since WP-41**, which is the work package that answered Q45's
 *   statistics half: the DTO is `orgStatsResponseSchema` and the CSV is the same numbers in long
 *   form, on a path of its own (`/api/org/stats.csv`) so that neither answer has to publish the
 *   other's schema. The screen no longer ships as an empty state (standing rule 83: closing a gap
 *   falsifies the sentence that described it).
 * - ~~`POST /api/tasks/:id/{take-over,hand-back}`~~ **are here since WP-44**, with the two downloads
 *   a take-over hands a person (`transcriptDownloadPath`, `exportDownloadPath`) and the epic split's
 *   breakdown queue. The census in `apps/server/src/routes/client-census.test.ts` now sees all of
 *   them, which is why its hand-written cases for them are gone (standing rule 83: closing a gap
 *   falsifies the sentence that described it).
 * - ~~`POST /api/tasks/:id/ask`~~ **is here since WP-31** (`askTask`, with the thread read
 *   `taskAsks` beside it); this bullet still said it was absent because nobody re-read the list
 *   after the fix, and WP-44 corrected it while editing the bullet above (standing rule 83).
 *
 * Nothing is left on this list.
 */
import {
  agentsResponseSchema,
  answerQuestionRequestSchema,
  artifactBodyResponseSchema,
  askTaskRequestSchema,
  askTaskResponseSchema,
  autonomyResponseSchema,
  type BudgetWindow,
  budgetsResponseSchema,
  businessInterviewRequestSchema,
  businessInterviewResponseSchema,
  cancelRunRequestSchema,
  cancelRunResponseSchema,
  cancelTaskRequestSchema,
  contextPackRecordSchema,
  createIdentityMappingRequestSchema,
  createIntegrationRequestSchema,
  createInviteRequestSchema,
  createNotificationChannelRequestSchema,
  createProjectRequestSchema,
  createTaskRequestSchema,
  deadLettersResponseSchema,
  decideApprovalRequestSchema,
  decideBreakdownRequestSchema,
  decideBreakdownResponseSchema,
  decideKbProposalRequestSchema,
  effectiveConfigResponseSchema,
  emailVerificationRequestedSchema,
  exportProjectConfigRequestSchema,
  exportProjectConfigResponseSchema,
  failedJobsResponseSchema,
  handBackRequestSchema,
  historyBootstrapsResponseSchema,
  identityCandidateListSchema,
  identityLinkCodeIssuedSchema,
  identityLinkConfirmedSchema,
  identityLinkStateSchema,
  identityLinkThreadRequestSchema,
  identityLinkThreadResponseSchema,
  identityMappingListSchema,
  identityMappingSchema,
  identityUnlinkedSchema,
  inboxResponseSchema,
  integrationProvidersResponseSchema,
  integrationSummarySchema,
  integrationsResponseSchema,
  inviteCreatedSchema,
  inviteListSchema,
  inviteSummarySchema,
  kbDocResponseSchema,
  kbHealthResponseSchema,
  kbProposalsResponseSchema,
  kbTreeResponseSchema,
  manualJobsSeenResponseSchema,
  markFeedbackHandledRequestSchema,
  markFeedbackHandledResponseSchema,
  myIdentityListSchema,
  myNotificationAddressesResponseSchema,
  myTaskLimitResponseSchema,
  notificationChannelsResponseSchema,
  notificationChannelWriteResponseSchema,
  notificationPreferencesResponseSchema,
  notificationQuietHoursResponseSchema,
  orgAuditResponseSchema,
  orgFeedbackResponseSchema,
  orgModelsResponseSchema,
  orgSettingsResponseSchema,
  orgStatsResponseSchema,
  orgTaskLimitsResponseSchema,
  orgUsersResponseSchema,
  ownerCandidatesResponseSchema,
  patchIntegrationRequestSchema,
  patchNotificationChannelRequestSchema,
  patchOrgSettingsRequestSchema,
  patchOrgSettingsResponseSchema,
  pauseTaskRequestSchema,
  personalNotificationTestResponseSchema,
  pipelineGraphSchema,
  projectAuditResponseSchema,
  projectBindingsResponseSchema,
  projectExecutionResponseSchema,
  projectPipelinesResponseSchema,
  projectRecordSchema,
  projectRepositoryResponseSchema,
  projectSpendResponseSchema,
  projectsResponseSchema,
  putBudgetsRequestSchema,
  putNotificationPreferencesRequestSchema,
  putNotificationQuietHoursRequestSchema,
  putProjectBindingsRequestSchema,
  putProjectExecutionRequestSchema,
  putProjectExecutionResponseSchema,
  raiseTaskBudgetRequestSchema,
  readinessResponseSchema,
  rediscoveryGateResponseSchema,
  refreshProjectConfigResponseSchema,
  refusedDeliveriesResponseSchema,
  requeueDeadLetterResponseSchema,
  resealIntegrationSecretsRequestSchema,
  resealIntegrationSecretsResponseSchema,
  resumeTaskRequestSchema,
  retireIntegrationResponseSchema,
  retireNotificationChannelResponseSchema,
  retryRunRequestSchema,
  retryStageRequestSchema,
  retryStageResponseSchema,
  retryTicketSyncRequestSchema,
  returnToStageRequestSchema,
  revokeWorkerResponseSchema,
  reworkRequestSchema,
  runCommandsResponseSchema,
  runMessagesResponseSchema,
  runPromptResponseSchema,
  runReadResponseSchema,
  runSettingsResponseSchema,
  setAutonomyRequestSchema,
  setDefaultBranchRequestSchema,
  setDefaultBranchResponseSchema,
  setTaskOwnerRequestSchema,
  setupGuideResponseSchema,
  shadowBatchesResponseSchema,
  shadowBatchResponseSchema,
  skippedTicketsResponseSchema,
  startDiscoveryResponseSchema,
  startHistoryBootstrapRequestSchema,
  startHistoryBootstrapResponseSchema,
  startShadowBatchRequestSchema,
  startShadowBatchResponseSchema,
  startTaskResponseSchema,
  steerRunRequestSchema,
  steerRunResponseSchema,
  submitFeedbackRequestSchema,
  takeOverRequestSchema,
  takeOverResponseSchema,
  taskAskListSchema,
  taskAuditPageSchema,
  taskBreakdownSchema,
  taskCommandResponseSchema,
  taskDetailResponseSchema,
  taskLimitRequestSchema,
  taskLimitResponseSchema,
  tasksResponseSchema,
  telegramLinkIssuedSchema,
  testIntegrationResponseSchema,
  testNotificationChannelResponseSchema,
  ticketSearchResponseSchema,
  ticketStatusesResponseSchema,
  updateProjectConfigRequestSchema,
  versionResponseSchema,
  workerClaimPolicyRequestSchema,
  workerClaimPolicyResponseSchema,
  workerDeviceDecisionRequestSchema,
  workerDeviceDecisionResponseSchema,
  workerDeviceLookupRequestSchema,
  workerDeviceLookupResponseSchema,
  workerSessionClaimScopeResponseSchema,
  workersResponseSchema,
} from '@platform/contracts';
import * as z from 'zod';
import type { ApiClient } from './http.js';

/**
 * Command responses.
 *
 * technical/08 fixes the *request* of every command and leaves the response open (some return the
 * updated resource, some an acknowledgement), so there is nothing to parse against and pretending
 * otherwise would reject a legal answer. The requests are parsed — see `command` below — because
 * those the contract does fix.
 */
const acknowledgedSchema = z.unknown();

export interface Endpoints {
  readonly version: () => Promise<z.output<typeof versionResponseSchema>>;
  readonly orgUsers: () => Promise<z.output<typeof orgUsersResponseSchema>>;
  /** `GET /api/org/users/invites` — every invite link and its state; admin. Never a token. */
  readonly orgInvites: () => Promise<z.output<typeof inviteListSchema>>;
  /**
   * `POST /api/org/users/invites` — a one-time link; the answer's `url` is the only time the token
   * is shown. No `Idempotency-Key` (TD-022's 2026-11-26 amendment, item 6): a double submit makes
   * two links, each revocable.
   */
  readonly createInvite: (
    body: z.input<typeof createInviteRequestSchema>,
  ) => Promise<z.output<typeof inviteCreatedSchema>>;
  /** `POST /api/org/users/invites/:id/revoke`. */
  readonly revokeInvite: (inviteId: string) => Promise<z.output<typeof inviteSummarySchema>>;
  /**
   * `GET /api/org/notification-channels` — one entry per shipped notification provider and its
   * channel (S-31.1); a credential reads `{set, updated_at}`, never a value. Admin.
   */
  readonly notificationChannels: () => Promise<z.output<typeof notificationChannelsResponseSchema>>;
  /**
   * `POST /api/org/notification-channels` — the one request that carries a pasted credential
   * (BD-036). Under the caller's intent key, so a double submit is one channel.
   */
  readonly createNotificationChannel: (
    body: z.input<typeof createNotificationChannelRequestSchema>,
    idempotencyKey?: string,
  ) => Promise<z.output<typeof notificationChannelWriteResponseSchema>>;
  /** `PATCH /api/org/notification-channels/:id` — a credential left out keeps its value. */
  readonly updateNotificationChannel: (
    channelId: string,
    body: z.input<typeof patchNotificationChannelRequestSchema>,
  ) => Promise<z.output<typeof notificationChannelWriteResponseSchema>>;
  /** `DELETE /api/org/notification-channels/:id` — retire: credentials destroyed. */
  readonly retireNotificationChannel: (
    channelId: string,
  ) => Promise<z.output<typeof retireNotificationChannelResponseSchema>>;
  /** `POST /api/org/notification-channels/:id/test` — the administrator's *Send test*. */
  readonly testNotificationChannel: (
    channelId: string,
  ) => Promise<z.output<typeof testNotificationChannelResponseSchema>>;
  /**
   * `POST /api/me/email-verification` — send the signed-in person the link that verifies their own
   * address (S-31.2). The link travels by email only; the answer names the address and its lifetime.
   */
  readonly requestEmailVerification: () => Promise<
    z.output<typeof emailVerificationRequestedSchema>
  >;
  /** `GET /api/org/notification-channels/setup-guides/:provider` — the provider's guide. */
  readonly notificationSetupGuide: (
    provider: string,
  ) => Promise<z.output<typeof setupGuideResponseSchema>>;
  /**
   * `GET /api/me/notification-preferences` — the caller's own notification matrix and their state
   * on each channel (S-31.5).
   */
  readonly myNotificationPreferences: () => Promise<
    z.output<typeof notificationPreferencesResponseSchema>
  >;
  /** `PUT /api/me/notification-preferences` — the cells to set; a cell left out keeps its value. */
  readonly setMyNotificationPreferences: (
    body: z.input<typeof putNotificationPreferencesRequestSchema>,
  ) => Promise<z.output<typeof notificationPreferencesResponseSchema>>;
  /** `POST /api/me/notifications/test` — a test to the caller on each channel they are reached on. */
  readonly testMyNotifications: () => Promise<
    z.output<typeof personalNotificationTestResponseSchema>
  >;
  /** `GET /api/me/notification-quiet-hours` — the caller's quiet window and what it holds (S-31.6). */
  readonly myQuietHours: () => Promise<z.output<typeof notificationQuietHoursResponseSchema>>;
  /** `PUT /api/me/notification-quiet-hours` — sets the window, or `null` removes it (S-31.6). */
  readonly setMyQuietHours: (
    body: z.input<typeof putNotificationQuietHoursRequestSchema>,
  ) => Promise<z.output<typeof notificationQuietHoursResponseSchema>>;
  /**
   * `GET /api/org/identities` — who each provider account is (WP-31's route, WP-43's screen). The
   * list is what turns a click in Slack or a comment in Jira from `unmapped_identity` into a person.
   */
  readonly orgIdentities: () => Promise<z.output<typeof identityMappingListSchema>>;
  /**
   * `GET /api/org/identities/candidates` — accounts the platform refused as `unmapped_identity` that
   * nobody has mapped since (WP-44, PROGRESS backlog 198). A proposal for the mapping form, never a
   * write.
   */
  readonly identityCandidates: () => Promise<z.output<typeof identityCandidateListSchema>>;
  /**
   * `DELETE /api/org/identities/:provider/:external_id` (S-26.6) — an administrator unlinks a
   * provider account, a person's or a machine's, whoever linked it.
   */
  readonly unlinkOrgIdentity: (
    provider: string,
    externalId: string,
  ) => Promise<z.output<typeof identityUnlinkedSchema>>;
  /**
   * *Settings → Your accounts* (S-26.6's routes, S-26.8a's screen): a person links their own
   * tracker or git account, proven by the provider's authenticated comment author and confirmed by
   * them — never typed, never matched by email.
   *
   * `POST /api/me/identity-links` answers the one-time code **once**; `GET` answers its status and
   * matches, never the code.
   */
  readonly issueIdentityLinkCode: () => Promise<z.output<typeof identityLinkCodeIssuedSchema>>;
  readonly identityLinkState: () => Promise<z.output<typeof identityLinkStateSchema>>;
  /** `POST /api/me/identity-links/read` — *I wrote it on …*: read that ticket's or merge request's comments now. */
  readonly readIdentityLinkThread: (
    body: z.input<typeof identityLinkThreadRequestSchema>,
  ) => Promise<z.output<typeof identityLinkThreadResponseSchema>>;
  /** `POST /api/me/identity-links/matches/:match_id/confirm` — the link; needs an `Idempotency-Key`. */
  readonly confirmIdentityLink: (
    matchId: string,
    idempotencyKey: string,
  ) => Promise<z.output<typeof identityLinkConfirmedSchema>>;
  /** `GET /api/me/identities` — the caller's own linked accounts. */
  readonly myIdentities: () => Promise<z.output<typeof myIdentityListSchema>>;
  /**
   * `GET /api/me/notification-addresses` — the caller's link to each notification channel that
   * needs one (S-31.3: Telegram), never the address itself.
   */
  readonly myNotificationAddresses: () => Promise<
    z.output<typeof myNotificationAddressesResponseSchema>
  >;
  /**
   * `POST /api/me/notification-addresses/telegram` — *Connect Telegram*: the one-time deep link,
   * answered **once**; the server keeps only its SHA-256.
   */
  readonly connectTelegram: () => Promise<z.output<typeof telegramLinkIssuedSchema>>;
  /** `DELETE /api/me/identities/:provider/:external_id` — the caller unlinks one of their own. */
  readonly unlinkMyIdentity: (
    provider: string,
    externalId: string,
  ) => Promise<z.output<typeof identityUnlinkedSchema>>;
  /**
   * `GET /api/org/dead-letters` — events whose dispatch spent its attempt bound (WP-95, backlog
   * 126). Admin only; `error` arrives redacted and bounded, and is rendered as text.
   */
  readonly deadLetters: (query: {
    readonly cursor?: string;
  }) => Promise<z.output<typeof deadLettersResponseSchema>>;
  /**
   * `GET /api/org/failed-jobs` — the jobs pg-boss gave up on after their last retry (WP-108,
   * backlog 325). Admin only; `error` arrives redacted and bounded, and is rendered as text. A read,
   * never a re-queue.
   */
  readonly failedJobs: (query: {
    /** The `next_cursor` of the previous page (WP-114, PROGRESS backlog 324); omitted, the newest. */
    readonly cursor?: string;
  }) => Promise<z.output<typeof failedJobsResponseSchema>>;
  /**
   * `POST /api/org/dead-letters/:position/requeue` — serve one dead-lettered event again. Carries
   * an `Idempotency-Key`, so a double-clicked Re-queue is one re-queue and one audit row.
   */
  readonly requeueDeadLetter: (
    position: number,
    idempotencyKey?: string,
  ) => Promise<z.output<typeof requeueDeadLetterResponseSchema>>;
  /**
   * `GET /api/workers` — the caller's registered workers, or every one for an administrator
   * (WP-280). `scope` says which.
   */
  readonly workers: () => Promise<z.output<typeof workersResponseSchema>>;
  /**
   * `GET /api/workers/:id/claim-scope` — what your machine's card may offer (BD-035): every project
   * where you are `member`+ — the ones you do not see included, so a narrowed worker can be widened
   * — each with its execution setting, and `unassigned_has_taker` for this machine. Your own worker
   * only (`404` otherwise).
   */
  readonly workerClaimScope: (
    workerId: string,
  ) => Promise<z.output<typeof workerSessionClaimScopeResponseSchema>>;
  /**
   * `POST /api/workers/device/lookup` — what a pending device code's machine sent (address, user
   * agent, age) before anybody decides it (WP-280, TD-031 §10c). A read sent as a POST, so the code
   * is never in a URL; rendered as text.
   */
  readonly workerDevice: (
    userCode: string,
  ) => Promise<z.output<typeof workerDeviceLookupResponseSchema>>;
  /** `POST /api/workers/device/approve` — approve (naming the machine) or deny a device code. */
  readonly decideWorkerDevice: (
    body: z.input<typeof workerDeviceDecisionRequestSchema>,
  ) => Promise<z.output<typeof workerDeviceDecisionResponseSchema>>;
  /**
   * `PUT /api/workers/:id/claim-policy` — what the machine takes (S-26.4, the M26 UX spec § 1):
   * its own user only (`403 claim_policy_owner_only` for an administrator, `404` for anybody
   * else); `422 claim_scope_empty` / `project_not_eligible`. A repeat answers `performed: false`.
   */
  readonly setWorkerClaimPolicy: (
    workerId: string,
    body: z.input<typeof workerClaimPolicyRequestSchema>,
  ) => Promise<z.output<typeof workerClaimPolicyResponseSchema>>;
  /** `GET /api/me/task-limit` — your limit on tasks in flight and what counts toward it (S-28.6). */
  readonly myTaskLimit: () => Promise<z.output<typeof myTaskLimitResponseSchema>>;
  /** `PUT /api/me/task-limit` — set your own; `422 task_limit_above_maximum` above the organisation's. */
  readonly setMyTaskLimit: (
    body: z.input<typeof taskLimitRequestSchema>,
  ) => Promise<z.output<typeof taskLimitResponseSchema>>;
  /** `GET /api/org/task-limits` — every person's limit, an administrator's read (S-28.6). */
  readonly orgTaskLimits: () => Promise<z.output<typeof orgTaskLimitsResponseSchema>>;
  /** `PUT /api/org/users/:id/task-limit` — set a person's, an administrator's write (S-28.6). */
  readonly setUserTaskLimit: (
    userId: string,
    body: z.input<typeof taskLimitRequestSchema>,
  ) => Promise<z.output<typeof taskLimitResponseSchema>>;
  /** `DELETE /api/workers/:id` — revoke; a repeat answers `performed: false`. */
  readonly revokeWorker: (workerId: string) => Promise<z.output<typeof revokeWorkerResponseSchema>>;
  /** The newest refused or ignored inbound deliveries of one integration (WP-44, backlog 198). */
  readonly refusedDeliveries: (
    integrationId: string,
  ) => Promise<z.output<typeof refusedDeliveriesResponseSchema>>;
  readonly orgAudit: (query: {
    readonly cursor?: string;
    readonly limit?: number;
    readonly entity_type?: string;
  }) => Promise<z.output<typeof orgAuditResponseSchema>>;
  /**
   * The organisation's delivery statistics (WP-41, product/16).
   *
   * `range` and `bucket` are omitted rather than defaulted here: the server's defaults are the
   * contract, and a second copy of them in the client is a second thing to drift.
   */
  readonly orgStats: (query?: {
    readonly range?: string;
    readonly bucket?: string;
    readonly project_id?: string;
  }) => Promise<z.output<typeof orgStatsResponseSchema>>;
  readonly agents: () => Promise<z.output<typeof agentsResponseSchema>>;
  /** `GET /api/org/models` (WP-159): the model ids *Retry run* offers, from `price_list`. */
  readonly orgModels: () => Promise<z.output<typeof orgModelsResponseSchema>>;
  readonly inbox: () => Promise<z.output<typeof inboxResponseSchema>>;
  /**
   * `GET /api/org/feedback` (M32 S-32.2, TD-041): the feedback of the projects the caller sees and
   * maintains, newest first, with the unhandled count the Inbox badge adds.
   */
  readonly orgFeedback: (query: {
    readonly state?: 'unhandled' | 'all';
    readonly project_id?: string;
    readonly cursor?: string;
  }) => Promise<z.output<typeof orgFeedbackResponseSchema>>;
  /** `POST /api/feedback/:id/handled` — mark it handled, or `{ undo: true }` to clear the mark. */
  readonly markFeedbackHandled: (
    feedbackId: string,
    body: z.input<typeof markFeedbackHandledRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof markFeedbackHandledResponseSchema>>;
  readonly integrations: () => Promise<z.output<typeof integrationsResponseSchema>>;
  /**
   * `GET /api/integrations/providers` — the providers this build ships and the fields each one asks
   * for, read off the provider's own schema by the server (WP-100). The create form renders from
   * it, so no copy of a schema lives in this bundle.
   */
  readonly integrationProviders: () => Promise<z.output<typeof integrationProvidersResponseSchema>>;
  readonly integrationSetupGuide: (
    integrationId: string,
  ) => Promise<z.output<typeof setupGuideResponseSchema>>;
  readonly projects: () => Promise<z.output<typeof projectsResponseSchema>>;
  readonly projectConfig: (
    projectId: string,
  ) => Promise<z.output<typeof effectiveConfigResponseSchema>>;
  readonly projectReadiness: (
    projectId: string,
  ) => Promise<z.output<typeof readinessResponseSchema>>;
  /** `GET …/rediscovery` (WP-94): whether discovery may run again, and its ceiling. */
  readonly rediscoveryGate: (
    projectId: string,
  ) => Promise<z.output<typeof rediscoveryGateResponseSchema>>;
  readonly projectBudgets: (projectId: string) => Promise<z.output<typeof budgetsResponseSchema>>;
  /** `GET …/spend` (S-25.7): one budget window's booked cost per stage and its top tasks. */
  readonly projectSpend: (
    projectId: string,
    window: BudgetWindow,
  ) => Promise<z.output<typeof projectSpendResponseSchema>>;
  readonly orgBudgets: () => Promise<z.output<typeof budgetsResponseSchema>>;
  /** `GET /api/org` — the organisation settings document (WP-93). */
  readonly orgSettings: () => Promise<z.output<typeof orgSettingsResponseSchema>>;
  readonly projectAutonomy: (projectId: string) => Promise<z.output<typeof autonomyResponseSchema>>;
  readonly projectAudit: (
    projectId: string,
  ) => Promise<z.output<typeof projectAuditResponseSchema>>;
  /** WP-34, product/10:20 — the project's shadow batches and whether another may start. */
  readonly shadowBatches: (
    projectId: string,
  ) => Promise<z.output<typeof shadowBatchesResponseSchema>>;
  readonly shadowBatch: (batchId: string) => Promise<z.output<typeof shadowBatchResponseSchema>>;
  readonly startShadowBatch: (
    projectId: string,
    body: z.input<typeof startShadowBatchRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof startShadowBatchResponseSchema>>;
  /** WP-35, product/06 step 3b — the batches, the gate and the estimate for a given N. */
  readonly historyBootstraps: (
    projectId: string,
    mergeRequests: number | null,
  ) => Promise<z.output<typeof historyBootstrapsResponseSchema>>;
  readonly startHistoryBootstrap: (
    projectId: string,
    body: z.input<typeof startHistoryBootstrapRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof startHistoryBootstrapResponseSchema>>;
  /**
   * WP-122, product/04's manual Start: record a ticket as matched by hand. `202` names the match;
   * the task is intake's to create, so the board learns of it on the project's topic.
   */
  readonly startTask: (
    projectId: string,
    body: z.input<typeof createTaskRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof startTaskResponseSchema>>;
  readonly projectTasks: (
    projectId: string,
    query?: {
      readonly state?: string;
      readonly limit?: number;
      readonly cursor?: string;
      /** S-26.1's owner filter, the board's *Mine* and *Unassigned* (S-26.8b). */
      readonly owner?: 'me' | 'none';
    },
  ) => Promise<z.output<typeof tasksResponseSchema>>;
  readonly task: (taskId: string) => Promise<z.output<typeof taskDetailResponseSchema>>;
  /**
   * `GET /api/tasks/:id/pipeline` (S-23.15): the task's compiled stage graph — its frozen pipeline,
   * the nodes and the transitions the interpreter would take. The flow canvas (S-23.5) draws it.
   */
  readonly taskPipeline: (taskId: string) => Promise<z.output<typeof pipelineGraphSchema>>;
  /**
   * `GET /api/projects/:id/pipeline[?template=]` (S-23.15): one template's graph, or every enabled
   * template's, as a task started now would run it.
   */
  readonly projectPipelines: (
    projectId: string,
    template?: string,
  ) => Promise<z.output<typeof projectPipelinesResponseSchema>>;
  /**
   * One artifact's body (WP-52). It is model output — rendered as React text nodes, never as
   * markup and never as a link (BD-022, `ui/untrusted.tsx`).
   */
  readonly artifact: (artifactId: string) => Promise<z.output<typeof artifactBodyResponseSchema>>;
  readonly run: (runId: string) => Promise<z.output<typeof runReadResponseSchema>>;
  readonly runMessages: (
    runId: string,
    query?: { readonly after?: number; readonly limit?: number },
  ) => Promise<z.output<typeof runMessagesResponseSchema>>;
  readonly runPrompt: (runId: string) => Promise<z.output<typeof runPromptResponseSchema>>;
  readonly runContextPack: (runId: string) => Promise<z.output<typeof contextPackRecordSchema>>;
  /**
   * The configuration the run was planned with (WP-112): the stored snapshot and its hash, or a
   * `409 settings_not_recorded` for a run created before WP-91 — which the screen says in words.
   */
  readonly runSettings: (runId: string) => Promise<z.output<typeof runSettingsResponseSchema>>;
  /** The run's steer and take-over commands and what became of each (WP-85). */
  readonly runCommandLog: (runId: string) => Promise<z.output<typeof runCommandsResponseSchema>>;
  readonly kbTree: (projectId: string) => Promise<z.output<typeof kbTreeResponseSchema>>;
  readonly kbDoc: (
    projectId: string,
    path: string,
  ) => Promise<z.output<typeof kbDocResponseSchema>>;
  readonly kbProposals: (projectId: string) => Promise<z.output<typeof kbProposalsResponseSchema>>;
  /**
   * `GET /api/projects/:id/kb/health` — the newest knowledge health report (WP-57's read, WP-95's
   * screen, PROGRESS backlog 37). A project no pass has reported on answers `409
   * kb_health_not_reported`, which the screen tells apart from a report with no findings.
   */
  readonly kbHealth: (projectId: string) => Promise<z.output<typeof kbHealthResponseSchema>>;
  readonly projectBindings: (
    projectId: string,
  ) => Promise<z.output<typeof projectBindingsResponseSchema>>;
  /**
   * `GET /api/projects/:id/ticket-statuses` — the tracker's statuses, the only names a lifecycle
   * slot's pick list offers (WP-181's read, WP-182's caller; BD-031 ruling 7). A maintainer's read:
   * `409 no_task_management_binding` without a tracker, `503 lifecycle_statuses_unavailable` when
   * the tracker cannot be read — never an empty list.
   */
  readonly ticketStatuses: (
    projectId: string,
  ) => Promise<z.output<typeof ticketStatusesResponseSchema>>;
  /**
   * `GET /api/projects/:id/ticket-search?q=` — the *Start a ticket* typeahead's suggestions from
   * the project's tracker (`task.create`, like the start). `409 no_task_management_binding` /
   * `ticket_search_unsupported` and `503 ticket_search_unavailable` mean "no suggestions"; the
   * dialog then offers the plain key. `signal` aborts a superseded keystroke's request.
   */
  readonly ticketSearch: (
    projectId: string,
    query: string,
    signal?: AbortSignal,
  ) => Promise<z.output<typeof ticketSearchResponseSchema>>;
  /**
   * `GET /api/projects/:id/skipped-tickets` (S-28.5) — the newest tickets intake did not start, and
   * why, so a person can see why a labelled ticket did not become a task. A project member's read.
   */
  readonly skippedTickets: (
    projectId: string,
  ) => Promise<z.output<typeof skippedTicketsResponseSchema>>;
  /**
   * `GET /api/projects/:id/ci/manual-jobs` — the manual CI jobs seen in the project's recent task
   * pipelines (S-28.7), what the *Manual CI jobs* card offers a choice for. A maintainer's read:
   * `409 no_git_binding` without a git host, `503 manual_jobs_unavailable` when it cannot be read.
   */
  readonly manualJobsSeen: (
    projectId: string,
  ) => Promise<z.output<typeof manualJobsSeenResponseSchema>>;
  /**
   * `GET /api/projects/:id/owner-candidates?task_id=` — the people *Assign…* offers (S-26.1's
   * follow-up, S-26.8b's picker): exactly those the owner command accepts, by name, each with
   * `writes_back` for that task. A maintainer's read: a member is `403`.
   */
  readonly ownerCandidates: (
    projectId: string,
    taskId: string,
  ) => Promise<z.output<typeof ownerCandidatesResponseSchema>>;

  /**
   * The onboarding wizard's commands (WP-21, product/06).
   *
   * Unlike the task and run commands below, these **parse their answer**: technical/08 leaves a
   * command's response open, and these four fix one — the project that was created, the health of
   * an integration, the bindings that are now in force, the task a discovery run belongs to. A
   * wizard that could not read what it just made would have nothing to show the next step.
   */
  readonly createProject: (
    body: z.input<typeof createProjectRequestSchema>,
    /** The caller's intent key (`app/idempotency.ts`); omitted, a fresh one is minted per request. */
    idempotencyKey?: string,
  ) => Promise<z.output<typeof projectRecordSchema>>;
  readonly createIntegration: (
    body: z.input<typeof createIntegrationRequestSchema>,
    idempotencyKey?: string,
  ) => Promise<{ readonly id: string; readonly provider: string; readonly name: string }>;
  readonly testIntegration: (
    integrationId: string,
  ) => Promise<z.output<typeof testIntegrationResponseSchema>>;
  /**
   * `PATCH /api/integrations/:id` — set and remove keys of an integration's non-secret
   * configuration (WP-100); the repair a `config_refusal` names. No `Idempotency-Key`: the same
   * body twice is the same document, and the route says so.
   */
  readonly patchIntegration: (
    integrationId: string,
    body: z.input<typeof patchIntegrationRequestSchema>,
  ) => Promise<z.output<typeof integrationSummarySchema>>;
  /**
   * `POST /api/integrations/:id/secrets` — re-seal credentials from environment variables the
   * server reads (WP-114, PROGRESS backlog 331). Names, never values; `Idempotency-Key` per intent.
   */
  readonly resealIntegrationSecrets: (
    integrationId: string,
    body: z.input<typeof resealIntegrationSecretsRequestSchema>,
    idempotencyKey?: string,
  ) => Promise<z.output<typeof resealIntegrationSecretsResponseSchema>>;
  /**
   * `DELETE /api/integrations/:id` — retire: the credentials are destroyed and the row is kept for
   * the audit (WP-114). Idempotent by itself: a repeat answers `performed: false`.
   */
  readonly retireIntegration: (
    integrationId: string,
  ) => Promise<z.output<typeof retireIntegrationResponseSchema>>;
  readonly putProjectBindings: (
    projectId: string,
    body: z.input<typeof putProjectBindingsRequestSchema>,
  ) => Promise<z.output<typeof projectBindingsResponseSchema>>;
  readonly updateProjectConfig: (
    projectId: string,
    body: z.input<typeof updateProjectConfigRequestSchema>,
  ) => Promise<{ readonly hash: string; readonly autonomy_level: string }>;
  readonly startDiscovery: (
    projectId: string,
    idempotencyKey?: string,
  ) => Promise<z.output<typeof startDiscoveryResponseSchema>>;
  /**
   * `POST …/rediscovery` (WP-94, Q107 (a)): a maintainer's re-evaluate — a new discovery run, so
   * the key is required (a repeat would spend a second budget).
   */
  readonly startRediscovery: (
    projectId: string,
    idempotencyKey: string,
  ) => Promise<z.output<typeof startDiscoveryResponseSchema>>;
  /**
   * `POST …/interview` (WP-64): the wizard's step 3. It creates proposals, so the key is required
   * and belongs to the intent — the same answers pressed twice are one interview.
   */
  readonly recordInterview: (
    projectId: string,
    body: z.input<typeof businessInterviewRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof businessInterviewResponseSchema>>;
  /**
   * `POST …/config/export` (WP-63, Q94 (c)): propose the settings as `.agentic/config.yml` in a
   * merge request. It creates a branch, so the key is required and belongs to the intent.
   */
  readonly exportProjectConfig: (
    projectId: string,
    body: z.input<typeof exportProjectConfigRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof exportProjectConfigResponseSchema>>;
  /** `POST …/config/refresh` (WP-63): re-read the repository's own file from the default branch. */
  readonly refreshProjectConfig: (
    projectId: string,
  ) => Promise<z.output<typeof refreshProjectConfigResponseSchema>>;

  /**
   * The settings commands (WP-30). Each takes the caller's `Idempotency-Key` — the key belongs to
   * the user's *intent* and only the call site that owns the intent knows when one ends
   * (`app/idempotency.ts`, PROGRESS backlog 53).
   */
  readonly setProjectAutonomy: (
    projectId: string,
    body: z.input<typeof setAutonomyRequestSchema>,
    idempotencyKey: string,
  ) => Promise<void>;
  /** `GET /api/projects/:id/repository` — the stored default branch and the provider's (WP-139). */
  readonly projectRepository: (
    projectId: string,
  ) => Promise<z.output<typeof projectRepositoryResponseSchema>>;
  /**
   * `PUT /api/projects/:id/default-branch` — a maintainer changes the branch runs check out and
   * merge requests target (WP-139); `409 project_has_live_tasks` while a task is not finished.
   */
  /**
   * WP-278: where the project's agent runs execute (TD-031 decision 8). With `workerId` (BACKLOG
   * 1456, the Workers screen's consequence line) `others_take_unassigned` is asked **for that
   * machine**: the server or any other machine, its owner's others included; `404` for a worker the
   * workers read does not list to the caller.
   */
  readonly projectExecution: (
    projectId: string,
    workerId?: string,
  ) => Promise<z.output<typeof projectExecutionResponseSchema>>;
  readonly setProjectExecution: (
    projectId: string,
    body: z.input<typeof putProjectExecutionRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof putProjectExecutionResponseSchema>>;
  readonly setDefaultBranch: (
    projectId: string,
    body: z.input<typeof setDefaultBranchRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof setDefaultBranchResponseSchema>>;
  readonly putProjectBudget: (
    projectId: string,
    body: z.input<typeof putBudgetsRequestSchema>,
    idempotencyKey: string,
  ) => Promise<void>;
  readonly putOrgBudget: (
    body: z.input<typeof putBudgetsRequestSchema>,
    idempotencyKey: string,
  ) => Promise<void>;
  /**
   * `PATCH /api/org` — replace (or, `null`, remove) sections of the organisation settings document
   * (WP-93). Admin only; `Idempotency-Key` optional on the server and sent here, like every
   * settings write.
   */
  readonly patchOrgSettings: (
    body: z.input<typeof patchOrgSettingsRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof patchOrgSettingsResponseSchema>>;
  /**
   * `POST /api/org/identities` — an admin states that a provider account is a person, or a
   * machine. An upsert on `(provider, external_id)` with **no** `Idempotency-Key`: the route says
   * why (a repeat writes the same row, and re-mapping an account is the operation, not a conflict).
   */
  readonly mapIdentity: (
    body: z.input<typeof createIdentityMappingRequestSchema>,
  ) => Promise<z.output<typeof identityMappingSchema>>;

  // Commands (technical/08 § Principles: imperative names, audited).
  /** The ask-the-task thread and the task's own audit trail (WP-31, product/10:57). */
  readonly taskAsks: (taskId: string) => Promise<z.output<typeof taskAskListSchema>>;
  readonly taskAudit: (taskId: string) => Promise<z.output<typeof taskAuditPageSchema>>;
  /**
   * Ask this task a question. Carries the caller's `Idempotency-Key` because the server requires
   * one: a repeat would start a second run the project pays for.
   */
  readonly askTask: (
    taskId: string,
    body: z.input<typeof askTaskRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof askTaskResponseSchema>>;
  readonly pauseTask: (
    taskId: string,
    body: z.input<typeof pauseTaskRequestSchema>,
  ) => Promise<void>;
  readonly resumeTask: (
    taskId: string,
    body: z.input<typeof resumeTaskRequestSchema>,
  ) => Promise<void>;
  readonly cancelTask: (
    taskId: string,
    body: z.input<typeof cancelTaskRequestSchema>,
  ) => Promise<void>;
  /** S-28.10: Retry the ticket status move the tracker refused (*ticket status out of sync*). */
  readonly retryTicketSync: (
    taskId: string,
    body: z.input<typeof retryTicketSyncRequestSchema>,
  ) => Promise<void>;
  /** WP-131 review round 1: raise this task's own cap; idempotent, it is a decision made once. */
  readonly raiseTaskBudget: (
    taskId: string,
    body: z.input<typeof raiseTaskBudgetRequestSchema>,
  ) => Promise<void>;
  readonly answerQuestion: (
    taskId: string,
    questionId: string,
    body: z.input<typeof answerQuestionRequestSchema>,
  ) => Promise<void>;
  readonly decideApproval: (
    taskId: string,
    approvalId: string,
    body: z.input<typeof decideApprovalRequestSchema>,
  ) => Promise<void>;
  /** Backlog 494: what the retry did — the attempt it entered and the run it stopped. */
  readonly retryStage: (
    taskId: string,
    body: z.input<typeof retryStageRequestSchema>,
  ) => Promise<z.output<typeof retryStageResponseSchema>>;
  readonly returnToStage: (
    taskId: string,
    body: z.input<typeof returnToStageRequestSchema>,
  ) => Promise<void>;
  readonly reworkStage: (
    taskId: string,
    body: z.input<typeof reworkRequestSchema>,
  ) => Promise<void>;
  readonly submitFeedback: (
    taskId: string,
    body: z.input<typeof submitFeedbackRequestSchema>,
  ) => Promise<void>;
  /**
   * `POST /api/tasks/:id/take-over` — product/19 §19 (WP-27's route, WP-44's caller). The answer is
   * **parsed**, because its whole value is in it: the branch, the session, the resume lines and what
   * became of the workspace. The key is the caller's intent (`app/idempotency.ts`); the route
   * accepts none, and a repeat is refused by the aggregate (`paused → paused` has no edge).
   */
  readonly takeOverTask: (
    taskId: string,
    body: z.input<typeof takeOverRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof takeOverResponseSchema>>;
  /**
   * `POST /api/tasks/:id/hand-back`. The key is **required** by the route: a hand-back creates a
   * stage attempt and a run, so a double-clicked button would start two.
   */
  /**
   * `POST /api/tasks/:id/owner` (S-26.1; S-26.8b's *Take it* and *Unassign*). The key is
   * **required** by the route: an assignment is a decision made once, and the caller's per-intent
   * key (`app/idempotency.ts`) makes a retry answer from the attempt that performed it.
   */
  readonly setTaskOwner: (
    taskId: string,
    body: z.input<typeof setTaskOwnerRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof taskCommandResponseSchema>>;
  readonly handBackTask: (
    taskId: string,
    body: z.input<typeof handBackRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof taskCommandResponseSchema>>;
  /** The epic split's queue (WP-40's route, WP-44's panel), with whether this caller may decide. */
  readonly taskBreakdown: (taskId: string) => Promise<z.output<typeof taskBreakdownSchema>>;
  /**
   * Accept or reject some children. The key is **required**: accepting files tickets in somebody
   * else's tracker, and a repeat would file them twice.
   */
  readonly decideBreakdown: (
    taskId: string,
    body: z.input<typeof decideBreakdownRequestSchema>,
    idempotencyKey: string,
  ) => Promise<z.output<typeof decideBreakdownResponseSchema>>;
  /**
   * `POST /api/runs/:id/steer` — **accepted**, then applied or refused by the process holding the
   * run (WP-85, TD-028 decision 9): the answer names the recorded command, never a delivery.
   */
  readonly steerRun: (
    runId: string,
    body: z.input<typeof steerRunRequestSchema>,
  ) => Promise<z.output<typeof steerRunResponseSchema>>;
  readonly retryRun: (runId: string, body: z.input<typeof retryRunRequestSchema>) => Promise<void>;
  /**
   * `POST /api/runs/:id/cancel` — TD-028 decision 11 (WP-101): `command_id` names the stop recorded
   * for the process holding the run (`202`, the run still reads `running`), or is `null` when the
   * record was ended in place (`200`).
   */
  readonly cancelRun: (
    runId: string,
    body: z.input<typeof cancelRunRequestSchema>,
  ) => Promise<z.output<typeof cancelRunResponseSchema>>;
  readonly decideKbProposal: (
    projectId: string,
    proposalId: string,
    body: z.input<typeof decideKbProposalRequestSchema>,
  ) => Promise<void>;
}

/** Encodes one path segment. A ticket key or a KB path is untrusted input (BD-022). */
const seg = (value: string): string => encodeURIComponent(value);

/**
 * The run's transcript as a file (WP-44, Q93): a JSONL rendering of `run_messages`, served as an
 * attachment and read through the same projection as `/messages`. A **path**, not a function of
 * the client: a browser downloads it by following a link, which carries the session cookie that a
 * `fetch` would have to re-implement as a blob. Rendered only through `ui/untrusted.tsx`'s
 * `DownloadLink` (the one module that writes a URL attribute).
 */
export const transcriptDownloadPath = (runId: string): string =>
  `/api/runs/${seg(runId)}/transcript.jsonl`;

/**
 * The task's record as one JSON document — `GET /api/tasks/:id/export` (WP-112), product/09's
 * *"Export as JSON per task"*. A **path** for `DownloadLink`, for `transcriptDownloadPath`'s reason
 * (WP-122, PROGRESS backlog 381).
 */
export const taskExportPath = (taskId: string): string => `/api/tasks/${seg(taskId)}/export`;

/** The workspace tarball a take-over exported for this run, when it asked for one (WP-44). */
export const exportDownloadPath = (runId: string): string => `/api/runs/${seg(runId)}/export.tar`;

export const createEndpoints = (client: ApiClient): Endpoints => {
  /**
   * Sends a command, with its body parsed by the schema contracts publishes for it first.
   *
   * A request that does not match is a bug in this app, and finding it here — with the field name
   * — beats finding it as a 400 whose `details` the user is shown.
   */
  const command = async <TSchema extends z.ZodType>(
    path: string,
    schema: TSchema,
    body: z.input<TSchema>,
    idempotent = false,
  ): Promise<void> => {
    await client.command(path, {
      schema: acknowledgedSchema,
      body: schema.parse(body) as unknown,
      idempotent,
    });
  };

  return {
    version: () => client.get('/api/version', { schema: versionResponseSchema }),
    orgUsers: () => client.get('/api/org/users', { schema: orgUsersResponseSchema }),
    orgInvites: () => client.get('/api/org/users/invites', { schema: inviteListSchema }),
    createInvite: (body) =>
      client.command('/api/org/users/invites', {
        schema: inviteCreatedSchema,
        body: createInviteRequestSchema.parse(body),
      }),
    revokeInvite: (inviteId) =>
      client.command(`/api/org/users/invites/${seg(inviteId)}/revoke`, {
        schema: inviteSummarySchema,
      }),
    notificationChannels: () =>
      client.get('/api/org/notification-channels', { schema: notificationChannelsResponseSchema }),
    createNotificationChannel: (body, idempotencyKey) =>
      client.command('/api/org/notification-channels', {
        schema: notificationChannelWriteResponseSchema,
        body: createNotificationChannelRequestSchema.parse(body),
        idempotent: true,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }),
    updateNotificationChannel: (channelId, body) =>
      client.command(`/api/org/notification-channels/${seg(channelId)}`, {
        method: 'PATCH',
        schema: notificationChannelWriteResponseSchema,
        body: patchNotificationChannelRequestSchema.parse(body),
      }),
    retireNotificationChannel: (channelId) =>
      client.command(`/api/org/notification-channels/${seg(channelId)}`, {
        method: 'DELETE',
        schema: retireNotificationChannelResponseSchema,
      }),
    testNotificationChannel: (channelId) =>
      client.command(`/api/org/notification-channels/${seg(channelId)}/test`, {
        schema: testNotificationChannelResponseSchema,
      }),
    requestEmailVerification: () =>
      client.command('/api/me/email-verification', {
        schema: emailVerificationRequestedSchema,
        body: {},
      }),
    notificationSetupGuide: (provider) =>
      client.get(`/api/org/notification-channels/setup-guides/${seg(provider)}`, {
        schema: setupGuideResponseSchema,
      }),
    myNotificationPreferences: () =>
      client.get('/api/me/notification-preferences', {
        schema: notificationPreferencesResponseSchema,
      }),
    setMyNotificationPreferences: (body) =>
      client.command('/api/me/notification-preferences', {
        method: 'PUT',
        schema: notificationPreferencesResponseSchema,
        body: putNotificationPreferencesRequestSchema.parse(body),
      }),
    testMyNotifications: () =>
      client.command('/api/me/notifications/test', {
        schema: personalNotificationTestResponseSchema,
      }),
    myQuietHours: () =>
      client.get('/api/me/notification-quiet-hours', {
        schema: notificationQuietHoursResponseSchema,
      }),
    setMyQuietHours: (body) =>
      client.command('/api/me/notification-quiet-hours', {
        method: 'PUT',
        schema: notificationQuietHoursResponseSchema,
        body: putNotificationQuietHoursRequestSchema.parse(body),
      }),
    orgIdentities: () => client.get('/api/org/identities', { schema: identityMappingListSchema }),
    identityCandidates: () =>
      client.get('/api/org/identities/candidates', { schema: identityCandidateListSchema }),
    unlinkOrgIdentity: (provider, externalId) =>
      client.command(`/api/org/identities/${seg(provider)}/${seg(externalId)}`, {
        method: 'DELETE',
        schema: identityUnlinkedSchema,
      }),
    issueIdentityLinkCode: () =>
      client.command('/api/me/identity-links', { schema: identityLinkCodeIssuedSchema }),
    identityLinkState: () =>
      client.get('/api/me/identity-links', { schema: identityLinkStateSchema }),
    readIdentityLinkThread: (body) =>
      client.command('/api/me/identity-links/read', {
        schema: identityLinkThreadResponseSchema,
        body: identityLinkThreadRequestSchema.parse(body),
      }),
    confirmIdentityLink: (matchId, idempotencyKey) =>
      client.command(`/api/me/identity-links/matches/${seg(matchId)}/confirm`, {
        schema: identityLinkConfirmedSchema,
        idempotencyKey,
      }),
    myIdentities: () => client.get('/api/me/identities', { schema: myIdentityListSchema }),
    myNotificationAddresses: () =>
      client.get('/api/me/notification-addresses', {
        schema: myNotificationAddressesResponseSchema,
      }),
    connectTelegram: () =>
      client.command('/api/me/notification-addresses/telegram', {
        schema: telegramLinkIssuedSchema,
      }),
    unlinkMyIdentity: (provider, externalId) =>
      client.command(`/api/me/identities/${seg(provider)}/${seg(externalId)}`, {
        method: 'DELETE',
        schema: identityUnlinkedSchema,
      }),
    refusedDeliveries: (integrationId) =>
      client.get(`/api/integrations/${seg(integrationId)}/refused-deliveries`, {
        schema: refusedDeliveriesResponseSchema,
      }),
    deadLetters: (query) =>
      client.get('/api/org/dead-letters', {
        schema: deadLettersResponseSchema,
        query: { ...query },
      }),
    failedJobs: (query) =>
      client.get('/api/org/failed-jobs', {
        schema: failedJobsResponseSchema,
        query: { ...query },
      }),
    requeueDeadLetter: (position, idempotencyKey) =>
      client.command(`/api/org/dead-letters/${seg(String(position))}/requeue`, {
        schema: requeueDeadLetterResponseSchema,
        body: {},
        idempotent: true,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }),
    workers: () => client.get('/api/workers', { schema: workersResponseSchema }),
    workerClaimScope: (workerId) =>
      client.get(`/api/workers/${seg(workerId)}/claim-scope`, {
        schema: workerSessionClaimScopeResponseSchema,
      }),
    workerDevice: (userCode) =>
      client.command('/api/workers/device/lookup', {
        schema: workerDeviceLookupResponseSchema,
        body: workerDeviceLookupRequestSchema.parse({ user_code: userCode }),
      }),
    decideWorkerDevice: (body) =>
      client.command('/api/workers/device/approve', {
        schema: workerDeviceDecisionResponseSchema,
        body: workerDeviceDecisionRequestSchema.parse(body),
      }),
    setWorkerClaimPolicy: (workerId, body) =>
      client.command(`/api/workers/${seg(workerId)}/claim-policy`, {
        method: 'PUT',
        schema: workerClaimPolicyResponseSchema,
        body: workerClaimPolicyRequestSchema.parse(body),
      }),
    myTaskLimit: () => client.get('/api/me/task-limit', { schema: myTaskLimitResponseSchema }),
    setMyTaskLimit: (body) =>
      client.command('/api/me/task-limit', {
        method: 'PUT',
        schema: taskLimitResponseSchema,
        body: taskLimitRequestSchema.parse(body),
      }),
    orgTaskLimits: () =>
      client.get('/api/org/task-limits', { schema: orgTaskLimitsResponseSchema }),
    setUserTaskLimit: (userId, body) =>
      client.command(`/api/org/users/${seg(userId)}/task-limit`, {
        method: 'PUT',
        schema: taskLimitResponseSchema,
        body: taskLimitRequestSchema.parse(body),
      }),
    revokeWorker: (workerId) =>
      client.command(`/api/workers/${seg(workerId)}`, {
        method: 'DELETE',
        schema: revokeWorkerResponseSchema,
      }),
    orgAudit: (query) =>
      client.get('/api/org/audit', { schema: orgAuditResponseSchema, query: { ...query } }),
    orgStats: (query) =>
      client.get('/api/org/stats', { schema: orgStatsResponseSchema, query: { ...query } }),
    agents: () => client.get('/api/org/agents', { schema: agentsResponseSchema }),
    orgModels: () => client.get('/api/org/models', { schema: orgModelsResponseSchema }),
    inbox: () => client.get('/api/org/inbox', { schema: inboxResponseSchema }),
    orgFeedback: (query) =>
      client.get('/api/org/feedback', { schema: orgFeedbackResponseSchema, query: { ...query } }),
    markFeedbackHandled: (feedbackId, body, idempotencyKey) =>
      client.command(`/api/feedback/${seg(feedbackId)}/handled`, {
        schema: markFeedbackHandledResponseSchema,
        body: markFeedbackHandledRequestSchema.parse(body),
        idempotent: true,
        idempotencyKey,
      }),
    integrations: () => client.get('/api/integrations', { schema: integrationsResponseSchema }),
    integrationProviders: () =>
      client.get('/api/integrations/providers', { schema: integrationProvidersResponseSchema }),
    integrationSetupGuide: (integrationId) =>
      client.get(`/api/integrations/${seg(integrationId)}/setup-guide`, {
        schema: setupGuideResponseSchema,
      }),

    projects: () => client.get('/api/projects', { schema: projectsResponseSchema }),
    projectConfig: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/config`, {
        schema: effectiveConfigResponseSchema,
      }),
    projectReadiness: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/readiness`, { schema: readinessResponseSchema }),
    rediscoveryGate: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/rediscovery`, {
        schema: rediscoveryGateResponseSchema,
      }),
    projectBudgets: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/budgets`, { schema: budgetsResponseSchema }),
    projectSpend: (projectId, window) =>
      client.get(`/api/projects/${seg(projectId)}/spend`, {
        schema: projectSpendResponseSchema,
        query: { window },
      }),
    orgBudgets: () => client.get('/api/org/budgets', { schema: budgetsResponseSchema }),
    orgSettings: () => client.get('/api/org', { schema: orgSettingsResponseSchema }),
    projectAutonomy: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/autonomy`, { schema: autonomyResponseSchema }),
    projectAudit: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/audit`, { schema: projectAuditResponseSchema }),
    shadowBatches: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/shadow-batches`, {
        schema: shadowBatchesResponseSchema,
      }),
    shadowBatch: (batchId) =>
      client.get(`/api/shadow-batches/${seg(batchId)}`, { schema: shadowBatchResponseSchema }),
    startShadowBatch: (projectId, body, idempotencyKey) =>
      client.command(`/api/projects/${seg(projectId)}/shadow-batches`, {
        method: 'POST',
        schema: startShadowBatchResponseSchema,
        body: startShadowBatchRequestSchema.parse(body),
        idempotencyKey,
      }),
    historyBootstraps: (projectId, mergeRequests) =>
      client.get(`/api/projects/${seg(projectId)}/history-bootstraps`, {
        schema: historyBootstrapsResponseSchema,
        ...(mergeRequests === null ? {} : { query: { merge_requests: String(mergeRequests) } }),
      }),
    startHistoryBootstrap: (projectId, body, idempotencyKey) =>
      client.command(`/api/projects/${seg(projectId)}/history-bootstraps`, {
        method: 'POST',
        schema: startHistoryBootstrapResponseSchema,
        body: startHistoryBootstrapRequestSchema.parse(body),
        idempotencyKey,
      }),
    startTask: (projectId, body, idempotencyKey) =>
      client.command(`/api/projects/${seg(projectId)}/tasks`, {
        method: 'POST',
        schema: startTaskResponseSchema,
        body: createTaskRequestSchema.parse(body),
        idempotencyKey,
      }),
    projectTasks: (projectId, query) =>
      client.get(`/api/projects/${seg(projectId)}/tasks`, {
        schema: tasksResponseSchema,
        query: { ...query },
      }),

    task: (taskId) => client.get(`/api/tasks/${seg(taskId)}`, { schema: taskDetailResponseSchema }),
    taskPipeline: (taskId) =>
      client.get(`/api/tasks/${seg(taskId)}/pipeline`, { schema: pipelineGraphSchema }),
    projectPipelines: (projectId, template) =>
      client.get(`/api/projects/${seg(projectId)}/pipeline`, {
        schema: projectPipelinesResponseSchema,
        query: template === undefined ? {} : { template },
      }),
    artifact: (artifactId) =>
      client.get(`/api/artifacts/${seg(artifactId)}`, { schema: artifactBodyResponseSchema }),
    taskAsks: (taskId) =>
      client.get(`/api/tasks/${seg(taskId)}/asks`, { schema: taskAskListSchema }),
    taskAudit: (taskId) =>
      client.get(`/api/tasks/${seg(taskId)}/audit`, { schema: taskAuditPageSchema }),
    run: (runId) => client.get(`/api/runs/${seg(runId)}`, { schema: runReadResponseSchema }),
    runMessages: (runId, query) =>
      client.get(`/api/runs/${seg(runId)}/messages`, {
        schema: runMessagesResponseSchema,
        query: { ...query },
      }),
    runPrompt: (runId) =>
      client.get(`/api/runs/${seg(runId)}/prompt`, { schema: runPromptResponseSchema }),
    runContextPack: (runId) =>
      client.get(`/api/runs/${seg(runId)}/context-pack`, { schema: contextPackRecordSchema }),
    runSettings: (runId) =>
      client.get(`/api/runs/${seg(runId)}/settings`, { schema: runSettingsResponseSchema }),
    runCommandLog: (runId) =>
      client.get(`/api/runs/${seg(runId)}/commands`, { schema: runCommandsResponseSchema }),

    kbTree: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/kb/tree`, { schema: kbTreeResponseSchema }),
    kbDoc: (projectId, path) =>
      client.get(`/api/projects/${seg(projectId)}/kb/doc`, {
        schema: kbDocResponseSchema,
        query: { path },
      }),
    kbProposals: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/kb/proposals`, {
        schema: kbProposalsResponseSchema,
      }),
    kbHealth: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/kb/health`, { schema: kbHealthResponseSchema }),
    projectBindings: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/bindings`, {
        schema: projectBindingsResponseSchema,
      }),
    ticketStatuses: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/ticket-statuses`, {
        schema: ticketStatusesResponseSchema,
      }),
    ticketSearch: (projectId, query, signal) =>
      client.get(`/api/projects/${seg(projectId)}/ticket-search`, {
        schema: ticketSearchResponseSchema,
        query: { q: query },
        ...(signal === undefined ? {} : { signal }),
      }),
    skippedTickets: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/skipped-tickets`, {
        schema: skippedTicketsResponseSchema,
      }),
    manualJobsSeen: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/ci/manual-jobs`, {
        schema: manualJobsSeenResponseSchema,
      }),
    ownerCandidates: (projectId, taskId) =>
      client.get(`/api/projects/${seg(projectId)}/owner-candidates`, {
        schema: ownerCandidatesResponseSchema,
        query: { task_id: taskId },
      }),

    // The wizard's commands. The three that **create** carry an `Idempotency-Key` (technical/08 §
    // Principles); a double-clicked "Create project" that made two projects is the failure the
    // header exists for, and the server refuses the request without one.
    createProject: (body, idempotencyKey) =>
      client.command('/api/projects', {
        schema: projectRecordSchema,
        body: createProjectRequestSchema.parse(body),
        idempotent: true,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }),
    createIntegration: (body, idempotencyKey) =>
      client.command('/api/integrations', {
        schema: z.object({ id: z.string(), provider: z.string(), name: z.string() }),
        body: createIntegrationRequestSchema.parse(body),
        idempotent: true,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }),
    testIntegration: (integrationId) =>
      client.command(`/api/integrations/${seg(integrationId)}/test`, {
        schema: testIntegrationResponseSchema,
        body: {},
      }),
    patchIntegration: (integrationId, body) =>
      client.command(`/api/integrations/${seg(integrationId)}`, {
        method: 'PATCH',
        schema: integrationSummarySchema,
        body: patchIntegrationRequestSchema.parse(body),
      }),
    resealIntegrationSecrets: (integrationId, body, idempotencyKey) =>
      client.command(`/api/integrations/${seg(integrationId)}/secrets`, {
        schema: resealIntegrationSecretsResponseSchema,
        body: resealIntegrationSecretsRequestSchema.parse(body),
        idempotent: true,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }),
    retireIntegration: (integrationId) =>
      client.command(`/api/integrations/${seg(integrationId)}`, {
        method: 'DELETE',
        schema: retireIntegrationResponseSchema,
      }),
    putProjectBindings: (projectId, body) =>
      client.command(`/api/projects/${seg(projectId)}/bindings`, {
        method: 'PUT',
        schema: projectBindingsResponseSchema,
        body: putProjectBindingsRequestSchema.parse(body),
      }),
    updateProjectConfig: (projectId, body) =>
      client.command(`/api/projects/${seg(projectId)}/config`, {
        method: 'PUT',
        schema: z.object({ hash: z.string(), autonomy_level: z.string() }),
        body: updateProjectConfigRequestSchema.parse(body),
      }),
    exportProjectConfig: (projectId, body, idempotencyKey) =>
      client.command(`/api/projects/${seg(projectId)}/config/export`, {
        schema: exportProjectConfigResponseSchema,
        body: exportProjectConfigRequestSchema.parse(body),
        idempotencyKey,
      }),
    refreshProjectConfig: (projectId) =>
      client.command(`/api/projects/${seg(projectId)}/config/refresh`, {
        schema: refreshProjectConfigResponseSchema,
        body: {},
      }),
    startDiscovery: (projectId, idempotencyKey) =>
      client.command(`/api/projects/${seg(projectId)}/discovery`, {
        schema: startDiscoveryResponseSchema,
        body: {},
        idempotent: true,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }),
    startRediscovery: (projectId, idempotencyKey) =>
      client.command(`/api/projects/${seg(projectId)}/rediscovery`, {
        schema: startDiscoveryResponseSchema,
        body: {},
        idempotencyKey,
      }),
    recordInterview: (projectId, body, idempotencyKey) =>
      client.command(`/api/projects/${seg(projectId)}/interview`, {
        schema: businessInterviewResponseSchema,
        body: businessInterviewRequestSchema.parse(body),
        idempotencyKey,
      }),

    setProjectAutonomy: async (projectId, body, idempotencyKey) => {
      await client.command(`/api/projects/${seg(projectId)}/autonomy`, {
        method: 'PUT',
        schema: acknowledgedSchema,
        body: setAutonomyRequestSchema.parse(body),
        idempotencyKey,
      });
    },
    projectRepository: (projectId) =>
      client.get(`/api/projects/${seg(projectId)}/repository`, {
        schema: projectRepositoryResponseSchema,
      }),
    projectExecution: (projectId, workerId) =>
      client.get(`/api/projects/${seg(projectId)}/execution`, {
        schema: projectExecutionResponseSchema,
        ...(workerId === undefined ? {} : { query: { worker_id: workerId } }),
      }),
    setProjectExecution: (projectId, body, idempotencyKey) =>
      client.command(`/api/projects/${seg(projectId)}/execution`, {
        method: 'PUT',
        schema: putProjectExecutionResponseSchema,
        body: putProjectExecutionRequestSchema.parse(body),
        idempotencyKey,
      }),
    setDefaultBranch: (projectId, body, idempotencyKey) =>
      client.command(`/api/projects/${seg(projectId)}/default-branch`, {
        method: 'PUT',
        schema: setDefaultBranchResponseSchema,
        body: setDefaultBranchRequestSchema.parse(body),
        idempotencyKey,
      }),
    putProjectBudget: async (projectId, body, idempotencyKey) => {
      await client.command(`/api/projects/${seg(projectId)}/budgets`, {
        method: 'PUT',
        schema: acknowledgedSchema,
        body: putBudgetsRequestSchema.parse(body),
        idempotencyKey,
      });
    },
    putOrgBudget: async (body, idempotencyKey) => {
      await client.command('/api/org/budgets', {
        method: 'PUT',
        schema: acknowledgedSchema,
        body: putBudgetsRequestSchema.parse(body),
        idempotencyKey,
      });
    },
    patchOrgSettings: (body, idempotencyKey) =>
      client.command('/api/org', {
        method: 'PATCH',
        schema: patchOrgSettingsResponseSchema,
        body: patchOrgSettingsRequestSchema.parse(body),
        idempotencyKey,
      }),
    mapIdentity: (body) =>
      client.command('/api/org/identities', {
        schema: identityMappingSchema,
        body: createIdentityMappingRequestSchema.parse(body),
      }),

    askTask: (taskId, body, idempotencyKey) =>
      client.command(`/api/tasks/${seg(taskId)}/ask`, {
        schema: askTaskResponseSchema,
        body: askTaskRequestSchema.parse(body),
        idempotent: true,
        idempotencyKey,
      }),
    pauseTask: (taskId, body) =>
      command(`/api/tasks/${seg(taskId)}/pause`, pauseTaskRequestSchema, body),
    resumeTask: (taskId, body) =>
      command(`/api/tasks/${seg(taskId)}/resume`, resumeTaskRequestSchema, body),
    cancelTask: (taskId, body) =>
      command(`/api/tasks/${seg(taskId)}/cancel`, cancelTaskRequestSchema, body),
    retryTicketSync: (taskId, body) =>
      command(`/api/tasks/${seg(taskId)}/ticket-sync/retry`, retryTicketSyncRequestSchema, body),
    raiseTaskBudget: (taskId, body) =>
      command(`/api/tasks/${seg(taskId)}/budget`, raiseTaskBudgetRequestSchema, body, true),
    answerQuestion: (taskId, questionId, body) =>
      command(
        `/api/tasks/${seg(taskId)}/questions/${seg(questionId)}/answer`,
        answerQuestionRequestSchema,
        body,
        true,
      ),
    decideApproval: (taskId, approvalId, body) =>
      command(
        `/api/tasks/${seg(taskId)}/approvals/${seg(approvalId)}/decide`,
        decideApprovalRequestSchema,
        body,
        true,
      ),
    // The four commands below create work — a new attempt, a return, a rework, a feedback row —
    // so they carry an `Idempotency-Key` (technical/08 § Principles). A double-clicked Retry that
    // starts two runs is the failure the header exists for.
    retryStage: (taskId, body) =>
      client.command(`/api/tasks/${seg(taskId)}/retry-stage`, {
        schema: retryStageResponseSchema,
        body: retryStageRequestSchema.parse(body),
        idempotent: true,
      }),
    returnToStage: (taskId, body) =>
      command(`/api/tasks/${seg(taskId)}/return-to-stage`, returnToStageRequestSchema, body, true),
    reworkStage: (taskId, body) =>
      command(`/api/tasks/${seg(taskId)}/rework`, reworkRequestSchema, body, true),
    submitFeedback: (taskId, body) =>
      command(`/api/tasks/${seg(taskId)}/feedback`, submitFeedbackRequestSchema, body, true),

    takeOverTask: (taskId, body, idempotencyKey) =>
      client.command(`/api/tasks/${seg(taskId)}/take-over`, {
        schema: takeOverResponseSchema,
        body: takeOverRequestSchema.parse(body),
        idempotencyKey,
      }),
    setTaskOwner: (taskId, body, idempotencyKey) =>
      client.command(`/api/tasks/${seg(taskId)}/owner`, {
        schema: taskCommandResponseSchema,
        body: setTaskOwnerRequestSchema.parse(body),
        idempotencyKey,
      }),
    handBackTask: (taskId, body, idempotencyKey) =>
      client.command(`/api/tasks/${seg(taskId)}/hand-back`, {
        schema: taskCommandResponseSchema,
        body: handBackRequestSchema.parse(body),
        idempotent: true,
        idempotencyKey,
      }),
    taskBreakdown: (taskId) =>
      client.get(`/api/tasks/${seg(taskId)}/breakdown`, { schema: taskBreakdownSchema }),
    decideBreakdown: (taskId, body, idempotencyKey) =>
      client.command(`/api/tasks/${seg(taskId)}/breakdown/decide`, {
        schema: decideBreakdownResponseSchema,
        body: decideBreakdownRequestSchema.parse(body),
        idempotent: true,
        idempotencyKey,
      }),

    steerRun: (runId, body) =>
      client.command(`/api/runs/${seg(runId)}/steer`, {
        schema: steerRunResponseSchema,
        body: steerRunRequestSchema.parse(body),
        idempotent: true,
      }),
    retryRun: (runId, body) =>
      command(`/api/runs/${seg(runId)}/retry`, retryRunRequestSchema, body, true),
    cancelRun: (runId, body) =>
      client.command(`/api/runs/${seg(runId)}/cancel`, {
        schema: cancelRunResponseSchema,
        body: cancelRunRequestSchema.parse(body),
        idempotent: false,
      }),

    // technical/08 spells this one as three paths — `.../proposals/:pid/{approve,reject,edit}` —
    // while contracts publishes a single body carrying the decision. Docs win (CLAUDE.md), so the
    // path comes from the decision and the published body is sent unchanged; a server that later
    // prefers one `/decide` endpoint changes one line here.
    decideKbProposal: (projectId, proposalId, body) =>
      command(
        `/api/projects/${seg(projectId)}/kb/proposals/${seg(proposalId)}/${seg(body.decision)}`,
        decideKbProposalRequestSchema,
        body,
        true,
      ),
  };
};
