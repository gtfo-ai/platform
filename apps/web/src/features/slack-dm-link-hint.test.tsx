/**
 * *Settings → Your accounts* says how a person's Slack direct messages reach them (S-31.4
 * acceptance 3): with no linked Slack account the page names who links it and what to give them;
 * with one linked it says nothing.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { YOUR_ACCOUNTS_WORDS } from '../ui/humanize-accounts.js';
import { SlackDirectMessageHint } from './your-accounts.js';

afterEach(() => {
  cleanup();
});

describe('the Slack direct-message hint on Your accounts', () => {
  it('tells a person with no linked Slack account how to get one linked', () => {
    render(<SlackDirectMessageHint identities={[{ provider: 'jira-cloud' }]} />);
    const hint = screen.getByRole('region', { name: YOUR_ACCOUNTS_WORDS.slackHintTitle });
    expect(hint.textContent).toContain('Settings → Linked accounts');
    expect(hint.textContent).toContain('member id');
    // Never an email match: the words say who states the link.
    expect(hint.textContent).toContain('administrator');
  });

  it('says it with nothing linked at all', () => {
    render(<SlackDirectMessageHint identities={[]} />);
    expect(screen.getByText(YOUR_ACCOUNTS_WORDS.slackHintTitle)).toBeDefined();
  });

  it('says nothing once a Slack account is linked', () => {
    const { container } = render(
      <SlackDirectMessageHint identities={[{ provider: 'gitlab' }, { provider: 'slack' }]} />,
    );
    expect(container.querySelector('[data-slack-dm-hint]')).toBeNull();
    expect(screen.queryByText(YOUR_ACCOUNTS_WORDS.slackHintTitle)).toBeNull();
  });
});
