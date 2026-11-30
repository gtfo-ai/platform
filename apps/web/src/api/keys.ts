/**
 * Query keys, in one place, because the realtime bridge invalidates by **prefix**.
 *
 * Everything a project owns is keyed under `['project', id, …]` and everything a run owns under
 * `['run', id, …]`, so a `project:<id>` SSE topic maps onto exactly one prefix. A key invented at
 * a call site would be outside that tree and would silently stop being live — a screen that never
 * updates and never errors, which is the failure mode this app has to avoid most.
 */
export const queryKeys = {
  session: ['session'] as const,
  /** WP-291: whether anybody has signed in yet — read by the sign-in page only. */
  setupState: ['setup-state'] as const,
  /**
   * The invite page's inspect (TD-022's 2026-11-26 amendment). Deliberately **without** the token:
   * the page holds one link, and a credential has no business in the query cache's keys.
   */
  inviteInspect: ['invite', 'inspect'] as const,
  version: ['version'] as const,
  orgUsers: ['org', 'users'] as const,
  /** TD-022's 2026-11-26 amendment: the invite links, under the users prefix (admin-only). */
  orgInvites: ['org', 'users', 'invites'] as const,
  /** S-31.1: the personal notification channels (admin-only); never a credential value. */
  notificationChannels: ['org', 'notification-channels'] as const,
  /** S-31.1: a notification provider's setup guide, by provider id. */
  notificationSetupGuide: (provider: string) =>
    ['org', 'notification-channels', 'setup-guide', provider] as const,
  /** Refused accounts nobody has mapped (WP-44); under the identities prefix, so a mapping refreshes it. */
  identityCandidates: ['org', 'identities', 'candidates'] as const,
  refusedDeliveries: (integrationId: string) =>
    ['integrations', integrationId, 'refused-deliveries'] as const,
  orgIdentities: ['org', 'identities'] as const,
  /**
   * S-26.8a: the caller's own linked accounts and their newest link code's state — under `me`, a
   * prefix no SSE topic maps onto, because no frame announces either (the code's state is polled
   * while it is live, `useIdentityLinkState`).
   */
  myIdentities: ['me', 'identities'] as const,
  identityLinkState: ['me', 'identity-links'] as const,
  /** S-31.3: the caller's link to each notification channel that needs one (Telegram). */
  myNotificationAddresses: ['me', 'notification-addresses'] as const,
  audit: (filters: Readonly<Record<string, unknown>> = {}) => ['org', 'audit', filters] as const,
  agents: ['org', 'agents'] as const,
  /** WP-159: the model list, under the org prefix so an `org` frame refreshes it. */
  orgModels: ['org', 'models'] as const,
  inbox: ['org', 'inbox'] as const,
  /**
   * S-32.2: the maintainers' feedback list, per `state`, under the org prefix so an `org` reset
   * refreshes it; `orgFeedbackAll` is the prefix a mark invalidates.
   */
  orgFeedback: (state: 'unhandled' | 'all') => ['org', 'feedback', state] as const,
  orgFeedbackAll: ['org', 'feedback'] as const,
  integrations: ['integrations'] as const,
  integrationProviders: ['integration-providers'] as const,
  integrationSetupGuide: (id: string) => ['integrations', id, 'setup-guide'] as const,
  orgBudgets: ['org', 'budgets'] as const,
  orgSettings: ['org', 'settings'] as const,
  /** WP-95: under the org prefix, so an `org` frame refreshes the list. */
  deadLetters: ['org', 'dead-letters'] as const,
  /** WP-108: the jobs pg-boss gave up on, under the same prefix for the same reason. */
  failedJobs: ['org', 'failed-jobs'] as const,
  /** WP-280: the registered workers, and one pending device code's details by what was typed. */
  workers: ['workers'] as const,
  /** BD-035: what one machine's card may offer — under the workers' prefix, never the list's key. */
  workerClaimScope: (workerId: string) => ['workers', workerId, 'claim-scope'] as const,
  workerDevice: (userCode: string) => ['workers', 'device', userCode] as const,
  /** S-28.6: your limit on tasks in flight, and every person's (an administrator's). */
  myTaskLimit: ['me', 'task-limit'] as const,
  /** S-31.5: the caller's own notification matrix and channel states. */
  myNotificationPreferences: ['me', 'notification-preferences'] as const,
  /** S-31.6: the caller's quiet window and the messages it holds now. */
  myQuietHours: ['me', 'notification-quiet-hours'] as const,
  orgTaskLimits: ['org', 'task-limits'] as const,
  /**
   * WP-41. Keyed by the filters, because a range and a bucket are two different answers rather than
   * one cached one — the shape `historyBootstraps` uses for its N.
   */
  orgStats: (filters: Readonly<Record<string, unknown>> = {}) => ['org', 'stats', filters] as const,

  projects: ['projects'] as const,
  project: (id: string) => ['project', id] as const,
  projectConfig: (id: string) => ['project', id, 'config'] as const,
  projectReadiness: (id: string) => ['project', id, 'readiness'] as const,
  rediscoveryGate: (id: string) => ['project', id, 'rediscovery'] as const,
  projectBindings: (id: string) => ['project', id, 'bindings'] as const,
  /**
   * WP-182: the tracker's statuses, under the project's prefix like the bindings they serve, and
   * keyed by the tracker binding's integration when one is named, so another tracker bound on the
   * same page is a different answer rather than a cached one. Without it, the prefix of all of them.
   */
  /** S-28.5: the tickets intake skipped, under the project's prefix. */
  skippedTickets: (id: string) => ['project', id, 'skipped-tickets'] as const,
  /** S-28.7: the manual CI jobs seen in the project's recent task pipelines. */
  manualJobsSeen: (id: string) => ['project', id, 'ci-manual-jobs'] as const,
  /** The *Start a ticket* typeahead: one answer per project and trimmed query. */
  ticketSearch: (id: string, query: string) => ['project', id, 'ticket-search', query] as const,
  ticketStatuses: (id: string, integrationId?: string) =>
    integrationId === undefined
      ? (['project', id, 'ticket-statuses'] as const)
      : (['project', id, 'ticket-statuses', integrationId] as const),
  /**
   * S-26.8b: the people *Assign…* offers, per task (each candidate's `writes_back` is that task's),
   * under the project's prefix so a `project:<id>` frame refreshes them.
   */
  ownerCandidates: (id: string, taskId: string) =>
    ['project', id, 'owner-candidates', taskId] as const,
  /** WP-139: the stored default branch beside the git provider's answer. */
  projectRepository: (id: string) => ['project', id, 'repository'] as const,
  projectExecution: (id: string) => ['project', id, 'execution'] as const,
  projectBudgets: (id: string) => ['project', id, 'budgets'] as const,
  projectSpend: (id: string, window: string) => ['project', id, 'spend', window] as const,
  projectAutonomy: (id: string) => ['project', id, 'autonomy'] as const,
  projectAudit: (id: string) => ['project', id, 'audit'] as const,
  /** WP-34: under the project's prefix, so a `project:<id>` frame refreshes the Shadow screen. */
  shadowBatches: (id: string) => ['project', id, 'shadow-batches'] as const,
  shadowBatch: (projectId: string, batchId: string) =>
    ['project', projectId, 'shadow-batches', batchId] as const,
  /**
   * WP-35: under the project's prefix like the shadow batches, and keyed by **N** as well.
   *
   * The estimate the read answers is for the N in the query, so two different N's are two different
   * answers rather than one cached one — a screen that re-used the first would show an operator a
   * figure for a batch they are no longer asking for.
   */
  historyBootstraps: (id: string, mergeRequests: number | null) =>
    ['project', id, 'history-bootstraps', mergeRequests] as const,
  projectTasks: (id: string, filters: Readonly<Record<string, unknown>> = {}) =>
    ['project', id, 'tasks', filters] as const,
  kbTree: (id: string) => ['project', id, 'kb', 'tree'] as const,
  kbDoc: (id: string, path: string) => ['project', id, 'kb', 'doc', path] as const,
  kbProposals: (id: string) => ['project', id, 'kb', 'proposals'] as const,
  /** WP-95: under the project's prefix, so a `project:<id>` frame refreshes the health panel. */
  kbHealth: (id: string) => ['project', id, 'kb', 'health'] as const,
  /** S-23.5: the project's enabled templates as graphs (the Pipeline tab's canvas). */
  projectPipelines: (id: string) => ['project', id, 'pipeline'] as const,

  task: (id: string) => ['task', id] as const,
  /**
   * One artifact's body (WP-52). Under the **task's** prefix, because an artifact belongs to a task
   * and a `task:<id>` frame is what tells the app a new version exists — a key of its own would be
   * outside the invalidation tree, which is the failure this file exists to prevent.
   */
  artifact: (taskId: string, artifactId: string) =>
    ['task', taskId, 'artifact', artifactId] as const,
  /** The ask-the-task thread and the task's own audit trail (WP-31). */
  taskAsks: (id: string) => ['task', id, 'asks'] as const,
  taskAudit: (id: string) => ['task', id, 'audit'] as const,
  /** The epic split's queue (WP-44): under the task's prefix, so a `task:<id>` frame refreshes it. */
  taskBreakdown: (id: string) => ['task', id, 'breakdown'] as const,
  /**
   * S-23.5: the task's compiled stage graph, under the task's prefix — a `task:<id>` frame (a stage
   * run started, so the model it ran with changed) refreshes the flow canvas.
   */
  taskPipeline: (id: string) => ['task', id, 'pipeline'] as const,
  run: (id: string) => ['run', id] as const,
  runMessages: (id: string) => ['run', id, 'messages'] as const,
  runPrompt: (id: string) => ['run', id, 'prompt'] as const,
  runContextPack: (id: string) => ['run', id, 'context-pack'] as const,
  runSettings: (id: string) => ['run', id, 'settings'] as const,
  runCommandLog: (id: string) => ['run', id, 'commands'] as const,
} as const;
