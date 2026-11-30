/**
 * The *Verify your email* rate limit, decided (BACKLOG 1679, S-31.2): each limit tested from both
 * sides, and the wait it answers. The lock and the shared count are the integration tier's
 * (`test/integration/server/email-verification.integration.test.ts`).
 */
import { describe, expect, it } from 'vitest';
import {
  decideEmailVerificationAsk,
  EMAIL_VERIFICATION_LIMITS,
} from './email-verification-queries.js';

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

describe('decideEmailVerificationAsk', () => {
  it('admits a first ask', () => {
    expect(decideEmailVerificationAsk({ nowMs: NOW, personAsksMs: [], channelAsksMs: [] })).toEqual(
      { status: 'admitted' },
    );
  });

  it('refuses a second ask inside a minute, and says when the minute is over', () => {
    expect(
      decideEmailVerificationAsk({
        nowMs: NOW,
        personAsksMs: [NOW - 20 * SECOND],
        channelAsksMs: [NOW - 20 * SECOND],
      }),
    ).toEqual({ status: 'limited', limit: 'person_cooldown', retryAfterSeconds: 40 });
    // The other side of the boundary: a minute and a second later, admitted.
    expect(
      decideEmailVerificationAsk({
        nowMs: NOW,
        personAsksMs: [NOW - MINUTE - SECOND],
        channelAsksMs: [NOW - MINUTE - SECOND],
      }).status,
    ).toBe('admitted');
  });

  it('refuses a sixth ask in a day, until the oldest of the five leaves the window', () => {
    const five = [20, 15, 10, 5, 2].map((hours) => NOW - hours * HOUR);
    expect(EMAIL_VERIFICATION_LIMITS.personPerDay).toBe(5);
    expect(
      decideEmailVerificationAsk({ nowMs: NOW, personAsksMs: five, channelAsksMs: [] }),
    ).toEqual({ status: 'limited', limit: 'person_day', retryAfterSeconds: 4 * 60 * 60 });
    expect(
      decideEmailVerificationAsk({ nowMs: NOW, personAsksMs: five.slice(1), channelAsksMs: [] })
        .status,
    ).toBe('admitted');
    // An ask older than a day does not count.
    expect(
      decideEmailVerificationAsk({
        nowMs: NOW,
        personAsksMs: [NOW - 25 * HOUR, ...five.slice(1)],
        channelAsksMs: [],
      }).status,
    ).toBe('admitted');
  });

  it('refuses everybody past the channel’s hourly budget, and admits the one under it', () => {
    const full = Array.from(
      { length: EMAIL_VERIFICATION_LIMITS.channelPerHour },
      (_, index) => NOW - 59 * MINUTE + index * SECOND,
    );
    expect(
      decideEmailVerificationAsk({ nowMs: NOW, personAsksMs: [], channelAsksMs: full }),
    ).toEqual({ status: 'limited', limit: 'channel_hour', retryAfterSeconds: 60 });
    expect(
      decideEmailVerificationAsk({ nowMs: NOW, personAsksMs: [], channelAsksMs: full.slice(1) })
        .status,
    ).toBe('admitted');
  });

  it('never answers a wait shorter than a second', () => {
    const decision = decideEmailVerificationAsk({
      nowMs: NOW,
      personAsksMs: [NOW - MINUTE + 1],
      channelAsksMs: [],
    });
    expect(decision).toEqual({ status: 'limited', limit: 'person_cooldown', retryAfterSeconds: 1 });
  });
});
