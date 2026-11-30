/**
 * *Settings → Notification channels* (S-31.1, acceptance 6), driven through `createApp` with a fake
 * server: one card per shipped provider with *set* and when, a password field that is never
 * pre-filled and is cleared after the answer (success **and** refusal), a saved channel's empty
 * credential field sent as *keep* (omitted), the optional *Reply-To address* with its hint (set,
 * and cleared as `remove`), and the setup guide one click away, rendered as text.
 */
import type {
  NotificationChannel,
  NotificationChannelProvider,
  SetupGuideResponse,
} from '@platform/contracts';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app/app.js';
import { CONFIG_FIELD_WORDS, NOTIFICATION_CHANNEL_WORDS } from './notification-channels.js';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const CHANNEL = '00000000-0000-4000-8000-0000000000d1';
/** Obviously fake (BD-002), shaped past any provider's token pattern (standing rule 93). */
const PASTED = 'FAKE-pasted-credential-0000000000';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const channel = (overrides: Partial<NotificationChannel> = {}): NotificationChannel => ({
  id: CHANNEL as NotificationChannel['id'],
  provider: 'fake-notification',
  config: { host: 'mail.example.test' },
  secrets: {
    password: { set: true, updated_at: '2026-11-30T09:00:00.000Z' as never },
  },
  health: { status: 'unknown', checked_at: null, detail: null },
  created_at: '2026-11-30T09:00:00.000Z' as never,
  updated_at: '2026-11-30T09:00:00.000Z' as never,
  retired_at: null,
  ...overrides,
});

const provider = (saved: NotificationChannel | null): NotificationChannelProvider => ({
  id: 'fake-notification',
  display_name: 'Fake notification channel',
  secret_fields: ['password'],
  config_fields: [
    { name: 'host', required: true, account_only: false, kind: 'string', choices: [] },
    { name: 'reply_to', required: false, account_only: false, kind: 'string', choices: [] },
  ],
  channel: saved,
});

/** Markup in the guide: rendered as text, never as an element (BD-022). */
const GUIDE: SetupGuideResponse = {
  provider: 'fake-notification',
  title: 'Fake notification channel',
  markdown: '# Fake notification channel\n\nAllow the host first. <img src=x onerror=alert(1)>\n',
  webhook_url: null,
};

interface World {
  saved: NotificationChannel | null;
  creates: unknown[];
  patches: unknown[];
  refuseNext: boolean;
  guideReads: number;
}

let world: World;

const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const path = new URL(String(input), 'http://localhost').pathname;
  if (path === '/api/auth/get-session') {
    return json({
      user: { id: ADMIN, email: 'operator@example.invalid', name: 'Fake Operator', role: 'admin' },
      session: { id: '00000000-0000-4000-8000-000000000002' },
    });
  }
  if (path === '/api/org/notification-channels' && init?.method === 'POST') {
    world.creates.push(JSON.parse(String(init.body)));
    if (world.refuseNext) {
      world.refuseNext = false;
      return json(
        {
          error: {
            code: 'integration_host_not_permitted',
            message: 'host mail.example.test is not declared',
          },
        },
        403,
      );
    }
    world.saved = channel();
    return json({ channel: world.saved, performed: true }, 201);
  }
  if (path === `/api/org/notification-channels/${CHANNEL}` && init?.method === 'PATCH') {
    world.patches.push(JSON.parse(String(init.body)));
    world.saved = channel({ updated_at: '2026-11-30T10:00:00.000Z' as never });
    return json({ channel: world.saved, performed: true });
  }
  if (path === '/api/org/notification-channels') {
    return json({ items: [provider(world.saved)] });
  }
  if (path === '/api/org/notification-channels/setup-guides/fake-notification') {
    world.guideReads += 1;
    return json(GUIDE);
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
  world = { saved: null, creates: [], patches: [], refuseNext: false, guideReads: 0 };
  window.history.pushState({}, '', '/settings/notification-channels');
});

const open = async () => {
  render(createApp({ fetchImpl, realtime: false }).element);
  const card = await waitFor(() => {
    const found = document.querySelector<HTMLElement>(
      '[data-notification-provider="fake-notification"]',
    );
    expect(found).not.toBeNull();
    return found as HTMLElement;
  });
  return { user: userEvent.setup(), card };
};

const passwordOf = (card: HTMLElement): HTMLInputElement =>
  within(card).getByLabelText('password') as HTMLInputElement;

describe('Settings → Notification channels', () => {
  it('shows one card per shipped provider, with a password field that is never pre-filled', async () => {
    world.saved = channel();
    const { card } = await open();
    expect(document.querySelectorAll('[data-notification-provider]')).toHaveLength(1);
    const password = passwordOf(card);
    expect(password.type).toBe('password');
    expect(password.getAttribute('autocomplete')).toBe('new-password');
    expect(password.value).toBe('');
    // *Set* and when — the only thing the screen ever knows about the credential.
    expect(card.querySelector('[data-credential-state="password"]')?.textContent).toBe(
      NOTIFICATION_CHANNEL_WORDS.credentialSet('2026-11-30T09:00:00.000Z'),
    );
    expect(within(card).getByText(NOTIFICATION_CHANNEL_WORDS.setUp)).toBeTruthy();
  });

  it('sends the pasted credential once and clears the field after the answer', async () => {
    const { user, card } = await open();
    expect(card.querySelector('[data-credential-state="password"]')?.textContent).toBe(
      NOTIFICATION_CHANNEL_WORDS.credentialNotSet,
    );
    await user.type(within(card).getByLabelText('host'), 'mail.example.test');
    await user.type(passwordOf(card), PASTED);
    await user.click(within(card).getByRole('button', { name: NOTIFICATION_CHANNEL_WORDS.save }));
    await screen.findByText(NOTIFICATION_CHANNEL_WORDS.saved);
    expect(world.creates).toEqual([
      {
        provider: 'fake-notification',
        config: { host: 'mail.example.test' },
        secrets: { password: PASTED },
      },
    ]);
    expect(passwordOf(card).value).toBe('');
    expect(document.body.textContent).not.toContain(PASTED);
  });

  it('clears the field after a refusal too, so a pasted value is never kept for a retry', async () => {
    world.refuseNext = true;
    const { user, card } = await open();
    await user.type(within(card).getByLabelText('host'), 'mail.example.test');
    await user.type(passwordOf(card), PASTED);
    await user.click(within(card).getByRole('button', { name: NOTIFICATION_CHANNEL_WORDS.save }));
    await screen.findByText(NOTIFICATION_CHANNEL_WORDS.saveFailed);
    expect(world.creates).toHaveLength(1);
    expect(passwordOf(card).value).toBe('');
  });

  it('keeps a saved credential when its field is left empty: the change omits it', async () => {
    world.saved = channel();
    const { user, card } = await open();
    const host = within(card).getByLabelText('host') as HTMLInputElement;
    expect(host.value).toBe('mail.example.test');
    await user.clear(host);
    await user.type(host, 'smtp.example.test');
    await user.click(within(card).getByRole('button', { name: NOTIFICATION_CHANNEL_WORDS.save }));
    await screen.findByText(NOTIFICATION_CHANNEL_WORDS.saved);
    expect(world.patches).toEqual([{ config: { host: 'smtp.example.test' } }]);
  });

  it('offers an optional Reply-To address with its hint, and sends it when it is filled in', async () => {
    const { user, card } = await open();
    const replyTo = within(card).getByLabelText(
      CONFIG_FIELD_WORDS.reply_to?.label ?? '',
    ) as HTMLInputElement;
    expect(replyTo.required).toBe(false);
    expect(replyTo.value).toBe('');
    const hintId = replyTo.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(hintId)?.textContent).toBe(CONFIG_FIELD_WORDS.reply_to?.hint);
    // A field with no words of its own is still labelled by its name.
    expect(within(card).getByLabelText('host')).toBeTruthy();
    await user.type(within(card).getByLabelText('host'), 'mail.example.test');
    await user.type(replyTo, 'support@example.test');
    await user.type(passwordOf(card), PASTED);
    await user.click(within(card).getByRole('button', { name: NOTIFICATION_CHANNEL_WORDS.save }));
    await screen.findByText(NOTIFICATION_CHANNEL_WORDS.saved);
    expect(world.creates).toEqual([
      {
        provider: 'fake-notification',
        config: { host: 'mail.example.test', reply_to: 'support@example.test' },
        secrets: { password: PASTED },
      },
    ]);
  });

  it('removes a saved Reply-To address when its field is cleared', async () => {
    world.saved = channel({
      config: { host: 'mail.example.test', reply_to: 'support@example.test' },
    });
    const { user, card } = await open();
    const replyTo = within(card).getByLabelText(
      CONFIG_FIELD_WORDS.reply_to?.label ?? '',
    ) as HTMLInputElement;
    expect(replyTo.value).toBe('support@example.test');
    await user.clear(replyTo);
    await user.click(within(card).getByRole('button', { name: NOTIFICATION_CHANNEL_WORDS.save }));
    await screen.findByText(NOTIFICATION_CHANNEL_WORDS.saved);
    expect(world.patches).toEqual([
      { config: { host: 'mail.example.test' }, remove: ['reply_to'] },
    ]);
  });

  it('opens the setup guide in one click and renders its markup as text', async () => {
    const { user, card } = await open();
    expect(world.guideReads).toBe(0);
    await user.click(within(card).getByRole('button', { name: NOTIFICATION_CHANNEL_WORDS.guide }));
    const guide = await waitFor(() => {
      const found = card.querySelector<HTMLElement>('[data-setup-guide="fake-notification"]');
      expect(found?.textContent).toContain('Allow the host first.');
      return found as HTMLElement;
    });
    expect(world.guideReads).toBe(1);
    expect(guide.querySelector('img')).toBeNull();
    expect(guide.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});
