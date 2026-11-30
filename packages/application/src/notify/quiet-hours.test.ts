/**
 * The held-until function of quiet hours (S-31.6 acceptance (2), TD-039 amendment B): pure, over the
 * window, the zone and the instant. Inside the window it answers the window's next end as an
 * instant; outside, `null`. Pinned by hand across midnight and over both of `Europe/Prague`'s DST
 * changes in 2026 (29 March 01:00Z, 25 October 01:00Z), and held by a property over random windows,
 * zones and instants: the answer is after the instant, never inside the window, and the instant
 * just before it — and every instant between — is inside.
 */
import type { IsoDateTime } from '@platform/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  heldUntilForStoredWindow,
  insideQuietWindow,
  type QuietWindow,
  quietHeldUntil,
} from './quiet-hours.js';

const PRAGUE = 'Europe/Prague';
const NIGHT: QuietWindow = { startsAt: '22:00', endsAt: '07:00' };
const at = (value: string): IsoDateTime => value as IsoDateTime;

describe('quietHeldUntil — by hand', () => {
  it('answers null outside the window, at its end, and before its start', () => {
    expect(quietHeldUntil(NIGHT, PRAGUE, at('2026-06-01T12:00:00Z'))).toBeNull();
    // 07:00 CEST is the end, and the end is not inside: [start, end).
    expect(quietHeldUntil(NIGHT, PRAGUE, at('2026-06-01T05:00:00Z'))).toBeNull();
    // 21:59 CEST is one minute before the start.
    expect(quietHeldUntil(NIGHT, PRAGUE, at('2026-06-01T19:59:00Z'))).toBeNull();
  });

  it('holds across midnight: before midnight to the next morning, after midnight to this one', () => {
    // 23:30 CEST on 1 June → 07:00 CEST on 2 June.
    expect(quietHeldUntil(NIGHT, PRAGUE, at('2026-06-01T21:30:00Z'))).toBe(
      '2026-06-02T05:00:00.000Z',
    );
    // 22:00 CEST exactly is inside: the start is.
    expect(quietHeldUntil(NIGHT, PRAGUE, at('2026-06-01T20:00:00Z'))).toBe(
      '2026-06-02T05:00:00.000Z',
    );
    // 05:00 CEST on 1 June → 07:00 CEST the same morning.
    expect(quietHeldUntil(NIGHT, PRAGUE, at('2026-06-01T03:00:00Z'))).toBe(
      '2026-06-01T05:00:00.000Z',
    );
  });

  it('holds a window that does not cross midnight to its end the same day', () => {
    const lunch: QuietWindow = { startsAt: '12:00', endsAt: '13:30' };
    expect(quietHeldUntil(lunch, 'UTC', at('2026-06-01T12:10:00Z'))).toBe(
      '2026-06-01T13:30:00.000Z',
    );
    expect(quietHeldUntil(lunch, 'UTC', at('2026-06-01T13:30:00Z'))).toBeNull();
  });

  it('reads the window in the zone it is given, never the host’s', () => {
    // 21:30Z is 23:30 in Prague (inside) and 17:30 in New York (outside).
    expect(quietHeldUntil(NIGHT, PRAGUE, at('2026-06-01T21:30:00Z'))).not.toBeNull();
    expect(quietHeldUntil(NIGHT, 'America/New_York', at('2026-06-01T21:30:00Z'))).toBeNull();
  });

  describe('spring forward in Europe/Prague (29 March 2026, 02:00 CET → 03:00 CEST)', () => {
    it('a night across the change ends at 07:00 CEST, an hour of UTC earlier than in winter', () => {
      // 23:00 CET on the 28th → 07:00 CEST on the 29th = 05:00Z (not 06:00Z).
      expect(quietHeldUntil(NIGHT, PRAGUE, at('2026-03-28T22:00:00Z'))).toBe(
        '2026-03-29T05:00:00.000Z',
      );
    });

    it('an end inside the gap ends the window at the jump, not half an hour after it', () => {
      const window: QuietWindow = { startsAt: '22:00', endsAt: '02:30' };
      // 00:00 CET; 02:30 never happens, the clock jumps from 01:59:59 CET to 03:00 CEST at 01:00Z.
      expect(quietHeldUntil(window, PRAGUE, at('2026-03-28T23:00:00Z'))).toBe(
        '2026-03-29T01:00:00.000Z',
      );
    });

    it('a window whose end the gap skips and whose start the jump lands in ends the next day', () => {
      const window: QuietWindow = { startsAt: '03:00', endsAt: '02:30' };
      // 01:30 CET: the jump lands on 03:00 CEST, which is inside again, so the end is 30 March's.
      expect(quietHeldUntil(window, PRAGUE, at('2026-03-29T00:30:00Z'))).toBe(
        '2026-03-30T00:30:00.000Z',
      );
    });
  });

  describe('fall back in Europe/Prague (25 October 2026, 03:00 CEST → 02:00 CET)', () => {
    it('a night across the change ends at 07:00 CET, an hour of UTC later than in summer', () => {
      expect(quietHeldUntil(NIGHT, PRAGUE, at('2026-10-24T21:00:00Z'))).toBe(
        '2026-10-25T06:00:00.000Z',
      );
    });

    it('an end inside the repeated hour is the first 02:30 for a message on the first pass', () => {
      const window: QuietWindow = { startsAt: '01:00', endsAt: '02:30' };
      // 02:15 CEST (first pass) → 02:30 CEST = 00:30Z.
      expect(quietHeldUntil(window, PRAGUE, at('2026-10-25T00:15:00Z'))).toBe(
        '2026-10-25T00:30:00.000Z',
      );
      // 02:15 CET (second pass) → 02:30 CET = 01:30Z.
      expect(quietHeldUntil(window, PRAGUE, at('2026-10-25T01:15:00Z'))).toBe(
        '2026-10-25T01:30:00.000Z',
      );
    });

    it('a fall-back that lands outside the window ends it at the change', () => {
      // Inside: 02:55 and later, or before 01:30. 02:59 CEST is inside; the clock falls back to
      // 02:00 CET, which is outside — and 01:30 is never read on the way.
      const window: QuietWindow = { startsAt: '02:55', endsAt: '01:30' };
      expect(quietHeldUntil(window, PRAGUE, at('2026-10-25T00:58:00Z'))).toBe(
        '2026-10-25T01:00:00.000Z',
      );
    });
  });

  it('refuses equal ends, a malformed time and an unknown zone', () => {
    expect(() =>
      quietHeldUntil({ startsAt: '08:00', endsAt: '08:00' }, 'UTC', at('2026-06-01T08:00:00Z')),
    ).toThrow(/may not be equal/);
    expect(() =>
      quietHeldUntil({ startsAt: '8:00', endsAt: '09:00' }, 'UTC', at('2026-06-01T08:00:00Z')),
    ).toThrow(/HH:MM/);
    expect(() => quietHeldUntil(NIGHT, 'Mars/Olympus', at('2026-06-01T08:00:00Z'))).toThrow(
      /unknown time zone/,
    );
    expect(() => quietHeldUntil(NIGHT, 'UTC', at('not an instant'))).toThrow(/not an instant/);
  });
});

describe('quietHeldUntil — properties', () => {
  const time = fc
    .tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }))
    .map(([hour, minute]) => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`);
  const window = fc
    .tuple(time, time)
    .filter(([startsAt, endsAt]) => startsAt !== endsAt)
    .map(([startsAt, endsAt]): QuietWindow => ({ startsAt, endsAt }));
  const zone = fc.constantFrom(
    'UTC',
    'Europe/Prague',
    'America/New_York',
    'Australia/Sydney',
    'Asia/Kolkata',
    'Pacific/Chatham',
    'America/Santiago',
  );
  // 2020–2030, so both DST changes of every listed zone are in range; a third of the draws are
  // within six hours of a Prague change, where the arithmetic is hardest.
  const instant = fc.oneof(
    fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 0, 1) }),
    fc
      .tuple(
        fc.constantFrom(Date.UTC(2026, 2, 29, 1), Date.UTC(2026, 9, 25, 1)),
        fc.integer({ min: -6 * 3_600_000, max: 6 * 3_600_000 }),
      )
      .map(([change, offset]) => change + offset),
  );

  it('is after the instant, never inside the window, and the window holds until it', () => {
    fc.assert(
      fc.property(
        window,
        zone,
        instant,
        fc.double({ min: 0, max: 1, noNaN: true }),
        (w, z, t, f) => {
          const answer = quietHeldUntil(w, z, new Date(t));
          if (!insideQuietWindow(w, z, t)) {
            expect(answer).toBeNull();
            return;
          }
          expect(answer).not.toBeNull();
          const end = Date.parse(answer as string);
          expect(end).toBeGreaterThan(t);
          expect(insideQuietWindow(w, z, end)).toBe(false);
          expect(insideQuietWindow(w, z, end - 1)).toBe(true);
          // And any instant between: the window does not end before the answer.
          const between = t + Math.floor(f * (end - t - 1));
          expect(insideQuietWindow(w, z, between)).toBe(true);
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe('heldUntilForStoredWindow', () => {
  it('holds nothing without a window', () => {
    expect(heldUntilForStoredWindow(null, PRAGUE, at('2026-06-01T21:30:00Z'))).toEqual({
      heldUntil: null,
      fellBack: false,
    });
  });

  it('reads a null zone as the fallback (the organisation’s)', () => {
    expect(
      heldUntilForStoredWindow({ ...NIGHT, timeZone: null }, PRAGUE, at('2026-06-01T21:30:00Z')),
    ).toEqual({ heldUntil: '2026-06-02T05:00:00.000Z', fellBack: false });
  });

  it('prefers the person’s own zone over the fallback', () => {
    // 21:30Z: 23:30 in Prague, 17:30 in New York — the person's zone says send now.
    expect(
      heldUntilForStoredWindow(
        { ...NIGHT, timeZone: 'America/New_York' },
        PRAGUE,
        at('2026-06-01T21:30:00Z'),
      ),
    ).toEqual({ heldUntil: null, fellBack: false });
  });

  it('falls back, never throws, on a zone this runtime no longer knows', () => {
    expect(
      heldUntilForStoredWindow(
        { ...NIGHT, timeZone: 'Mars/Olympus' },
        PRAGUE,
        at('2026-06-01T21:30:00Z'),
      ),
    ).toEqual({ heldUntil: '2026-06-02T05:00:00.000Z', fellBack: true });
  });

  it('holds nothing, never throws, on a window it cannot read', () => {
    expect(
      heldUntilForStoredWindow(
        { startsAt: '25:00', endsAt: '07:00', timeZone: null },
        PRAGUE,
        at('2026-06-01T21:30:00Z'),
      ),
    ).toEqual({ heldUntil: null, fellBack: true });
  });
});
