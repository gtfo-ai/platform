/**
 * *Connect Telegram* on *Settings → Your accounts* (S-31.3 acceptance items 3 and 5; TD-039
 * decision 4).
 *
 * Driven through `createApp` with a fake server: the card is absent without a Telegram channel;
 * *Connect Telegram* asks for the one-time link and shows it once as a link through `safeHref`; the
 * page then says it is waiting and re-reads until the bot saw the `/start`; an `unreachable`
 * address says what happened and how to connect again; a refusal is said in words.
 */
import type { MyNotificationAddress, UserRole } from '@platform/contracts';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app/app.js';
import type { SessionResponse } from '../auth/session.js';
import { TELEGRAM_CONNECT_WORDS as WORDS } from './telegram-connect.js';

const USER = '00000000-0000-4000-8000-000000000001';
const CHANNEL = '00000000-0000-4000-8000-0000000003d1';
const LATER = '2099-01-01T10:30:00.000Z';
const DEEP_LINK = 'https://t.me/acme_example_bot?start=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const session = (role: UserRole): SessionResponse => ({
  user: { id: USER, email: 'jan@example.invalid', name: 'Jan', role },
  session: { id: '00000000-0000-4000-8000-000000000002' },
});

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const problem = (status: number, code: string): Response =>
  json({ error: { code, message: `the fake server refused: ${code}` } }, status);

const address = (overrides: Partial<MyNotificationAddress> = {}): MyNotificationAddress => ({
  provider: 'telegram',
  channel_id: CHANNEL,
  bot_username: 'acme_example_bot',
  state: 'not_linked',
  updated_at: null,
  pending_until: null,
  ...overrides,
});

interface World {
  items: MyNotificationAddress[];
  connect: () => Response;
  posts: number;
  reads: number;
}

let world: World;

const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const path = new URL(url, 'http://localhost').pathname;
  const method = init?.method ?? 'GET';
  if (url.includes('/api/auth/get-session')) return json(session('member'));
  if (path === '/api/me/notification-addresses') {
    world.reads += 1;
    return json({ items: world.items });
  }
  if (path === '/api/me/notification-addresses/telegram' && method === 'POST') {
    world.posts += 1;
    return world.connect();
  }
  if (path === '/api/me/identity-links') return json({ code: null, matches: [] });
  if (path === '/api/me/identities') return json({ items: [] });
  if (path === '/api/projects') return json({ items: [] });
  if (path === '/api/version') return json({ version: '0.0.0-dev', commit: null, built_at: null });
  return problem(404, 'not_found');
}) as typeof fetch;

// The section is a lazy chunk: loaded once here, so the first test's `findBy` does not race its
// on-demand transform (BACKLOG 1651).
beforeAll(async () => {
  await import('./your-accounts.js');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  world = {
    items: [address()],
    connect: () => {
      // The server now holds a pending token for the caller.
      world.items = [address({ pending_until: LATER })];
      return json({ url: DEEP_LINK, expires_at: LATER }, 201);
    },
    posts: 0,
    reads: 0,
  };
});

const open = (): void => {
  window.history.pushState({}, '', '/settings/accounts');
  render(createApp({ fetchImpl, realtime: false }).element);
};

const card = async (): Promise<void> => {
  await screen.findByRole('heading', { name: 'Your accounts' });
  await screen.findByText(WORDS.why);
};

describe('Connect Telegram', () => {
  it('is absent when the organisation has no Telegram channel', async () => {
    world.items = [];
    open();
    await screen.findByRole('heading', { name: 'Your accounts' });
    await waitFor(() => {
      expect(world.reads).toBeGreaterThan(0);
    });
    expect(screen.queryByText(WORDS.why)).toBeNull();
    expect(screen.queryByRole('button', { name: WORDS.connect })).toBeNull();
  });

  it('shows the one-time link once, then waits for the /start and says when it is linked', async () => {
    const user = userEvent.setup();
    open();
    await card();
    expect(screen.getByText(WORDS.notLinked)).toBeTruthy();
    expect(document.body.textContent).toContain('@acme_example_bot');

    await user.click(screen.getByRole('button', { name: WORDS.connect }));
    const link = (await screen.findByRole('link', { name: WORDS.open })) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe(DEEP_LINK);
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(world.posts).toBe(1);
    await waitFor(() => {
      expect(document.body.textContent).toContain('Waiting for you to press Start in Telegram');
    });

    // The bot saw the `/start`: the next read says linked, and the link is gone.
    world.items = [address({ state: 'linked', updated_at: '2026-11-30T10:01:00.000Z' })];
    await waitFor(
      () => {
        expect(document.body.textContent).toContain('Connected since');
      },
      { timeout: 6_000 },
    );
    expect(screen.queryByRole('link', { name: WORDS.open })).toBeNull();
    expect(screen.getByRole('button', { name: WORDS.connectAgain })).toBeTruthy();
    // One 3 s re-read plus the render: longer than the project's default per-test bound.
  }, 20_000);

  it('says an unreachable chat is refused, why, and how to connect again', async () => {
    world.items = [address({ state: 'unreachable', updated_at: '2026-11-30T10:01:00.000Z' })];
    open();
    await card();
    expect(await screen.findByText(WORDS.unreachable)).toBeTruthy();
    expect(screen.getByRole('button', { name: WORDS.connectAgain })).toBeTruthy();
  });

  it('says a refusal in words', async () => {
    const user = userEvent.setup();
    world.connect = () => problem(409, 'notification_channel_misconfigured');
    open();
    await card();
    await user.click(screen.getByRole('button', { name: WORDS.connect }));
    expect(await screen.findByText(WORDS.refused)).toBeTruthy();
    expect(document.body.textContent).toContain('does not name its bot');
    expect(screen.queryByRole('link', { name: WORDS.open })).toBeNull();
  });
});
