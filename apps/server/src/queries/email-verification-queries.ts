/**
 * How often a person may ask for a *Verify your email* link (BACKLOG 1679, S-31.2).
 *
 * The button sends a real email through the organisation's SMTP account, so it is bounded twice:
 * **per person** (one ask a minute, five a day — enough for a typo and a lost email, not enough to
 * fill an inbox) and **per channel** (thirty an hour across everybody — one email channel per
 * organisation, TD-039 decision 1, so the whole organisation's count is the channel's — which keeps
 * a burst of asks from spending the provider's sending quota).
 *
 * The record is the ask's own `human_actions` row, so the count is shared by every API process: the
 * read and the insert happen under one transaction-scoped advisory lock, the steer window's
 * precedent (`routes/commands.ts`), so two simultaneous asks cannot both read "under the limit". An
 * ask that is admitted is counted even when the send then fails — a failing server must not turn the
 * button into an unbounded retry loop.
 */
import { sql } from 'drizzle-orm';
import type { Database } from './identity-queries.js';

export const EMAIL_VERIFICATION_ACTION = 'email_verification.send';

export const EMAIL_VERIFICATION_LIMITS = {
  /** The shortest wait between two asks of one person. */
  personCooldownSeconds: 60,
  /** One person's asks in any 24 hours. */
  personPerDay: 5,
  /** Everybody's asks in any hour — the email channel's budget. */
  channelPerHour: 30,
} as const;

/** What the window held when an ask arrived. Instants in epoch milliseconds. */
export interface EmailVerificationWindow {
  readonly nowMs: number;
  /** The person's asks in the last 24 hours, oldest first. */
  readonly personAsksMs: readonly number[];
  /** Everybody's asks in the last hour, oldest first. */
  readonly channelAsksMs: readonly number[];
}

export type EmailVerificationAdmission =
  | { readonly status: 'admitted' }
  | {
      readonly status: 'limited';
      readonly limit: 'person_cooldown' | 'person_day' | 'channel_hour';
      /** Whole seconds until the ask would be admitted, at least 1. */
      readonly retryAfterSeconds: number;
    };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const secondsUntil = (instantMs: number, nowMs: number): number =>
  Math.max(1, Math.ceil((instantMs - nowMs) / 1000));

/** The decision, pure: which limit an ask meets first, and when it would pass. */
export const decideEmailVerificationAsk = (
  window: EmailVerificationWindow,
): EmailVerificationAdmission => {
  const { nowMs } = window;
  const person = window.personAsksMs.filter((at) => at > nowMs - DAY_MS);
  const latest = person.at(-1);
  if (
    latest !== undefined &&
    latest > nowMs - EMAIL_VERIFICATION_LIMITS.personCooldownSeconds * 1000
  ) {
    return {
      status: 'limited',
      limit: 'person_cooldown',
      retryAfterSeconds: secondsUntil(
        latest + EMAIL_VERIFICATION_LIMITS.personCooldownSeconds * 1000,
        nowMs,
      ),
    };
  }
  if (person.length >= EMAIL_VERIFICATION_LIMITS.personPerDay) {
    const oldest = person[person.length - EMAIL_VERIFICATION_LIMITS.personPerDay] as number;
    return {
      status: 'limited',
      limit: 'person_day',
      retryAfterSeconds: secondsUntil(oldest + DAY_MS, nowMs),
    };
  }
  const channel = window.channelAsksMs.filter((at) => at > nowMs - HOUR_MS);
  if (channel.length >= EMAIL_VERIFICATION_LIMITS.channelPerHour) {
    const oldest = channel[channel.length - EMAIL_VERIFICATION_LIMITS.channelPerHour] as number;
    return {
      status: 'limited',
      limit: 'channel_hour',
      retryAfterSeconds: secondsUntil(oldest + HOUR_MS, nowMs),
    };
  }
  return { status: 'admitted' };
};

/** A fixed key for the advisory lock: every ask of the organisation's one email channel. */
const ASK_LOCK = sql`hashtextextended('email-verification.send', 0)`;

/**
 * Reads the window and, when the ask is admitted, records it — in one transaction under one lock.
 */
export const admitEmailVerificationAsk = async (
  database: Database,
  input: { readonly userId: string; readonly now: Date },
): Promise<EmailVerificationAdmission> =>
  database.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${ASK_LOCK})`);
    const { rows } = await tx.execute<{ user_id: string | null; at_ms: string }>(sql`
      select user_id, (extract(epoch from created_at) * 1000)::bigint::text as at_ms
        from human_actions
       where action = ${EMAIL_VERIFICATION_ACTION}
         and created_at > ${input.now}::timestamptz - interval '24 hours'
       order by created_at`);
    const nowMs = input.now.getTime();
    const decision = decideEmailVerificationAsk({
      nowMs,
      personAsksMs: rows
        .filter((row) => row.user_id === input.userId)
        .map((row) => Number(row.at_ms)),
      channelAsksMs: rows.map((row) => Number(row.at_ms)).filter((at) => at > nowMs - HOUR_MS),
    });
    if (decision.status === 'admitted') {
      await tx.execute(sql`
        insert into human_actions (user_id, action, params, created_at)
        values (${input.userId}, ${EMAIL_VERIFICATION_ACTION}, ${JSON.stringify({ channel: 'smtp' })}::jsonb, ${input.now})`);
    }
    return decision;
  });
