/**
 * *Settings → Your notifications* (S-31.5, acceptance 6), driven through `createApp` with a fake
 * server: the class × channel matrix with every cell on until turned off, each channel's state as
 * what, why and what next, a click that sends exactly the one cell it changed, and *Send test*'s
 * per-channel answer — a provider's failure line rendered as text.
 */
import type {
  NotificationPreferencesResponse,
  PersonalNotificationTestResponse,
} from '@platform/contracts';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app/app.js';
import { CHANNEL_STATE_WORDS, MY_NOTIFICATION_WORDS } from './my-notifications.js';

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
}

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
  world = { view: viewOf(), puts: [], tests: 0 };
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
