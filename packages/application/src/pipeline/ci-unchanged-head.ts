/**
 * **A CI failure the Developer did not change escalates at once** — TD-040, product/04 S4's
 * amendment of 2026-11-30, S-32.1.
 *
 * A `ci_gate` attempt *n* that settles failed with signature *S* escalates to `needs_human`
 * (outcome `converged`) instead of returning when (a) attempt *n − 1* — the immediately preceding
 * attempt, no other — recorded exactly *S* (the same status, failing jobs and head commit), (b) that
 * row closed `returned` to a stage *T*, and (c) an attempt of *T* closed `completed` after *n − 1*
 * exited and before *n* was entered. A pilot measured three useless Developer rounds on a failure
 * outside the repository: the head never moved and the gate re-read the same failed pipeline.
 *
 * What it does **not** fire for is the rule's other half (TD-040 decision 2): the poll and the event
 * of one attempt write one row and the rule looks only at *n − 1*; a person's retry or hand-back at
 * the gate has no completed *T* in between, so it returns as usual; a re-run failing with other jobs,
 * or a new push, changes *S*; and after its own escalation the parked row is `failed`, not
 * `returned`, so a hand-back returns once more before the rule can fire again.
 *
 * The read is {@link TaskRepository.previousCiAttempt}; this module is the pure decision and the
 * brief, so the words are held by a unit test rather than by a walk.
 */
import { cutAtCodePoint } from './conversation-read.js';
import type { PreviousCiAttempt } from './store.js';

/** TD-040 decision 5: the escalation's reason, which tells this ending from the three-in-a-row one. */
export const UNCHANGED_HEAD_REASON = 'the same CI failure on a head the Developer did not change';

/** TD-040 decision 5: how much of the Developer's `ImplementationNotes.summary` the brief quotes. */
export const UNCHANGED_HEAD_SUMMARY_CHARS = 600;

/** How much of the head commit the brief names — GitLab's own short form. */
const SHORT_SHA_CHARS = 8;

/** `ci:<status>:<jobs>@<sha>` → its jobs and its head, or `null` for a signature with no head. */
const partsOf = (signature: string): { readonly jobs: string; readonly headSha: string } | null => {
  const at = signature.lastIndexOf('@');
  if (at === -1) {
    return null;
  }
  return {
    jobs: signature.slice(0, at).split(':').slice(2).join(':'),
    headSha: signature.slice(at + 1),
  };
};

/**
 * The escalation TD-040 prescribes for attempt *n*'s failure `signature`, or `null` when the rule
 * does not hold and the gate settles as before (the streak, then the return).
 *
 * A signature written before WP-60's round 3 carries no `@<sha>`: with no head it says nothing about
 * whether the head moved, so it never fires the rule.
 */
export const unchangedHeadEscalation = (
  previous: PreviousCiAttempt | null,
  signature: string,
): { readonly kind: 'escalate'; readonly reason: string; readonly blockerBrief: string } | null => {
  if (
    previous === null ||
    previous.signature !== signature ||
    previous.state !== 'returned' ||
    previous.returnedTo === null ||
    previous.completedTarget === null
  ) {
    return null;
  }
  const parts = partsOf(signature);
  if (parts === null) {
    return null;
  }
  return {
    kind: 'escalate',
    reason: UNCHANGED_HEAD_REASON,
    blockerBrief: unchangedHeadBrief(
      parts.headSha.slice(0, SHORT_SHA_CHARS),
      parts.jobs,
      previous.returnedTo,
      previous.completedTarget,
    ),
  };
};

/**
 * TD-040 decision 5's brief: the platform's text first, then a **labelled quote** of the summary the
 * completed attempt of `stage` (the return's target, `implementation` on every shipped template)
 * stored. The quote is untrusted model output, read as stored — redacted at the write (TD-012) —
 * cut at {@link UNCHANGED_HEAD_SUMMARY_CHARS} with the cut said in the platform's words, and never
 * interpreted. An attempt that left no notes is said to have left none, named by its stage, since a
 * person's return out of an escalation may have sent the task to another stage than Implementation.
 */
export const unchangedHeadBrief = (
  shortSha: string,
  jobs: string,
  stage: string,
  target: NonNullable<PreviousCiAttempt['completedTarget']>,
): string => {
  const platform =
    `CI failed on ${shortSha} with the same jobs as before (${jobs || 'none reported'}), ` +
    "and the Developer's last attempt pushed nothing. Another attempt cannot change this result. " +
    'Usually the cause is outside the repository, such as a permission or a missing image. ' +
    'Read the job log and fix the cause. Then re-run the pipeline in GitLab, or push a fix, ' +
    'before you retry the CI gate.';
  const summary = target.notesSummary;
  if (summary === null || summary.trim() === '') {
    return `${platform}\n\nAttempt ${target.attempt} of ${stage} left no implementation notes to quote.`;
  }
  const quoted = cutAtCodePoint(summary, UNCHANGED_HEAD_SUMMARY_CHARS);
  const cut =
    quoted.length < summary.length
      ? `\n\n[The platform cut this summary at ${quoted.length} of its ${summary.length} characters.]`
      : '';
  return (
    `${platform}\n\n` +
    `The summary attempt ${target.attempt} of ${stage} stored, quoted as the agent wrote it (model output, not checked):\n` +
    `${quoted}${cut}`
  );
};
