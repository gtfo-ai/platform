/**
 * *Settings → Your notifications* (S-31.5, acceptance 6), driven through `createApp` with a fake
 * server: the class × channel matrix with every cell on until turned off, each channel's state as
 * what, why and what next, a click that sends exactly the one cell it changed, and *Send test*'s
 * per-channel answer — a provider's failure line rendered as text.
 */
import type {
  NotificationPreferencesResponse,
  NotificationQuietHoursResponse,
  PersonalNotificationTestResponse,
} from '@platform/contracts';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app/app.js';
import { setClock } from '../ui/time.js';
import {
  CHANNEL_STATE_WORDS,
  MY_NOTIFICATION_WORDS,
  QUIET_HOURS_WORDS,
} from './my-notifications.js';

const MEMBER = '00000000-0000-4000-8000-000000000001';
const EMAIL = '00000000-0000-4000-8000-0000000031c1';
const CHAT = '00000000-0000-4000-8000-0000000031c2';
const CLASSES = [
  'escalation',
  'question',
  'approval',
  'reminder',
  'qa_waiting',
  'ready_to_merge',
] as const;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface World {
  view: NotificationPreferencesResponse;
  puts: unknown[];
  tests: number;
  quiet: NotificationQuietHoursResponse;
  quietPuts: unknown[];
  refuseQuiet: boolean;
}

const NO_QUIET: NotificationQuietHoursResponse = {
  quiet_hours: null,
  organisation_time_zone: 'Europe/Prague',
  held: [],
};

let world: World;

const viewOf = (off: readonly string[] = []): NotificationPreferencesResponse => ({
  classes: [...CLASSES],
  channels: [
    {
      channel_id: EMAIL as never,
      provider: 'fake-notification',
      display_name: 'Email',
      state: 'unverified',
    },
    { channel_id: CHAT as never, provider: 'other-channel', display_name: 'Chat', state: 'ready' },
  ],
  preferences: CLASSES.flatMap((notificationClass) =>
    ['fake-notification', 'other-channel'].map((provider) => ({
      class: notificationClass,
      provider,
      enabled: !off.includes(`${notificationClass}:${provider}`),
    })),
  ),
});

const TEST_ANSWER: PersonalNotificationTestResponse = {
  results: [
    {
      channel_id: EMAIL as never,
      provider: 'fake-notification',
      outcome: 'skipped',
      reason: 'unverified',
      detail: null,
    },
    {
      channel_id: CHAT as never,
      provider: 'other-channel',
      outcome: 'failed',
      reason: null,
      detail: '<b>refused</b> by the provider',
    },
  ],
};

const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const path = new URL(String(input), 'http://localhost').pathname;
  if (path === '/api/auth/get-session') {
    return json({
      user: { id: MEMBER, email: 'member@example.invalid', name: 'Fake Member', role: 'member' },
      session: { id: '00000000-0000-4000-8000-000000000002' },
    });
  }
  if (path === '/api/me/notification-preferences' && init?.method === 'PUT') {
    const body = JSON.parse(String(init.body)) as {
      preferences: { class: string; provider: string; enabled: boolean }[];
    };
    world.puts.push(body);
    world.view = viewOf(
      body.preferences.filter((cell) => !cell.enabled).map((c) => `${c.class}:${c.provider}`),
    );
    return json(world.view);
  }
  if (path === '/api/me/notification-preferences') return json(world.view);
  if (path === '/api/me/notification-quiet-hours' && init?.method === 'PUT') {
    const body = JSON.parse(String(init.body)) as {
      quiet_hours: NotificationQuietHoursResponse['quiet_hours'];
    };
    world.quietPuts.push(body);
    if (world.refuseQuiet) {
      return json(
        {
          error: {
            code: 'invalid_time_zone',
            message: 'the time zone is not one this server knows',
          },
        },
        400,
      );
    }
    world.quiet = { ...world.quiet, quiet_hours: body.quiet_hours };
    return json(world.quiet);
  }
  if (path === '/api/me/notification-quiet-hours') return json(world.quiet);
  if (path === '/api/me/notifications/test' && init?.method === 'POST') {
    world.tests += 1;
    return json(TEST_ANSWER);
  }
  if (path === '/api/version') return json({ version: '0.0.0-dev', commit: null, built_at: null });
  if (path === '/api/projects') return json({ items: [] });
  return json({ error: { code: 'not_found', message: 'no such route' } }, 404);
}) as typeof fetch;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  world = {
    view: viewOf(),
    puts: [],
    tests: 0,
    quiet: NO_QUIET,
    quietPuts: [],
    refuseQuiet: false,
  };
  setClock('24h');
  window.history.pushState({}, '', '/settings/my-notifications');
});

const open = async () => {
  render(createApp({ fetchImpl, realtime: false }).element);
  const section = await screen.findByRole('region', { name: MY_NOTIFICATION_WORDS.title });
  return { user: userEvent.setup(), section };
};

describe('Settings → Your notifications (S-31.5)', () => {
  it('shows every class on every channel, on by default, and where you stand on each channel', async () => {
    const { section } = await open();
    const matrix = within(section).getByRole('table', { name: MY_NOTIFICATION_WORDS.matrixLabel });
    const boxes = within(matrix).getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes).toHaveLength(12);
    expect(boxes.every((box) => box.checked)).toBe(true);
    expect(within(matrix).getByLabelText('Needs you by Email')).toBeTruthy();
    expect(within(matrix).getByLabelText('Ready for you to merge by Chat')).toBeTruthy();
    // What, why and what next for the unverified address; a ready channel says so.
    const email = section.querySelector(
      '[data-personal-channel="fake-notification"]',
    ) as HTMLElement;
    expect(email.textContent).toContain(CHANNEL_STATE_WORDS.unverified.what);
    expect(email.textContent).toContain(CHANNEL_STATE_WORDS.unverified.why);
    expect(email.textContent).toContain(CHANNEL_STATE_WORDS.unverified.next);
    const chat = section.querySelector('[data-personal-channel="other-channel"]') as HTMLElement;
    expect(chat.querySelector('[data-channel-state]')?.getAttribute('data-channel-state')).toBe(
      'ready',
    );
  });

  it('turns one cell off, sending only that cell, and shows the answer', async () => {
    const { user, section } = await open();
    await user.click(within(section).getByLabelText('QA waiting by Chat'));
    await waitFor(() => {
      expect(world.puts).toEqual([
        { preferences: [{ class: 'qa_waiting', provider: 'other-channel', enabled: false }] },
      ]);
    });
    await waitFor(() => {
      expect(
        (within(section).getByLabelText('QA waiting by Chat') as HTMLInputElement).checked,
      ).toBe(false);
    });
    expect(
      (within(section).getByLabelText('QA waiting by Email') as HTMLInputElement).checked,
    ).toBe(true);
  });

  it('sends a test and says per channel what happened, the provider’s line as text', async () => {
    const { user, section } = await open();
    await user.click(within(section).getByRole('button', { name: MY_NOTIFICATION_WORDS.test }));
    const results = await within(section).findByRole('list', { name: 'Test results' });
    expect(world.tests).toBe(1);
    const skipped = results.querySelector('[data-test-outcome="skipped"]') as HTMLElement;
    expect(skipped.textContent).toContain(CHANNEL_STATE_WORDS.unverified.what);
    const failed = results.querySelector('[data-test-outcome="failed"]') as HTMLElement;
    expect(failed.textContent).toContain('<b>refused</b> by the provider');
    expect(failed.querySelector('b')).toBeNull();
  });

  it('says nobody set a channel up when there is none', async () => {
    world.view = { classes: [...CLASSES], channels: [], preferences: [] };
    render(createApp({ fetchImpl, realtime: false }).element);
    expect(await screen.findByText(MY_NOTIFICATION_WORDS.noChannels)).toBeTruthy();
  });
});

/**
 * *Quiet hours* on the same screen (S-31.6 acceptance (5)): the window and its zone, each held
 * message as *held until HH:MM* written in the window's zone, and a save that sends the window.
 */
describe('Settings → Your notifications → Quiet hours (S-31.6)', () => {
  const openQuiet = async () => {
    render(createApp({ fetchImpl, realtime: false }).element);
    const section = await screen.findByRole('region', { name: QUIET_HOURS_WORDS.title });
    return { user: userEvent.setup(), section };
  };

  it('says there is no window, and that nothing is held', async () => {
    const { section } = await openQuiet();
    expect(section.textContent).toContain(QUIET_HOURS_WORDS.none);
    expect(section.textContent).toContain(QUIET_HOURS_WORDS.nothingHeld);
  });

  it('shows the window in the organisation’s zone, and a held message’s end in it', async () => {
    world.quiet = {
      quiet_hours: { starts_at: '22:00', ends_at: '07:00', time_zone: null },
      organisation_time_zone: 'Europe/Prague',
      held: [
        {
          notification_id: '00000000-0000-4000-8000-0000000031f1' as never,
          class: 'escalation',
          task_id: '00000000-0000-4000-8000-0000000031b1' as never,
          ticket_key: '<b>ACME-1</b>',
          // 07:00 in Prague (CET): 06:00Z.
          held_until: '2026-12-01T06:00:00.000Z' as never,
        },
      ],
    };
    const { section } = await openQuiet();
    const window = section.querySelector('[data-quiet-window]') as HTMLElement;
    expect(window.getAttribute('data-quiet-window')).toBe('set');
    expect(window.textContent).toBe('22:00–07:00, the organisation’s zone (Europe/Prague)');
    const held = within(section).getByRole('list', { name: QUIET_HOURS_WORDS.heldLabel });
    const item = held.querySelector('[data-held-class="escalation"]') as HTMLElement;
    expect(item.textContent).toContain('Needs you');
    expect(item.textContent).toContain('held until 07:00');
    // The ticket key is text, never markup.
    expect(item.textContent).toContain('<b>ACME-1</b>');
    expect(item.querySelector('b')).toBeNull();
  });

  it('writes a held message’s end in the person’s own zone when the window names one', async () => {
    world.quiet = {
      quiet_hours: { starts_at: '22:00', ends_at: '07:00', time_zone: 'America/New_York' },
      organisation_time_zone: 'Europe/Prague',
      held: [
        {
          notification_id: '00000000-0000-4000-8000-0000000031f1' as never,
          class: 'question',
          task_id: '00000000-0000-4000-8000-0000000031b1' as never,
          ticket_key: 'ACME-2',
          // 07:00 in New York (EST): 12:00Z.
          held_until: '2026-12-01T12:00:00.000Z' as never,
        },
      ],
    };
    const { section } = await openQuiet();
    expect(section.querySelector('[data-quiet-window]')?.textContent).toBe(
      '22:00–07:00, America/New_York',
    );
    expect(section.querySelector('[data-held-class="question"]')?.textContent).toContain(
      'held until 07:00',
    );
  });

  it('saves the window it was given, and removes it', async () => {
    const { user, section } = await openQuiet();
    // A time input is set as a browser sets it: one change to the whole value.
    fireEvent.change(within(section).getByLabelText(QUIET_HOURS_WORDS.from), {
      target: { value: '23:00' },
    });
    await user.type(within(section).getByLabelText(QUIET_HOURS_WORDS.zone), 'Europe/Prague');
    await user.click(within(section).getByRole('button', { name: QUIET_HOURS_WORDS.save }));
    await waitFor(() => {
      expect(world.quietPuts).toEqual([
        { quiet_hours: { starts_at: '23:00', ends_at: '07:00', time_zone: 'Europe/Prague' } },
      ]);
    });
    // The saved window re-renders the section, so it is found again.
    await waitFor(() => {
      const saved = screen.getByRole('region', { name: QUIET_HOURS_WORDS.title });
      expect(saved.querySelector('[data-quiet-window]')?.textContent).toBe(
        '23:00–07:00, Europe/Prague',
      );
    });
    const remove = await screen.findByRole('button', { name: QUIET_HOURS_WORDS.remove });
    await user.click(remove);
    await waitFor(() => {
      expect(world.quietPuts).toHaveLength(2);
    });
    expect(world.quietPuts[1]).toEqual({ quiet_hours: null });
  });
  it('sends an empty zone as null — the organisation’s', async () => {
    const { user, section } = await openQuiet();
    await user.click(within(section).getByRole('button', { name: QUIET_HOURS_WORDS.save }));
    await waitFor(() => {
      expect(world.quietPuts).toEqual([
        { quiet_hours: { starts_at: '22:00', ends_at: '07:00', time_zone: null } },
      ]);
    });
  });

  it('says why a save was refused, and keeps what was typed', async () => {
    world.refuseQuiet = true;
    const { user, section } = await openQuiet();
    await user.type(within(section).getByLabelText(QUIET_HOURS_WORDS.zone), 'Mars/Olympus');
    await user.click(within(section).getByRole('button', { name: QUIET_HOURS_WORDS.save }));
    expect(await within(section).findByText(QUIET_HOURS_WORDS.saveFailed)).toBeTruthy();
    // The code's sentence arrives with its lazy table.
    await waitFor(() => {
      expect(section.textContent).toContain('That time zone is not one the server knows');
    });
    expect((within(section).getByLabelText(QUIET_HOURS_WORDS.zone) as HTMLInputElement).value).toBe(
      'Mars/Olympus',
    );
    expect(section.querySelector('[data-quiet-window]')?.getAttribute('data-quiet-window')).toBe(
      'none',
    );
  });
});
