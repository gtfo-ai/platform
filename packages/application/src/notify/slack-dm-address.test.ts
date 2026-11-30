/**
 * The `slack-dm` recipient (S-31.4 acceptance 3): the person's linked Slack row only, and a person
 * with none is `skipped: no_address`.
 */
import { describe, expect, it } from 'vitest';
import { type LinkedSlackIdentity, slackDmRecipientOf } from './slack-dm-address.js';

const row = (overrides: Partial<LinkedSlackIdentity> = {}): LinkedSlackIdentity => ({
  provider: 'slack',
  externalId: 'U0FAKEPERSON1',
  kind: 'person',
  createdAt: '2026-11-01T10:00:00.000Z',
  ...overrides,
});

describe('slackDmRecipientOf', () => {
  it('answers the linked Slack user id', () => {
    expect(slackDmRecipientOf([row()])).toEqual({ kind: 'address', recipient: 'U0FAKEPERSON1' });
  });

  it('is skipped: no_address for a person with no linked account at all', () => {
    expect(slackDmRecipientOf([])).toEqual({ kind: 'skipped', reason: 'no_address' });
  });

  it('never borrows another provider’s account, a machine row or a channel id', () => {
    expect(
      slackDmRecipientOf([
        row({ provider: 'jira-cloud', externalId: '557058:fake' }),
        row({ provider: 'gitlab', externalId: 'U0FAKEGITLAB' }),
        row({ kind: 'machine', externalId: 'U0FAKEBOT01' }),
        row({ externalId: 'C0FAKECHAN1' }),
        row({ externalId: 'u0lowercase' }),
      ]),
    ).toEqual({ kind: 'skipped', reason: 'no_address' });
  });

  it('accepts an Enterprise Grid W… id', () => {
    expect(slackDmRecipientOf([row({ externalId: 'W0FAKEGRID1' })])).toEqual({
      kind: 'address',
      recipient: 'W0FAKEGRID1',
    });
  });

  it('picks the oldest link of several, then the smallest id, whatever the read order', () => {
    const older = row({ externalId: 'U0FAKEOLDER', createdAt: '2026-10-01T10:00:00.000Z' });
    const newer = row({ externalId: 'U0FAKEAAAAA', createdAt: '2026-11-20T10:00:00.000Z' });
    expect(slackDmRecipientOf([newer, older])).toEqual({
      kind: 'address',
      recipient: 'U0FAKEOLDER',
    });
    expect(slackDmRecipientOf([older, newer])).toEqual({
      kind: 'address',
      recipient: 'U0FAKEOLDER',
    });
    const tieB = row({ externalId: 'U0FAKEBBBBB' });
    const tieA = row({ externalId: 'U0FAKEAAAAA' });
    expect(slackDmRecipientOf([tieB, tieA])).toEqual({ kind: 'address', recipient: 'U0FAKEAAAAA' });
  });
});
