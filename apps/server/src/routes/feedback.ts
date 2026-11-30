/**
 * Feedback's first reader — the maintainers' list and its handled mark (M32 S-32.2, TD-041 items
 * 3–4).
 *
 *   GET  /api/org/feedback?state=&project_id=&cursor=  the feedback a caller may read, newest first
 *   POST /api/feedback/:feedback_id/handled              mark it handled, or `undo: true` to clear it
 *
 * On a pilot instance a person left feedback on a task and nobody ever learned it existed. The rows
 * are `feedback` (migration 0126), written by the projector on `feedback.received`.
 *
 * ## Who may read: visibility × the effective role, in SQL
 *
 * `feedback.read` and `feedback.handle` are `maintainer` and judged **per project** by the effective
 * role — the organisation role or a `project_members` row, whichever is higher (`effectiveRole`). So
 * the read cannot be guarded by the organisation role alone (a `member` who maintains one project
 * would be refused): its guard asks only for a session (`org.read`, viewer), and the list is the
 * intersection of the caller's visible projects (BD-035) and the projects where their effective role
 * may `feedback.read`, filtered **in the statement** (`queries/feedback-queries.ts`). A caller who
 * may read none gets `200` with no rows; `unhandled_total` and `covers_projects` are read through
 * the same predicate, so neither names a hidden project.
 *
 * `?project_id=` that is hidden or does not exist answers the **same** `404` body (`project <id>
 * does not exist`), decided before anything else is read. A visible project where the caller is
 * below maintainer is not refused: it answers `200` with no rows, which is what the rule above says
 * about that project (TD-041 is silent on the case; this is its own rule applied).
 *
 * ## The mark
 *
 * The guard is `requirePermission(…, 'feedback.handle', { project })` behind `scopeToProject`, both
 * at `preValidation`: no session `401`; a missing row and a row of a hidden project the **same**
 * `404` (`feedback <id> does not exist`, the scope hook's label); a visible project below maintainer
 * `403`. `Idempotency-Key` is **required**: the mark and its `human_actions` row are written in one
 * transaction, and a replay answers from the claim without a second action. A second mark is
 * `409 feedback_already_handled`; an undo of an unmarked row is `409 feedback_not_handled` — the
 * symmetric refusal. Neither writes an audit row, and both release the key.
 *
 * No event: the mark is the table's own state and only this list reads it (TD-041 item 3).
 */
import {
  apiErrorSchema,
  markFeedbackHandledRequestSchema,
  markFeedbackHandledResponseSchema,
  orgFeedbackQuerySchema,
  orgFeedbackResponseSchema,
  type UserRole,
} from '@platform/contracts';
import { can, USER_ROLES } from '@platform/domain';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import * as z from 'zod';
import { requirePermission } from '../auth/rbac.js';
import { isProjectVisible, type VisibleProjectsReader, visibilityFor } from '../auth/visibility.js';
import { HttpError, NotFoundError, UnauthorizedError } from '../errors.js';
import type {
  FeedbackCursor,
  FeedbackPage,
  FeedbackReader,
  SetFeedbackHandledOutcome,
} from '../queries/feedback-queries.js';
import type { HumanActionInput } from '../queries/onboarding-queries.js';
import {
  claimIdempotentAttempt,
  type IdempotencyRecords,
  requireIdempotencyKey,
} from './idempotency.js';
import { scopedProject, scopeToProject } from './scope.js';

/** What the two routes read and write, bound to a database by the composition root. */
export interface FeedbackRouteQueries {
  readonly projectRole: (projectId: string, userId: string) => Promise<UserRole | null>;
  readonly visibleProjects: VisibleProjectsReader;
  readonly feedbackProjectId: (feedbackId: string) => Promise<string | null>;
  readonly projectExists: (projectId: string) => Promise<boolean>;
  readonly list: (input: {
    readonly reader: FeedbackReader;
    readonly state: 'unhandled' | 'all';
    readonly projectId: string | null;
    readonly cursor: FeedbackCursor | null;
  }) => Promise<FeedbackPage>;
  readonly setHandled: (input: {
    readonly feedbackId: string;
    readonly userId: string;
    readonly undo: boolean;
    readonly audit: Pick<HumanActionInput, 'action' | 'params'>;
  }) => Promise<SetFeedbackHandledOutcome>;
  readonly claimAttempt: IdempotencyRecords['claimAttempt'];
  readonly releaseAttempt: IdempotencyRecords['releaseAttempt'];
}

export interface FeedbackRoutesOptions {
  readonly queries: FeedbackRouteQueries;
}

/** The action name of the mark in `human_actions` and in the idempotency record. */
export const FEEDBACK_HANDLED_ACTION = 'feedback.handled';

/** The membership roles `can()` admits for `feedback.read` — read off the table, never restated. */
export const MEMBER_ROLES_THAT_MAY_READ_FEEDBACK: readonly UserRole[] = USER_ROLES.filter((role) =>
  can(role, 'feedback.read'),
);

const feedbackParamsSchema = z.strictObject({ feedback_id: z.uuid() });

/** `<created_at at microseconds>|<id>`, as `routes/projects.ts`' task cursor. */
export const encodeFeedbackCursor = (cursor: FeedbackCursor): string =>
  `${cursor.createdAt}|${cursor.id}`;

const feedbackCursorSchema = z.strictObject({
  createdAt: z.iso.datetime({ offset: true }),
  id: z.uuid(),
});

export const decodeFeedbackCursor = (raw: string): FeedbackCursor => {
  const separator = raw.lastIndexOf('|');
  const parsed = feedbackCursorSchema.safeParse({
    createdAt: separator < 0 ? '' : raw.slice(0, separator),
    id: separator < 0 ? '' : raw.slice(separator + 1),
  });
  if (!parsed.success) {
    throw new HttpError(
      400,
      'invalid_cursor',
      'the cursor is not one this endpoint issued; ask for the first page and follow next_cursor',
    );
  }
  return { createdAt: parsed.data.createdAt, id: parsed.data.id };
};

export const registerFeedbackRoutes = async (
  app: FastifyInstance,
  options: FeedbackRoutesOptions,
): Promise<void> => {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const { queries } = options;
  const guard = { projectRole: queries.projectRole, visibleProjects: queries.visibleProjects };
  const scope = scopeToProject({
    param: 'feedback_id',
    what: 'feedback',
    projectOf: queries.feedbackProjectId,
    lenient: true,
  });

  typed.get(
    '/api/org/feedback',
    {
      // A session, nothing more: the role is judged per project in the statement (module note).
      preHandler: requirePermission(guard, 'org.read'),
      schema: {
        summary: 'Feedback people left on tasks, for the projects the caller maintains',
        description:
          'Newest first, at most 50 a page. Only projects the caller sees (BD-035) **and** maintains — an organisation `maintainer` or `admin`, or a project membership at `maintainer` or above — are read; a caller who maintains none gets an empty list and `covers_projects: false`. `unhandled_total` counts the unhandled rows of exactly those projects. `state` is `unhandled` (default) or `all`. A `project_id` the caller cannot see, or that does not exist, answers the same 404. `text`, `project_key`, `ticket_key` and `author_name` are untrusted (BD-022): render them as text; `text` was redacted where it was stored (TD-012).',
        tags: ['org'],
        querystring: orgFeedbackQuerySchema,
        response: { 200: orgFeedbackResponseSchema, 400: apiErrorSchema, 404: apiErrorSchema },
      },
    },
    async (request) => {
      const actor = request.actor;
      if (actor === undefined) {
        throw new UnauthorizedError('this endpoint needs an authenticated session');
      }
      const visible = await visibilityFor(request, actor, queries.visibleProjects);
      const projectId = request.query.project_id ?? null;
      if (projectId !== null) {
        // One body for hidden and for missing, decided before the role and before any row is read.
        if (!isProjectVisible(visible, projectId) || !(await queries.projectExists(projectId))) {
          throw new NotFoundError(`project ${projectId}`);
        }
      }
      const cursor =
        request.query.cursor === undefined ? null : decodeFeedbackCursor(request.query.cursor);
      const page = await queries.list({
        reader: {
          userId: actor.userId,
          orgRoleMayRead: can(actor.role, 'feedback.read'),
          memberRolesThatMayRead: MEMBER_ROLES_THAT_MAY_READ_FEEDBACK,
          visible: visible.all ? null : [...visible.ids].sort(),
        },
        state: request.query.state ?? 'unhandled',
        projectId,
        cursor,
      });
      return {
        items: [...page.items],
        next_cursor: page.nextCursor === null ? null : encodeFeedbackCursor(page.nextCursor),
        unhandled_total: page.unhandledTotal,
        covers_projects: page.coversProjects,
      };
    },
  );

  typed.post(
    '/api/feedback/:feedback_id/handled',
    {
      preValidation: [
        scope,
        requirePermission(guard, 'feedback.handle', { project: scopedProject }),
      ],
      schema: {
        summary: 'Mark feedback handled, or clear the mark',
        description:
          'A project maintainer’s note that somebody has dealt with this feedback; `{"undo": true}` clears it. `Idempotency-Key` is required: a replay answers `performed: false` and records nothing twice. A second mark is 409 `feedback_already_handled`, an undo of an unmarked row 409 `feedback_not_handled`. A feedback row that does not exist, or that belongs to a project the caller cannot see, answers the same 404. Each accepted request writes one `human_actions` row in the transaction that moves the mark.',
        tags: ['org'],
        params: feedbackParamsSchema,
        body: markFeedbackHandledRequestSchema,
        response: {
          200: markFeedbackHandledResponseSchema,
          400: apiErrorSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const actor = request.actor;
      if (actor === undefined) {
        throw new UnauthorizedError('this endpoint needs an authenticated session');
      }
      const feedbackId = request.params.feedback_id;
      const undo = request.body.undo === true;
      // Before the replay, not after it: a key belongs to whoever issued it (`./idempotency.ts`).
      const key = requireIdempotencyKey(request);
      const replay = await claimIdempotentAttempt(queries, {
        userId: actor.userId,
        action: FEEDBACK_HANDLED_ACTION,
        key,
        request: { feedback_id: feedbackId, undo },
      });
      if (replay.replayed) {
        return { feedback_id: feedbackId, handled: !undo, performed: false };
      }
      return replay.run(async (effectReturned) => {
        const outcome = await queries.setHandled({
          feedbackId,
          userId: actor.userId,
          undo,
          audit: {
            action: FEEDBACK_HANDLED_ACTION,
            // The shape of the request, never the feedback's words (`routes/breakdown.ts`).
            params: {
              feedback_id: feedbackId,
              undo,
              idempotency_key: key,
              ...(replay.digest === null ? {} : { body_digest: replay.digest }),
            },
          },
        });
        if (outcome.status === 'missing') {
          // Deleted between the scope hook and the update: the scope hook's own answer.
          throw new NotFoundError(`feedback ${feedbackId}`);
        }
        if (outcome.status === 'unchanged') {
          throw undo
            ? new HttpError(
                409,
                'feedback_not_handled',
                `feedback ${feedbackId} is not marked handled`,
              )
            : new HttpError(
                409,
                'feedback_already_handled',
                `feedback ${feedbackId} is already marked handled`,
              );
        }
        // The mark and its audit row committed together; from here the key stays performed.
        effectReturned();
        return { feedback_id: feedbackId, handled: !undo, performed: true };
      });
    },
  );
};
