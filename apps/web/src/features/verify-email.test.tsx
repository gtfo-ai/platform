/**
 * *Settings → Session → Verify your email* (S-31.2 acceptance 3), driven through `createApp` with a
 * fake server: what the page says for a verified and an unverified address, what one click sends,
 * and how a refusal reads (what, why, what next — the server's code through its sentence).
 */
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app/app.js';
import { VERIFY_EMAIL_WORDS as WORDS } from './verify-email.js';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const ADDRESS = 'operator@example.invalid';

interface World {
  verified: boolean | undefined;
  asks: number;
  answer: { readonly status: number; readonly body: unknown };
}

let world: World;

const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const path = new URL(String(input), 'http://localhost').pathname;
  if (path === '/api/auth/get-session') {
    return json({
      user: {
        id: '00000000-0000-4000-8000-000000000001',
        email: ADDRESS,
        name: 'Fake Operator',
        role: 'member',
        ...(world.verified === undefined ? {} : { emailVerified: world.verified }),
      },
      session: { id: '00000000-0000-4000-8000-000000000002' },
    });
  }
  if (path === '/api/me/email-verification' && init?.method === 'POST') {
    world.asks += 1;
    return json(world.answer.body, world.answer.status);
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
    verified: false,
    asks: 0,
    answer: { status: 200, body: { email: ADDRESS, expires_in_seconds: 3600 } },
  };
});

const openSessionPage = async () => {
  window.history.pushState({}, '', '/settings/session');
  render(createApp({ fetchImpl, realtime: false }).element);
  const region = await screen.findByRole('region', { name: WORDS.title });
  return { user: userEvent.setup(), region };
};

describe('Settings → Session → Verify your email', () => {
  it('says an unverified address gets no email, and one click sends the link', async () => {
    const { user, region } = await openSessionPage();
    expect(within(region).getByText(WORDS.unverified)).toBeTruthy();
    expect(within(region).getByText(WORDS.unverifiedBody)).toBeTruthy();
    // The address is the Session card's (above), not repeated here.
    expect(within(region).queryByText(ADDRESS)).toBeNull();
    expect(world.asks).toBe(0);
    await user.click(within(region).getByRole('button', { name: WORDS.send }));
    expect(await within(region).findByText(WORDS.sent(ADDRESS))).toBeTruthy();
    expect(world.asks).toBe(1);
    // The button now offers another link, rather than reading as if nothing happened.
    expect(within(region).getByRole('button', { name: WORDS.sendAgain })).toBeTruthy();
  });

  it('reads an address the session does not mark as verified as not verified', async () => {
    world.verified = undefined;
    const { region } = await openSessionPage();
    expect(within(region).getByText(WORDS.unverified)).toBeTruthy();
  });

  it('shows a verified address as verified, with nothing to send', async () => {
    world.verified = true;
    const { region } = await openSessionPage();
    expect(within(region).getByText(WORDS.verified)).toBeTruthy();
    expect(within(region).getByText(WORDS.verifiedBody)).toBeTruthy();
    expect(within(region).queryByRole('button')).toBeNull();
  });

  it('says what to do when no email channel is set up', async () => {
    world.answer = {
      status: 409,
      body: {
        error: {
          code: 'email_channel_not_configured',
          message: 'no email channel is set up yet',
        },
      },
    };
    const { user, region } = await openSessionPage();
    await user.click(within(region).getByRole('button', { name: WORDS.send }));
    const alert = await within(region).findByRole('alert');
    expect(alert.textContent).toContain(WORDS.failed);
    await waitFor(() => {
      expect(alert.textContent).toContain('Settings → Notification channels');
    });
    expect(within(region).queryByText(WORDS.sent(ADDRESS))).toBeNull();
  });

  it('says when to ask again after too many asks', async () => {
    world.answer = {
      status: 429,
      body: { error: { code: 'email_verification_rate_limited', message: 'too many' } },
    };
    const { user, region } = await openSessionPage();
    await user.click(within(region).getByRole('button', { name: WORDS.send }));
    const alert = await within(region).findByRole('alert');
    await waitFor(() => {
      expect(alert.textContent).toContain('ask again a little later');
    });
  });
});
