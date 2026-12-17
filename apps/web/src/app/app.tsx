/**
 * The composition root of the SPA.
 *
 * `createApp` takes every collaborator — a `fetch`, an `EventSource` factory, a clock — so the
 * whole application can be mounted in a test process against a fake server, and `mountApp` is the
 * two lines the browser runs. `apps/server`'s `runtime.ts` is the same shape on the other side.
 */

import { CSPProvider } from '@base-ui/react/csp-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import type { ReactElement } from 'react';
import * as z from 'zod';
import { createEndpoints } from '../api/endpoints.js';
import { type ApiClientOptions, ApiError, createApiClient } from '../api/http.js';
import { createAuthApi } from '../auth/session.js';
import type { EventStreamFactory } from '../realtime/client.js';
import { RealtimeProvider } from '../realtime/provider.js';
import { createAppRouter, type RouterContext } from '../routes/tree.js';
import { createTranscriptStore } from '../transcript/store.js';
import { ErrorBoundary } from '../ui/error-boundary.js';
import { BUNDLE_COMMIT } from './build-commit.js';
import { createPlatformVersionWatch, serverCommitReader } from './platform-version.js';
import { type Services, ServicesProvider } from './services.js';

/** `POST /events/subscriptions` answers with the connection id and its topic list. */
const subscriptionAck = z.looseObject({});

export interface CreateAppOptions extends Omit<ApiClientOptions, 'isPlatformUpdated'> {
  /**
   * The commit this bundle was built from (WP-154 (d)) — `BUNDLE_COMMIT`, compiled in by
   * `vite.config.ts`, unless a test names one.
   */
  readonly bundleCommit?: string;
  readonly openStream?: EventStreamFactory;
  readonly now?: () => number;
  readonly queryClient?: QueryClient;
  /** Off in unit tests that render one screen; on everywhere else. */
  readonly realtime?: boolean;
  /**
   * Called with anything the application-level error boundary catches.
   *
   * There is no telemetry sink in the browser yet, so leaving this unset is not "swallowed": React
   * 19 still reports a caught error to the console itself (`onCaughtError`). The option exists so
   * a test can assert the boundary was reached, and so a reporter can be wired here rather than
   * inside a component.
   */
  readonly onError?: (error: unknown) => void;
}

export interface App {
  readonly element: ReactElement;
  readonly queryClient: QueryClient;
  readonly services: Services;
}

export const createApp = (options: CreateAppOptions = {}): App => {
  // WP-154 (d): the client asks the watch before it calls an answer a schema error, and the watch
  // reads `/api/version` through that same client — so the watch is declared first and given its
  // reader once the client exists.
  let readServerCommit: () => Promise<string | null> = async () => null;
  const platform = createPlatformVersionWatch({
    bundleCommit: options.bundleCommit ?? BUNDLE_COMMIT,
    readServerCommit: () => readServerCommit(),
  });
  const client = createApiClient({ ...options, isPlatformUpdated: () => platform.check() });
  readServerCommit = serverCommitReader(client);
  const endpoints = createEndpoints(client);
  const auth = createAuthApi(client);
  const transcripts = createTranscriptStore();
  const services: Services = {
    endpoints,
    auth,
    transcripts,
    now: options.now ?? (() => Date.now()),
    platform,
  };
  // Every SSE reconnect re-reads the server's build: a restart is when an upgrade first shows.
  const onReconnected = (): void => {
    void platform.check();
  };

  const queryClient =
    options.queryClient ??
    new QueryClient({
      defaultOptions: {
        queries: {
          // The stream is the invalidation signal; see `app/queries.ts`.
          refetchOnWindowFocus: false,
          retry: 1,
        },
      },
    });

  const context: RouterContext = { queryClient, services };
  const router = createAppRouter(context);

  const updateSubscriptions = async (body: {
    readonly connection_id: string;
    readonly add?: readonly string[];
    readonly remove?: readonly string[];
  }): Promise<void> => {
    await client.command('/events/subscriptions', { schema: subscriptionAck, body });
  };

  // Better Auth answers `null` for no session; a `401` says the same. Anything else is unknown.
  const hasSession = (): Promise<boolean> =>
    auth.getSession().then(
      (session) => session !== null,
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 401) {
          return false;
        }
        throw error;
      },
    );
  // The whole cache, as the shell's sign-out clears it: the next person to sign in here may be a
  // different account. It holds the session the route guard reads, so the guard then redirects.
  const onSignedOut = (): void => {
    queryClient.clear();
    void router.invalidate();
  };

  // Outside every provider on purpose: this is the backstop for a throw the router cannot see —
  // in a provider, in a provider's effect, or in the router's own render. The route-level
  // boundary is `defaultErrorComponent` in `routes/tree.tsx`; see `ui/error-boundary.tsx` for
  // what each one catches and for the measurement that says an app without them goes blank.
  const element = (
    <ErrorBoundary
      area="application"
      {...(options.onError === undefined ? {} : { onError: options.onError })}
    >
      <QueryClientProvider client={queryClient}>
        {/* The production policy has no nonce and no `'unsafe-inline'` (`apps/server/src/web/
            csp.ts`), so no Base UI component may inject a `<style>` element: the few that would
            (a scroll area, an aligned select) draw their styles from the stylesheet instead. */}
        <CSPProvider disableStyleElements>
          <ServicesProvider services={services}>
            <RealtimeProvider
              transcripts={transcripts}
              enabled={options.realtime !== false}
              {...(options.openStream === undefined ? {} : { openStream: options.openStream })}
              updateSubscriptions={updateSubscriptions}
              onReconnected={onReconnected}
              hasSession={hasSession}
              onSignedOut={onSignedOut}
            >
              <RouterProvider router={router} />
            </RealtimeProvider>
          </ServicesProvider>
        </CSPProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );

  return { element, queryClient, services };
};
