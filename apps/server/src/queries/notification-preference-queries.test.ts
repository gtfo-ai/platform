/**
 * The settings screen's reads and write over a recording `Database` (S-31.5): the live channels,
 * the stored cells, the upsert with its `human_actions` row in one transaction, and where a person
 * is reached on each kind of channel — the duty's rule, spelled for the screen.
 */
import { describe, expect, it } from 'vitest';
import type { Database } from './identity-queries.js';
import {
  listLiveNotificationChannels,
  readNotificationPreferences,
  recipientOf,
  saveNotificationPreferences,
} from './notification-preference-queries.js';

const USER = '00000000-0000-4000-8000-0000000031a1';
const CHANNEL = '00000000-0000-4000-8000-0000000031c1';

const database = (answers: unknown[][]) => {
  const executed: unknown[] = [];
  const inserted: unknown[] = [];
  const execute = async (query: unknown) => {
    executed.push(query);
    return { rows: answers.shift() ?? [] };
  };
  const insert = () => ({
    values: (values: unknown) => {
      inserted.push(values);
      return { returning: async () => [{ id: 'action-1' }] };
    },
  });
  const db = {
    execute,
    transaction: async (work: (tx: unknown) => Promise<void>) => work({ execute, insert }),
  } as unknown as Database;
  return { db, executed, inserted };
};

describe('notification preference queries (S-31.5)', () => {
  it('reads the live channels and the person’s cells', async () => {
    const { db } = database([
      [{ id: CHANNEL, provider: 'smtp' }],
      [{ class: 'reminder', provider: 'smtp', enabled: false }],
    ]);
    expect(await listLiveNotificationChannels(db)).toEqual([{ id: CHANNEL, provider: 'smtp' }]);
    expect(await readNotificationPreferences(db, USER)).toEqual([
      { notificationClass: 'reminder', provider: 'smtp', enabled: false },
    ]);
  });

  it('upserts each cell and records one human action naming them', async () => {
    const { db, executed, inserted } = database([]);
    await saveNotificationPreferences(db, {
      userId: USER,
      cells: [
        { notificationClass: 'qa_waiting', provider: 'smtp', enabled: false },
        { notificationClass: 'question', provider: 'smtp', enabled: true },
      ],
    });
    expect(executed).toHaveLength(2);
    expect(inserted).toEqual([
      {
        taskId: null,
        userId: USER,
        action: 'notification_preferences.update',
        params: {
          cells: [
            { class: 'qa_waiting', provider: 'smtp', enabled: false },
            { class: 'question', provider: 'smtp', enabled: true },
          ],
        },
      },
    ]);
  });

  it('answers where a person is reached by kind, and why not', async () => {
    const { db } = database([
      [{ email: 'a@example.test', email_verified: true }],
      [{ email: 'a@example.test', email_verified: false }],
      [{ external_id: 'U1' }],
      [],
      [{ address: '42', status: 'linked' }],
      [{ address: '42', status: 'unreachable' }],
      [],
    ]);
    const ask = (kind: 'email' | 'chat_id' | 'user_id') =>
      recipientOf(db, { userId: USER, channelId: CHANNEL, kind });
    expect(await ask('email')).toEqual({ kind: 'address', address: 'a@example.test' });
    expect(await ask('email')).toEqual({ kind: 'skip', reason: 'email_unverified' });
    expect(await ask('user_id')).toEqual({ kind: 'address', address: 'U1' });
    expect(await ask('user_id')).toEqual({ kind: 'skip', reason: 'no_address' });
    expect(await ask('chat_id')).toEqual({ kind: 'address', address: '42' });
    expect(await ask('chat_id')).toEqual({ kind: 'skip', reason: 'unreachable' });
    expect(await ask('chat_id')).toEqual({ kind: 'skip', reason: 'no_address' });
  });
});
