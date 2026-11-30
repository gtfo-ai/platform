/**
 * The maintainers' feedback list and its handled mark — `feedback` (migration 0126, M32 S-32.2,
 * TD-041 items 3–4).
 *
 * ## Who reads which rows: one predicate, three answers
 *
 * A row is readable when its project is **visible** to the caller (BD-035, `auth/visibility.ts`)
 * **and** the caller's **effective role there** may `feedback.read` — the organisation role, or a
 * `project_members` row, whichever is higher (`effectiveRole`). Both halves are decided in SQL by
 * {@link readableProject}, and the rows, `unhandled_total` and `covers_projects` are three reads of
 * that one fragment — so the count can never name a project the list would not show.
 *
 * Which roles may read is not written here: the route passes `can()`'s answer for the organisation
 * role and the list of roles `can()` admits for a membership, so `packages/domain`'s table stays the
 * one place a role is compared to an action.
 *
 * ## The handled mark
 *
 * {@link setFeedbackHandled} is the only writer of `handled_at`/`handled_by_user_id`: a conditional
 * update and the command's `human_actions` row (which completes the `Idempotency-Key` claim) in
 * **one** transaction, so a mark and its audit commit together (TD-041 item 3, BD-003).
 */
import type { ExternalIdentity, FeedbackRecord, Id, IsoDateTime } from '@platform/contracts';
import { ORG_FEEDBACK_PAGE_SIZE, type OrgFeedbackItem } from '@platform/contracts';
import { type SQL, sql } from 'drizzle-orm';
import type { Database } from './identity-queries.js';
import { type HumanActionInput, insertHumanAction } from './onboarding-queries.js';

/** Who is reading, as the predicate needs it. */
export interface FeedbackReader {
  readonly userId: string;
  /** `can(orgRole, 'feedback.read')`: the organisation role alone admits every visible project. */
  readonly orgRoleMayRead: boolean;
  /** The membership roles `can()` admits for `feedback.read` (`maintainer`, `admin`). */
  readonly memberRolesThatMayRead: readonly string[];
  /** BD-035: `null` every project, otherwise exactly these (an empty list reads nothing). */
  readonly visible: readonly string[] | null;
}

/** The project column `column` names a project the reader may read feedback of. */
const readableProject = (column: SQL, reader: FeedbackReader): SQL => {
  const visible =
    reader.visible === null
      ? sql`true`
      : sql`${column} = any(${sql.param([...reader.visible])}::uuid[])`;
  const role = reader.orgRoleMayRead
    ? sql`true`
    : sql`exists (
        select 1 from project_members pm
         where pm.project_id = ${column}
           and pm.user_id = ${reader.userId}::uuid
           and pm.role::text = any(${sql.param([...reader.memberRolesThatMayRead])}::text[]))`;
  return sql`(${visible}) and (${role})`;
};

/** The keyset of the list: the database's own microsecond rendering, never a parsed `Date`. */
export interface FeedbackCursor {
  readonly createdAt: string;
  readonly id: string;
}

export interface FeedbackPage {
  readonly items: readonly OrgFeedbackItem[];
  readonly nextCursor: FeedbackCursor | null;
  readonly unhandledTotal: number;
  readonly coversProjects: boolean;
}

type FeedbackRow = {
  readonly id: string;
  readonly project_id: string;
  readonly task_id: string | null;
  readonly author_user_id: string | null;
  readonly author_identity: ExternalIdentity | null;
  readonly scope: FeedbackRecord['scope'];
  readonly stage: string | null;
  readonly artifact_id: string | null;
  readonly text: string;
  readonly rating: number | null;
  readonly source_channel: FeedbackRecord['source_channel'];
  readonly created_at: string;
  readonly cursor_at: string;
  readonly handled_at: string | null;
  readonly handled_by_user_id: string | null;
  readonly project_key: string;
  readonly ticket_key: string | null;
  readonly author_name: string | null;
};

const ISO_MS = sql.raw(`'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`);
const ISO_US = sql.raw(`'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`);

const toItem = (row: FeedbackRow): OrgFeedbackItem => ({
  id: row.id as Id,
  project_id: row.project_id as Id,
  task_id: row.task_id as Id | null,
  author_user_id: row.author_user_id as Id | null,
  author_identity: row.author_identity,
  scope: row.scope,
  stage: row.stage as OrgFeedbackItem['stage'],
  artifact_id: row.artifact_id as Id | null,
  text: row.text,
  rating: row.rating === null ? null : Number(row.rating),
  source_channel: row.source_channel,
  created_at: row.created_at as IsoDateTime,
  handled_at: row.handled_at as IsoDateTime | null,
  handled_by_user_id: row.handled_by_user_id as Id | null,
  project_key: row.project_key as OrgFeedbackItem['project_key'],
  // An empty key would fail the published `nonEmptyString`; it is not a key.
  ticket_key: row.ticket_key === '' ? null : row.ticket_key,
  author_name: row.author_name,
});

/**
 * `GET /api/org/feedback` — one page, newest first, plus the unhandled count and whether the reader
 * covers any project, all three over {@link readableProject}.
 */
export const listOrgFeedback = async (
  database: Database,
  input: {
    readonly reader: FeedbackReader;
    readonly state: 'unhandled' | 'all';
    readonly projectId: string | null;
    readonly cursor: FeedbackCursor | null;
    readonly limit?: number;
  },
): Promise<FeedbackPage> => {
  const { reader } = input;
  if (reader.visible !== null && reader.visible.length === 0) {
    return { items: [], nextCursor: null, unhandledTotal: 0, coversProjects: false };
  }
  const limit = input.limit ?? ORG_FEEDBACK_PAGE_SIZE;
  const project =
    input.projectId === null ? sql`` : sql`and f.project_id = ${input.projectId}::uuid`;
  const unhandled = input.state === 'unhandled' ? sql`and f.handled_at is null` : sql``;
  const after =
    input.cursor === null
      ? sql``
      : sql`and (f.created_at, f.id) < (${input.cursor.createdAt}::timestamptz, ${input.cursor.id}::uuid)`;
  const [rows, totals] = await Promise.all([
    database.execute<FeedbackRow>(sql`
      select f.id, f.project_id, f.task_id, f.author_user_id, f.author_identity, f.scope, f.stage,
             f.artifact_id, f.text, f.rating, f.source_channel,
             to_char(f.created_at at time zone 'UTC', ${ISO_MS}) as created_at,
             to_char(f.created_at at time zone 'UTC', ${ISO_US}) as cursor_at,
             to_char(f.handled_at at time zone 'UTC', ${ISO_MS}) as handled_at,
             f.handled_by_user_id, p.key as project_key, t.ticket_key, u.name as author_name
        from feedback f
        join projects p on p.id = f.project_id
        left join tasks t on t.id = f.task_id
        left join users u on u.id = f.author_user_id
       where ${readableProject(sql`f.project_id`, reader)}
         ${project} ${unhandled} ${after}
       order by f.created_at desc, f.id desc
       limit ${limit + 1}`),
    database.execute<{ unhandled_total: string | number; covers_projects: boolean }>(sql`
      select (select count(*) from feedback f
                where f.handled_at is null
                  and ${readableProject(sql`f.project_id`, reader)}) as unhandled_total,
             exists (select 1 from projects p
                      where ${readableProject(sql`p.id`, reader)}) as covers_projects`),
  ]);
  const page = rows.rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(toItem),
    nextCursor:
      rows.rows.length > limit && last !== undefined
        ? { createdAt: last.cursor_at, id: last.id }
        : null,
    unhandledTotal: Number(totals.rows[0]?.unhandled_total ?? 0),
    coversProjects: totals.rows[0]?.covers_projects === true,
  };
};

/** The project a feedback row belongs to, or `null` when there is no such row. */
export const findFeedbackProjectId = async (
  database: Database,
  feedbackId: string,
): Promise<string | null> => {
  const { rows } = await database.execute<{ project_id: string }>(
    sql`select project_id from feedback where id = ${feedbackId}::uuid`,
  );
  return rows[0]?.project_id ?? null;
};

/** What a mark or an undo did. */
export type SetFeedbackHandledOutcome =
  | { readonly status: 'changed'; readonly taskId: string | null; readonly projectId: string }
  /** The row is already in the state asked for: `handled` for a mark, not handled for an undo. */
  | { readonly status: 'unchanged' }
  | { readonly status: 'missing' };

/**
 * Sets (or, with `undo`, clears) the handled mark and writes the command's `human_actions` row in
 * the same transaction. A row already in the state asked for changes nothing and writes no audit
 * row, so the caller answers `409` and the key is released.
 */
export const setFeedbackHandled = async (
  database: Database,
  input: {
    readonly feedbackId: string;
    readonly userId: string;
    readonly undo: boolean;
    /** The audit row's action and params; `task_id` and `project_id` are added from the row. */
    readonly audit: Pick<HumanActionInput, 'action' | 'params'>;
  },
): Promise<SetFeedbackHandledOutcome> =>
  database.transaction(async (tx) => {
    const updated = await tx.execute<{ task_id: string | null; project_id: string }>(
      input.undo
        ? sql`update feedback set handled_at = null, handled_by_user_id = null
               where id = ${input.feedbackId}::uuid and handled_at is not null
               returning task_id, project_id`
        : sql`update feedback set handled_at = now(), handled_by_user_id = ${input.userId}::uuid
               where id = ${input.feedbackId}::uuid and handled_at is null
               returning task_id, project_id`,
    );
    const row = updated.rows[0];
    if (row === undefined) {
      const exists = await tx.execute(
        sql`select 1 from feedback where id = ${input.feedbackId}::uuid`,
      );
      return exists.rows.length === 0 ? { status: 'missing' } : { status: 'unchanged' };
    }
    await insertHumanAction(tx, {
      userId: input.userId,
      action: input.audit.action,
      params: { ...input.audit.params, project_id: row.project_id },
      taskId: row.task_id,
    });
    return { status: 'changed', taskId: row.task_id, projectId: row.project_id };
  });
