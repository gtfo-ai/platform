/**
 * `PostgresPersonalNotificationStore`'s statements and its row mapping, over a recording client
 * (S-31.5). What the statements do against PostgreSQL — the unique key, the conditional ending, the
 * recovery's two bounds — is `test/integration/notify/personal-notifications.integration.test.ts`;
 * this holds the shape each method sends and how it reads an answer back.
 */
import type { Transaction } from '@platform/application';
import type { Id, IsoDateTime } from '@platform/contracts';
import { describe, expect, it } from 'vitest';
import { createPostgresPersonalNotificationStore } from './postgres-personal-notification-store.js';

const USER = '00000000-0000-4000-8000-0000000031a1' as Id;
const CHANNEL = '00000000-0000-4000-8000-0000000031c1' as Id;
const TASK = '00000000-0000-4000-8000-0000000031b1' as Id;
const AT = '2026-06-05T16:00:00.000Z' as IsoDateTime;
const HELD = '2026-06-06T05:00:00.000Z' as IsoDateTime;

/** A client that answers each statement with the next scripted answer and records what it got. */
const recording = (answers: { rows?: unknown[]; rowCount?: number }[]) => {
  const sent: { text: string; values: unknown[] }[] = [];
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      sent.push({ text, values });
      const answer = answers.shift() ?? {};
      return { rows: answer.rows ?? [], rowCount: answer.rowCount ?? 0 };
    },
  };
  return { tx: { adapter: 'postgres', client } as unknown as Transaction, sent };
};

const store = createPostgresPersonalNotificationStore();

describe('PostgresPersonalNotificationStore (S-31.5)', () => {
  it('reads live channels, a channel’s provider and the person’s preferences', async () => {
    const { tx, sent } = recording([
      { rows: [{ id: CHANNEL, provider: 'smtp' }] },
      { rows: [{ provider: 'smtp' }] },
      { rows: [] },
      { rows: [{ class: 'qa_waiting', provider: 'smtp', enabled: false }] },
    ]);
    expect(await store.liveChannels(tx)).toEqual([{ id: CHANNEL, provider: 'smtp' }]);
    expect(await store.channelProvider(tx, CHANNEL)).toBe('smtp');
    expect(await store.channelProvider(tx, CHANNEL)).toBeNull();
    expect(await store.preferences(tx, USER)).toEqual([
      { notificationClass: 'qa_waiting', provider: 'smtp', enabled: false },
    ]);
    expect(sent[0]?.text).toContain("type = 'notification' and retired_at is null");
  });

  it('records with the unique key’s on-conflict, answering only what it inserted', async () => {
    const { tx, sent } = recording([{ rows: [{ id: 'n1' }] }]);
    expect(await store.record(tx, [])).toEqual([]);
    expect(
      await store.record(tx, [
        {
          id: 'n1' as Id,
          userId: USER,
          channelId: CHANNEL,
          taskId: TASK,
          notificationClass: 'escalation',
          causeKey: 'event:7',
          createdAt: AT,
          heldUntil: HELD,
        },
      ]),
    ).toEqual(['n1']);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain(
      'on conflict (user_id, channel_id, cause_key, class) do nothing',
    );
    // S-31.6: the quiet window's end is written with the row, as its eighth column.
    expect(sent[0]?.text).toContain('created_at, held_until)');
    expect(sent[0]?.values[7]).toEqual([HELD]);
  });

  it('reads a quiet window, cutting PostgreSQL’s HH:MM:SS to HH:MM (S-31.6)', async () => {
    const { tx, sent } = recording([
      { rows: [{ starts_at: '22:00:00', ends_at: '07:30:00', time_zone: null }] },
      { rows: [{ starts_at: '01:00:00', ends_at: '02:00:00', time_zone: 'Europe/Prague' }] },
      { rows: [] },
    ]);
    expect(await store.quietHours(tx, USER)).toEqual({
      startsAt: '22:00',
      endsAt: '07:30',
      timeZone: null,
    });
    expect(await store.quietHours(tx, USER)).toEqual({
      startsAt: '01:00',
      endsAt: '02:00',
      timeZone: 'Europe/Prague',
    });
    expect(await store.quietHours(tx, USER)).toBeNull();
    expect(sent[0]?.values).toEqual([USER]);
  });

  it('re-holds only a pending row, and says whether it did (S-31.6)', async () => {
    const { tx, sent } = recording([{ rowCount: 1 }, { rowCount: 0 }]);
    expect(await store.holdUntil(tx, { id: 'n1' as Id, heldUntil: HELD })).toBe(true);
    expect(await store.holdUntil(tx, { id: 'n1' as Id, heldUntil: HELD })).toBe(false);
    expect(sent[0]?.text).toContain("status = 'pending'");
    expect(sent[0]?.values).toEqual(['n1', HELD]);
  });

  it('loads a row, and answers null for none', async () => {
    const { tx } = recording([
      {
        rows: [
          {
            id: 'n1',
            user_id: USER,
            channel_id: CHANNEL,
            task_id: TASK,
            class: 'reminder',
            cause_key: 'reminder:x',
            status: 'pending',
            reason: null,
            held_until: new Date(AT),
            recovery_attempted_at: null,
            created_at: AT,
          },
        ],
      },
      { rows: [] },
    ]);
    expect(await store.load(tx, 'n1' as Id)).toEqual({
      id: 'n1',
      userId: USER,
      channelId: CHANNEL,
      taskId: TASK,
      notificationClass: 'reminder',
      causeKey: 'reminder:x',
      status: 'pending',
      reason: null,
      heldUntil: AT,
      recoveryAttemptedAt: null,
      createdAt: AT,
    });
    expect(await store.load(tx, 'n2' as Id)).toBeNull();
  });

  it('answers where a person is reached by kind, and why not', async () => {
    const { tx } = recording([
      { rows: [{ status: 'active' }] },
      { rows: [{ email: 'a@example.test', email_verified: true }] },
      { rows: [{ email: 'a@example.test', email_verified: false }] },
      { rows: [{ external_id: 'U1' }] },
      { rows: [] },
      { rows: [{ address: '42', status: 'linked' }] },
      { rows: [{ address: '42', status: 'unreachable' }] },
      { rows: [] },
    ]);
    expect(await store.userActive(tx, USER)).toBe(true);
    const ask = (kind: 'email' | 'chat_id' | 'user_id') =>
      store.recipient(tx, { userId: USER, channelId: CHANNEL, kind });
    expect(await ask('email')).toEqual({ kind: 'address', address: 'a@example.test' });
    expect(await ask('email')).toEqual({ kind: 'skip', reason: 'email_unverified' });
    expect(await ask('user_id')).toEqual({ kind: 'address', address: 'U1' });
    expect(await ask('user_id')).toEqual({ kind: 'skip', reason: 'no_address' });
    expect(await ask('chat_id')).toEqual({ kind: 'address', address: '42' });
    expect(await ask('chat_id')).toEqual({ kind: 'skip', reason: 'unreachable' });
    expect(await ask('chat_id')).toEqual({ kind: 'skip', reason: 'no_address' });
  });

  it('ends, marks and finds stranded rows with the conditions it was given', async () => {
    const { tx, sent } = recording([
      {},
      { rowCount: 1 },
      { rowCount: 0 },
      {
        rows: [{ id: 'n1', task_id: TASK, held_until: null, recovery_attempted_at: AT }],
      },
      { rowCount: 1 },
    ]);
    await store.markUnreachable(tx, { userId: USER, channelId: CHANNEL, at: AT });
    expect(
      await store.finish(tx, { id: 'n1' as Id, status: 'delivered', reason: null, at: AT }),
    ).toBe(true);
    expect(
      await store.finish(tx, { id: 'n1' as Id, status: 'failed', reason: 'stranded', at: AT }),
    ).toBe(false);
    expect(await store.stranded(tx, { dueBefore: AT, attemptedBefore: AT, limit: 5 })).toEqual([
      { id: 'n1', taskId: TASK, heldUntil: null, recoveryAttemptedAt: AT },
    ]);
    expect(await store.markRecoveryAttempt(tx, { id: 'n1' as Id, at: AT })).toBe(true);
    expect(sent[1]?.text).toContain("status = 'pending'");
    expect(sent[3]?.values).toEqual([AT, 5, AT]);
    expect(sent[4]?.text).toContain('recovery_attempted_at is null');
  });
});
