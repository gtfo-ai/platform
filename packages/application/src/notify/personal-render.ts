/**
 * What a personal notification says — **platform text, plain text only** (BD-036 decision 6,
 * TD-039 decision 6, S-31.5).
 *
 * A message is the platform's sentence for its class, the untrusted parts quoted under a label, and
 * one link: the task page built from `APP_BASE_URL` (`taskPageUrl`). Nothing is markup on any
 * channel — the adapters send no HTML part, no `parse_mode`, no `mrkdwn` — so the rules here are
 * about what plain text can still do:
 *
 *  - **The subject is a header value.** CR, LF and every C0/C1 control are removed and it is bounded
 *    to {@link NOTIFICATION_SUBJECT_MAX_CHARS}, so no ticket key can add a header line.
 *  - **An untrusted part is redacted first, then bounded** (WP-30's order: an exact-match redactor
 *    cannot find a secret a cut has halved) — the ticket key and title to
 *    {@link PERSONAL_KEY_MAX_CHARS}/{@link PERSONAL_TITLE_MAX_CHARS}, the blocker brief or question to
 *    {@link PERSONAL_DETAIL_MAX_CHARS} — and quoted: a single-line part on its label's line with its
 *    line breaks folded, a multi-line part with every line prefixed `> `, so a title cannot forge a
 *    line of the platform's own.
 *  - **The only scheme URL is the task page.** A `scheme://` inside untrusted text is defanged
 *    (`https[:]//`), so the platform never appears to vouch for a link in a ticket title. **Residual,
 *    stated**: a client may still autolink a bare domain (`evil.example`), a `www.` prefix or a
 *    `mailto:`-shaped address in a title — TD-039 decision 6's accepted residual, narrowed rather
 *    than closed; the title is bounded and labelled as the ticket's, and the ticket is one click
 *    away on the task page.
 */
import type { PersonalNotificationClass } from '@platform/contracts';
import type { SecretRedactor } from '../ports/integrations/audit.js';
import {
  NOTIFICATION_SUBJECT_MAX_CHARS,
  NOTIFICATION_TEXT_MAX_CHARS,
} from '../ports/integrations/notification.js';
import { boundText } from './render.js';

/** TD-039 decision 6: the ticket key, the ticket title and the brief, each bounded. */
export const PERSONAL_KEY_MAX_CHARS = 200;
export const PERSONAL_TITLE_MAX_CHARS = 200;
export const PERSONAL_DETAIL_MAX_CHARS = 600;

/** C0 and C1 controls and DEL. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the controls are what is removed.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
/** C0 and C1 controls and DEL, except the line feed a multi-line part keeps. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the controls are what is removed.
const CONTROLS_BUT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
/** A URL scheme followed by `//`, anywhere — what a client would turn into a link. */
const SCHEME = /([a-z][a-z0-9+.-]*):\/\//gi;
/** Unicode line and paragraph separators, which some clients break a line on. */
const SEPARATORS = /[\u2028\u2029\u0085]/g;

/** One header-safe line: controls and separators become spaces, runs of spaces collapse. */
export const headerSafe = (value: string, max: number): string =>
  boundText(
    value.replace(SEPARATORS, ' ').replace(CONTROLS, ' ').replace(/ {2,}/g, ' ').trim(),
    max,
  );

const defang = (value: string): string => value.replace(SCHEME, '$1[:]//');

/** An untrusted single-line part: redacted, folded onto one line, defanged, bounded. */
const quotedLine = (value: string, redactor: SecretRedactor, max: number): string =>
  boundText(defang(headerSafe(redactor.redactText(value).value, Number.MAX_SAFE_INTEGER)), max);

/** An untrusted multi-line part: redacted, controls removed, defanged, bounded, each line quoted. */
const quotedBlock = (value: string, redactor: SecretRedactor, max: number): string =>
  boundText(
    defang(
      redactor
        .redactText(value)
        .value.replace(/\r\n?/g, '\n')
        .replace(SEPARATORS, '\n')
        .replace(CONTROLS_BUT_NEWLINE, ' '),
    ).trim(),
    max,
  )
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');

/** The platform's words per class: the subject's verb phrase and the message's first line. */
const WORDS: Readonly<
  Record<
    PersonalNotificationClass,
    { readonly subject: string; readonly lead: string; readonly detail: string }
  >
> = {
  escalation: {
    subject: 'needs you',
    lead: 'Your task needs a person: the pipeline stopped and handed it to you.',
    detail: 'What it needs',
  },
  question: {
    subject: 'has a question for you',
    lead: 'An agent working on your task asked a question and is waiting for the answer.',
    detail: 'The question',
  },
  approval: {
    subject: 'is waiting for an approval',
    lead: 'Your task is waiting for an approval before it goes on.',
    detail: 'What it asks',
  },
  reminder: {
    subject: 'is still waiting for you',
    lead: 'Your task is still waiting: a question or an approval has not been answered.',
    detail: 'Still waiting on',
  },
  qa_waiting: {
    subject: 'is ready for QA',
    lead: 'Your task entered the QA stage and is waiting for a person to test it.',
    detail: 'Note',
  },
  ready_to_merge: {
    subject: 'is ready for you to merge',
    lead: 'Your task is ready for merge, and on this project a person merges.',
    detail: 'Note',
  },
};

export interface PersonalNotificationText {
  readonly subject: string;
  readonly text: string;
}

/**
 * The message for one personal notification. `taskUrl` is the platform's own link
 * (`taskPageUrl(APP_BASE_URL, task)`), `null` only when the configured origin made one past its
 * bound — then the message says to open the task from the board instead.
 */
export const renderPersonalNotification = (input: {
  readonly notificationClass: PersonalNotificationClass;
  readonly ticketKey: string;
  readonly ticketTitle: string | null;
  readonly detail: string | null;
  readonly taskUrl: string | null;
  /** The channel's credentials and the project's bindings', over the platform's patterns. */
  readonly redactor: SecretRedactor;
  /**
   * The channel's own body bound (`capabilities().maxTextChars`) — a provider may frame the text
   * and leave less than the port's ceiling (Telegram). Never above {@link NOTIFICATION_TEXT_MAX_CHARS}.
   */
  readonly maxTextChars?: number;
}): PersonalNotificationText => {
  const words = WORDS[input.notificationClass];
  const key = quotedLine(input.ticketKey, input.redactor, PERSONAL_KEY_MAX_CHARS);
  const subject = headerSafe(
    `${key.length === 0 ? 'Your task' : key} ${words.subject}`,
    NOTIFICATION_SUBJECT_MAX_CHARS,
  );
  const lines = [words.lead, '', `Ticket: "${key}"`];
  if (input.ticketTitle !== null && input.ticketTitle.trim().length > 0) {
    lines.push(
      `Title: "${quotedLine(input.ticketTitle, input.redactor, PERSONAL_TITLE_MAX_CHARS)}"`,
    );
  }
  if (input.detail !== null && input.detail.trim().length > 0) {
    lines.push(
      '',
      `${words.detail}:`,
      quotedBlock(input.detail, input.redactor, PERSONAL_DETAIL_MAX_CHARS),
    );
  }
  lines.push(
    '',
    input.taskUrl === null ? 'Open the task from the board.' : `Open the task: ${input.taskUrl}`,
    '',
    'You are told because you own this task. Choose what reaches you under Settings, Notifications.',
  );
  return {
    subject: subject.length === 0 ? 'A task needs you' : subject,
    text: boundText(
      lines.join('\n'),
      Math.max(
        1,
        Math.min(input.maxTextChars ?? NOTIFICATION_TEXT_MAX_CHARS, NOTIFICATION_TEXT_MAX_CHARS),
      ),
    ),
  };
};

/** A person's own *Send test* message — platform text only, and no link. */
export const personalTestMessage = (): PersonalNotificationText => ({
  subject: 'Test notification from the Agentic platform',
  text: 'This is a test. Messages about your own tasks that wait for you reach you on this channel. Choose what reaches you under Settings, Notifications.',
});
