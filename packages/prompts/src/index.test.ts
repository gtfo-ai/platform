/**
 * What a shipped role prompt has to satisfy, checked over **every** role rather than over the one
 * the author remembered (standing rule 68: a behaviour parameterised over a set gets a test
 * parameterised over the same set — and ten roles are a set).
 */
import { agentRoleSchema, threadReplySchema } from '@platform/contracts';
import { describe, expect, it } from 'vitest';
import { packageId, ROLE_PROMPT_VERSIONS, ROLE_PROMPTS, rolePromptPath } from './index.js';

const ROLES = agentRoleSchema.options;

describe('@platform/prompts', () => {
  it('is wired into the workspace', () => {
    expect(packageId).toBe('@platform/prompts');
  });

  it('ships one prompt per role in `AgentRole`, and no others', () => {
    expect(Object.keys(ROLE_PROMPTS).sort()).toEqual([...ROLES].sort());
    expect(Object.keys(ROLE_PROMPT_VERSIONS).sort()).toEqual([...ROLES].sort());
  });
});

describe.each(ROLES.map((role) => [role] as const))('the %s prompt', (role) => {
  const prompt = ROLE_PROMPTS[role];

  it('is substantial prose rather than a placeholder', () => {
    expect(prompt.text.length).toBeGreaterThan(600);
    expect(prompt.text).toContain('\n');
    expect(rolePromptPath(role).endsWith(`${role}/prompt.md`)).toBe(true);
  });

  it('carries a version and a role name the assembler can put in the platform voice', () => {
    // Mirrors `SAFE_ATTRIBUTE_VALUE` in `@platform/domain`, which this package may not import (the
    // dependency rule: prompts sees contracts and nothing else). The **binding** check is
    // `test/contract/prompts/role-prompts.contract.test.ts`, which imports both and drives the real
    // assembler over every shipped prompt; this one is here so a bad version fails in its own
    // package too.
    expect(prompt.version).toMatch(/^[A-Za-z0-9._/-]{1,512}$/);
    expect(prompt.role).toMatch(/^[A-Za-z0-9._/-]{1,512}$/);
  });

  it('contains no invisible character a reviewer of the diff could not see', () => {
    // The class CLAUDE.md's NUL rule is the loudest member of: a source whose diff hides the point
    // of the change. A prompt is source, and a zero-width character in one is invisible twice over
    // — in the diff and in the rendered prompt.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point.
    expect(prompt.text).not.toMatch(/[\u{0000}-\u{0008}\u{000B}-\u{001F}\u{007F}-\u{009F}]/u);
    expect(prompt.text).not.toMatch(
      /[\u{00AD}\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}\u{FEFF}]/u,
    );
  });
});

/** Sentences, whitespace folded: what the per-sentence checks below read. */
const sentencesOf = (text: string): readonly string[] =>
  text
    .replaceAll(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => sentence.length > 0);

/** Every backticked or double-quoted span of a sentence. */
const quotedSpans = (sentence: string): readonly string[] =>
  [...sentence.matchAll(/`([^`]+)`|"([^"]+)"|“([^”]+)”/g)].map(
    (match) => match[1] ?? match[2] ?? match[3] ?? '',
  );

describe.each(ROLES.map((role) => [role] as const))(
  'the %s prompt and the conversation',
  (role) => {
    const text = ROLE_PROMPTS[role].text;

    it('says the conversation blocks and `get_conversation` are data (WP-176 (a))', () => {
      for (const name of ['`conversation`', '`conversation_author`', '`conversation_path`']) {
        expect(text, name).toContain(name);
      }
      expect(text).toMatch(/Both are \*\*data\*\* \(non-negotiable 1\)/);
      expect(text).toContain('`platform="true"`');
      // `get_conversation` is in every role's list since WP-180 and production serves it since
      // WP-181 (criterion (8)), so the prompt **instructs** rather than hedges: one sentence tells the
      // agent to call it, and no sentence naming it says *when* or *if your (platform) tools*
      // include it — the hedge the role-prompts contract keeps for the four unbuilt tools.
      const naming = sentencesOf(text).filter((sentence) =>
        sentence.includes('`get_conversation`'),
      );
      expect(naming.length).toBeGreaterThan(0);
      for (const sentence of naming) {
        expect(sentence).not.toMatch(/\b(when|if) your (platform )?tool(s| list)\b/i);
      }
      expect(naming).toContainEqual(
        expect.stringMatching(
          /^Call `get_conversation` to read the same notes and comments as JSON\.$/,
        ),
      );
    });

    it('names no tracker status: a sentence about a ticket status quotes only slot-like identifiers (WP-176 (e))', () => {
      // A status name belongs to a project's tracker and its binding, never to a shipped prompt; the
      // prompt names a slot by its product name (`in_progress`, `returned`) or not at all. The residual
      // is stated: an unquoted name in plain prose is not seen.
      const aboutStatus = sentencesOf(text).filter(
        (sentence) => /\bstatus(es)?\b/i.test(sentence) && /\b(ticket|tracker)\b/i.test(sentence),
      );
      for (const sentence of aboutStatus) {
        for (const span of quotedSpans(sentence)) {
          expect(span, sentence).toMatch(/^[a-z][a-z0-9_]*$/);
        }
      }
    });
  },
);

describe('the Developer and the conversation (WP-176 (b))', () => {
  const text = ROLE_PROMPTS.developer.text;

  it('names `thread_replies` and every reply kind the artifact schema has', () => {
    expect(text).toContain('`thread_replies`');
    for (const kind of threadReplySchema.shape.kind.options) {
      expect(text, kind).toContain(`\`${kind}\``);
    }
  });

  it('answers a mixed note one entry per request and never claims a person’s action done', () => {
    expect(text).toContain('one entry per request');
    expect(text).toContain('Never claim that a person');
  });

  it('reads the conversation on a return that carries no request, and asks when it finds nothing', () => {
    expect(text).toMatch(/A return may carry no request at all/);
    expect(text).toMatch(/If you find nothing to fix/);
  });
});

describe('the Reviewer and the conversation (WP-176 (c))', () => {
  const text = ROLE_PROMPTS.reviewer.text;

  it('resolves only its own finding threads, never a person’s', () => {
    expect(text).toContain('`resolved_threads`');
    expect(text).toContain('agentic:review-finding:');
    expect(text).toContain("Never a person's thread");
  });
});

/**
 * S-32.3: a new test is written the way its neighbouring tests are, and a Reviewer holds it to them.
 * The eval cases never meet a model here, so these are the checks that fail when the rule is taken
 * out of the prompt. Whitespace is folded, so re-wrapping a line is not a failure.
 */
const folded = (text: string): string => text.replaceAll(/\s+/g, ' ');

describe('the Developer and neighbouring tests (S-32.3 (1))', () => {
  const text = folded(ROLE_PROMPTS.developer.text);

  it('reads the neighbouring tests first and writes the new one in their structure', () => {
    expect(text).toContain(
      'Before you write one, read the existing tests in its directory — or, when it has none, in the nearest directory that has tests',
    );
    expect(text).toContain('their structure, naming, helpers and fixtures');
    expect(text).toContain(
      'If they build each test from given/when/then helper methods, so does yours, even when no rule file says so.',
    );
    expect(text).toContain('Where they disagree, follow the shape most of them use.');
  });

  it('records a deliberate departure in `deviations_from_plan`, naming the neighbour', () => {
    expect(text).toContain(
      'A test you deliberately write in another shape is a deviation: record it in `deviations_from_plan`, naming the neighbouring test file and why.',
    );
  });
});

describe('the Reviewer and neighbouring tests (S-32.3 (2))', () => {
  const text = folded(ROLE_PROMPTS.reviewer.text);

  it('raises a departure as one `conventions` finding per file, `minor` unless a rule states it, naming a neighbour', () => {
    expect(text).toContain('**Does a new test look like its neighbours?**');
    expect(text).toContain(
      'is a `conventions` finding: `minor` by default, `major` only when a project rule file states that structure. One finding per new test file, not per test. Its `explanation` names a neighbouring test file as evidence.',
    );
  });

  it('raises nothing when there are no neighbouring tests', () => {
    expect(text).toContain(
      'With no neighbouring tests there is nothing to depart from, and no finding.',
    );
  });

  it('does not let the unenforced-style rule suppress the finding', () => {
    expect(text).toContain("A new test's structure is not formatting");
  });
});
