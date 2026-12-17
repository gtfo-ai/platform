/**
 * A tab whose session ended reaches the sign-in page and stops asking for a stream.
 *
 * Driven through `createApp` with a fake server and a stream factory that refuses every stream the
 * way a `401` does: `error`, never `open`. The router, the route guard, the query client and the
 * realtime client are the real ones, so this is the wiring `client.test.ts` cannot see — the
 * cache cleared and the guard run again.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app/app.js';
import { SIGN_IN_HEADLINE } from '../features/sign-in.js';
import type { EventStream } from './client.js';

const SESSION = {
  user: {
    id: '00000000-0000-4000-8000-000000000001',
    email: 'operator@example.invalid',
    name: 'Fake Operator',
    role: 'admin',
  },
  session: { id: '00000000-0000-4000-8000-000000000002' },
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let signedIn: boolean;
let sessionReads: number;
let streams: string[];

const fetchImpl = (async (input: RequestInfo | URL): Promise<Response> => {
  if (String(input).includes('/api/auth/get-session')) {
    sessionReads += 1;
    return json(signedIn ? SESSION : null);
  }
  return json({ error: { code: 'not_found', message: 'no such route' } }, 404);
}) as typeof fetch;

/** Every stream is refused: `error` in a macrotask, as a browser reports a non-200 answer. */
const refusedStream = (url: string): EventStream => {
  streams.push(url);
  const listeners: ((event: MessageEvent<string>) => void)[] = [];
  globalThis.setTimeout(() => {
    for (const listener of listeners) listener(new MessageEvent<string>('error', { data: '' }));
  }, 0);
  return {
    addEventListener: (type, listener) => {
      if (type === 'error') listeners.push(listener);
    },
    close: () => {},
  };
};

beforeEach(() => {
  signedIn = true;
  sessionReads = 0;
  streams = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.history.pushState({}, '', '/audit');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('a session that ended under an open tab', () => {
  it('lands on sign-in with the page it was on, after one refused stream', async () => {
    const app = createApp({ fetchImpl, openStream: refusedStream });
    render(app.element);
    await waitFor(() => {
      expect(sessionReads).toBe(1);
    });
    app.queryClient.setQueryData(['read-by-the-account-that-was-signed-in'], 'theirs');
    // The session ends on the server; the tab still holds the cached one.
    signedIn = false;

    await screen.findByRole('heading', { level: 1, name: SIGN_IN_HEADLINE });
    expect(new URLSearchParams(window.location.search).get('redirect')).toContain('/audit');

    // The one refused stream; leaving the shell for sign-in asked for no second one.
    expect(streams).toHaveLength(1);
    // Whoever signs in next may be a different account, so nothing the last one read is kept.
    expect(
      app.queryClient.getQueryData(['read-by-the-account-that-was-signed-in']),
    ).toBeUndefined();
  });
});
