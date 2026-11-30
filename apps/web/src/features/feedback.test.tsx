/**
 * The feedback form's confirmation names where feedback goes (M32 S-32.2, TD-041 item 5): it used
 * to say only *Feedback recorded*, and on a pilot nobody ever read one.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { FEEDBACK_SENT_WORDS, FeedbackForm } from './feedback.js';

afterEach(() => {
  cleanup();
});

const form = (accepted: boolean) =>
  render(
    <FeedbackForm
      heading="Feedback on this task"
      hint="What was good or wrong."
      pending={false}
      error={null}
      accepted={accepted}
      onSubmit={() => {}}
    />,
  );

describe('the feedback confirmation', () => {
  it('says the project’s maintainers get it, in their Inbox', () => {
    const { container } = form(true);
    expect(FEEDBACK_SENT_WORDS).toBe(
      'Sent to this project’s maintainers. They see it in their Inbox.',
    );
    expect(container.querySelector('[data-feedback-sent]')?.textContent).toBe(FEEDBACK_SENT_WORDS);
    expect(screen.queryByText('Feedback recorded.')).toBeNull();
  });

  it('says nothing before a send was accepted', () => {
    const { container } = form(false);
    expect(container.querySelector('[data-feedback-sent]')).toBeNull();
  });
});
