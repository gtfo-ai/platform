/**
 * **A person's quiet hours: until when is a message held?** (BD-036's 2026-11-30 amendment item 3,
 * TD-039 amendment B, S-31.6.)
 *
 * One pure function, {@link quietHeldUntil}, over the window, the zone and the instant: outside the
 * window it answers `null` (send now); inside it answers **the window's next end, as an instant** —
 * defined by what it means rather than by a calendar formula: *the first instant after `at` whose
 * wall-clock reading in the zone is outside the window*. So the instant just before the answer is
 * always inside the window, the answer itself never is, and every instant between `at` and the
 * answer is quiet.
 *
 * ## Why not `zonedTimeToInstant(end)`
 *
 * That resolves a reading for a **deadline**, and both of its DST rules are wrong for a window's end:
 *
 *  - **an end inside the spring-forward gap** (`02:30` in `Europe/Prague` on the last Sunday of
 *    March) resolves to `03:30` — but the clock jumps from `01:59:59` to `03:00:00`, past the end,
 *    so the window is over at the jump, half an hour earlier;
 *  - **an end inside the autumn repeated hour** (`02:30` read twice) resolves to the *later*
 *    reading — but a message held on the first pass is due at the first `02:30`.
 *
 * So the zone's offset is walked instead: between two offset changes the wall clock is linear, the
 * next reading of the end minute is plain arithmetic, and a change of offset is itself a moment the
 * reading may leave the window (the jump over a gap's end, or a fall-back that lands outside).
 * `scheduling/zoned-time.ts`'s explicit-zone arithmetic throughout; the host's zone is never read.
 *
 * **What it assumes, stated**: two offset changes are at least an hour apart (every zone in the IANA
 * database since 1970), because the walk looks for a change by the hour and then bisects.
 */
import type { IsoDateTime } from '@platform/contracts';
import { inQuietWindow, minutesOfTimeOfDay } from '@platform/domain';
import { isValidTimeZone, zonedParts, zoneOffsetMs } from '../scheduling/zoned-time.js';

/** A person's daily window: `HH:MM` local times in their zone, `[starts_at, ends_at)`. */
export interface QuietWindow {
  /** `HH:MM`, inclusive. */
  readonly startsAt: string;
  /** `HH:MM`, exclusive. May be before `startsAt`: the window crosses midnight. */
  readonly endsAt: string;
}

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;
/** Far past any window's end: a window is shorter than a day, and a zone moves by hours. */
const HORIZON_MS = 3 * MS_PER_DAY;

/** Whether the wall clock in `timeZone` at `instantMs` reads inside the window. */
export const insideQuietWindow = (
  window: QuietWindow,
  timeZone: string,
  instantMs: number,
): boolean => {
  const parts = zonedParts(new Date(instantMs), timeZone);
  return inQuietWindow(parts.hour * 60 + parts.minute, {
    from: window.startsAt,
    to: window.endsAt,
  });
};

/** The first instant in `(from, limit]` at which the zone's offset is no longer `offset`, or `limit`. */
const nextOffsetChange = (
  from: number,
  offset: number,
  timeZone: string,
  limit: number,
): number => {
  let previous = from;
  for (let probe = from + MS_PER_HOUR; ; probe += MS_PER_HOUR) {
    const at = Math.min(probe, limit);
    if (zoneOffsetMs(at, timeZone) !== offset) {
      // Bisect `(previous, at]` down to the millisecond: `previous` still has the old offset.
      let low = previous;
      let high = at;
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (zoneOffsetMs(middle, timeZone) === offset) {
          low = middle;
        } else {
          high = middle;
        }
      }
      return high;
    }
    if (at === limit) {
      return limit;
    }
    previous = at;
  }
};

/**
 * Until when a message decided at `at` is held by the window, in `timeZone` — `null` when `at` is
 * outside it. Pure; throws only on a malformed window or an unknown zone, which the caller checks
 * first (the API refuses both at save).
 */
export const quietHeldUntil = (
  window: QuietWindow,
  timeZone: string,
  at: IsoDateTime | Date,
): IsoDateTime | null => {
  const start = minutesOfTimeOfDay(window.startsAt);
  const end = minutesOfTimeOfDay(window.endsAt);
  if (start === end) {
    throw new Error(`a quiet window's two ends may not be equal (${window.startsAt})`);
  }
  if (!isValidTimeZone(timeZone)) {
    throw new Error(`unknown time zone ${JSON.stringify(timeZone)}`);
  }
  const atMs = typeof at === 'string' ? Date.parse(at) : at.getTime();
  if (Number.isNaN(atMs)) {
    throw new Error(`not an instant: ${String(at)}`);
  }
  if (!insideQuietWindow(window, timeZone, atMs)) {
    return null;
  }
  const limit = atMs + HORIZON_MS;
  let segmentStart = atMs;
  while (segmentStart < limit) {
    if (segmentStart !== atMs && !insideQuietWindow(window, timeZone, segmentStart)) {
      // The offset changed and the new reading is outside: the jump itself ended the window.
      return new Date(segmentStart).toISOString() as IsoDateTime;
    }
    const offset = zoneOffsetMs(segmentStart, timeZone);
    const segmentEnd = nextOffsetChange(segmentStart, offset, timeZone, limit);
    // Inside this segment the wall clock is `instant + offset`, linear. The reading is inside the
    // window, so its minute is not the end minute: the next reading of the end is strictly later.
    const local = segmentStart + offset;
    const localDay = Math.floor(local / MS_PER_DAY) * MS_PER_DAY;
    let endLocal = localDay + end * MS_PER_MINUTE;
    if (endLocal <= local) {
      endLocal += MS_PER_DAY;
    }
    const endInstant = endLocal - offset;
    if (endInstant < segmentEnd) {
      return new Date(endInstant).toISOString() as IsoDateTime;
    }
    segmentStart = segmentEnd;
  }
  // Unreachable for a window shorter than a day in a zone whose offset changes at most hourly.
  throw new Error('a quiet window has no end within three days');
};

/**
 * {@link quietHeldUntil} for stored data, which never throws: a zone this runtime no longer knows
 * (a renamed IANA zone after an ICU update) falls back to `fallbackZone`, and a window that is
 * still unreadable holds nothing. The decision runs inside its cause's transaction, and a throw
 * there would dead-letter the event and escalate the task over a notification — which TD-039
 * decision 5 forbids — so the caller logs `fellBack` and sends rather than fails.
 */
export const heldUntilForStoredWindow = (
  window: (QuietWindow & { readonly timeZone: string | null }) | null,
  fallbackZone: string,
  at: IsoDateTime,
): { readonly heldUntil: IsoDateTime | null; readonly fellBack: boolean } => {
  if (window === null) {
    return { heldUntil: null, fellBack: false };
  }
  const wanted = window.timeZone ?? fallbackZone;
  const zone = isValidTimeZone(wanted) ? wanted : fallbackZone;
  try {
    return { heldUntil: quietHeldUntil(window, zone, at), fellBack: zone !== wanted };
  } catch {
    return { heldUntil: null, fellBack: true };
  }
};
