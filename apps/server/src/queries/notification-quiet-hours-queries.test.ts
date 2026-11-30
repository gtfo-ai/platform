/**
 * The quiet-hours reads and write over a recording `Database` (S-31.6): the window read back as
 * `HH:MM`, the upsert or delete with its `human_actions` row in one transaction, and the held list
 * mapped from its rows.
 */
import { describe, expect, it } from 'vitest';
import type { Database } from './identity-queries.js';
import {
  listHeldNotifications,
  readQuietHours,
  saveQuietHours,
} from './notification-quiet-hours-queries.js';

const USER = '00000000-0000-4000-8000-0000000031a1';
const TASK = '00000000-0000-4000-8000-0000000031b1';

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

describe('notification quiet hours queries (S-31.6)', () => {
  it('reads the window as HH:MM, and none when there is no row', async () => {
    const { db } = database([
      [{ starts_at: '22:00:00', ends_at: '07:30:00', time_zone: 'Europe/Prague' }],
      [],
    ]);
    expect(await readQuietHours(db, USER)).toEqual({
      starts_at: '22:00',
      ends_at: '07:30',
      time_zone: 'Europe/Prague',
    });
    expect(await readQuietHours(db, USER)).toBeNull();
  });

  it('upserts a window and deletes none, each with one human action', async () => {
    const { db, executed, inserted } = database([]);
    await saveQuietHours(db, {
      userId: USER,
      window: { starts_at: '22:00', ends_at: '07:00', time_zone: null },
    });
    await saveQuietHours(db, { userId: USER, window: null });
    expect(executed).toHaveLength(2);
    expect(inserted).toEqual([
      {
        taskId: null,
        userId: USER,
        action: 'notification_quiet_hours.update',
        params: { quiet_hours: { starts_at: '22:00', ends_at: '07:00', time_zone: null } },
      },
      {
        taskId: null,
        userId: USER,
        action: 'notification_quiet_hours.update',
        params: { quiet_hours: null },
      },
    ]);
  });

  it('maps the held rows, their instant as ISO', async () => {
    const { db } = database([
      [
        {
          id: 'n1',
          class: 'question',
          task_id: TASK,
          ticket_key: 'ACME-1',
          held_until: new Date('2026-12-01T06:00:00Z'),
        },
      ],
    ]);
    expect(await listHeldNotifications(db, { userId: USER, now: '2026-11-30T21:00:00Z' })).toEqual([
      {
        notification_id: 'n1',
        class: 'question',
        task_id: TASK,
        ticket_key: 'ACME-1',
        held_until: '2026-12-01T06:00:00.000Z',
      },
    ]);
  });
});
