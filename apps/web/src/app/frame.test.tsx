/**
 * The frame of every signed-in screen (S-23.4; TD-033 § 1, research/19 § 5.1) — the top bar, the
 * organisation's navigation, the project's layout route and the `/projects` list — driven through
 * `createApp` with a fake server, so the real router, query client, strict endpoint parsers and
 * realtime provider are in the path.
 *
 * Each claim the frame makes is asserted from data the fake server controls, never from a constant
 * the component also reads: the running count is the agents read's length, the inbox count is
 * questions plus approvals, the switcher lists exactly the projects read, *Start a ticket* exists
 * only when the tasks read says `can_start_task`, and the connection's live region keeps the exact
 * word the realtime spec asserts.
 */
import type { ProjectSummary, RunRecord, TaskListItem, UserRole } from '@platform/contracts';
import { QueryClient } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionResponse } from '../auth/session.js';
import { createApp } from './app.js';
import { NAV } from './shell.js';

const SESSION: SessionResponse = {
  user: {
    id: '00000000-0000-4000-8000-000000000001',
    email: 'operator@example.invalid',
    name: 'Fake Operator',
    role: 'member',
  },
  session: { id: '00000000-0000-4000-8000-000000000002' },
};

const project = (n: number, over: Partial<ProjectSummary> = {}): ProjectSummary => ({
  id: `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`,
  key: `p${n}`,
  name: `Project ${n}`,
  repo_url: `https://git.example.invalid/acme/p${n}.git`,
  default_branch: 'main',
  agentic_dir: '.agentic',
  knowledge_dir: 'knowledge',
  autonomy_level: 'supervised',
  readiness_level: 2,
  status: 'active',
  created_at: '2026-06-01T09:00:00.000Z',
  updated_at: '2026-06-01T09:00:00.000Z',
  open_tasks: 0,
  spent_usd_30d: 0,
  ...over,
});

const run = (n: number): RunRecord => ({
  id: `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`,
  task_id: '00000000-0000-4000-8000-0000000003a1',
  project_id: project(1).id,
  stage: 'implementation',
  role: 'developer',
  mode: 'normal',
  attempt: 1,
  session_id: null,
  model: 'claude-test',
  effort: 'high',
  provider_mode: 'api',
  prompt_version: 'test@1',
  status: 'running',
  terminal_reason: null,
  started_at: '2026-10-06T10:00:00.000Z',
  ended_at: null,
  last_output_at: null,
  num_turns: 3,
  usage: {
    input_tokens: 1,
    output_tokens: 1,
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: 0,
    cache_read_tokens: 0,
  },
  model_usage: [],
  cost: null,
  wall_ms: 0,
  redaction_count: 0,
  settings_hash: null,
  start_failure: null,
  saved_work: null,
  stop_reason: null,
  latest_progress: null,
});

const question = (n: number) => ({
  id: `00000000-0000-4000-8000-0000000004${String(n).padStart(2, '0')}`,
  task_id: '00000000-0000-4000-8000-0000000003a1',
  stage: 'refinement',
  run_id: null,
  text: 'Which currency?',
  options: null,
  blocking: true,
  status: 'open',
  asked_at: '2026-10-06T10:00:00.000Z',
  deadline_at: null,
  reminders_sent: 0,
  answer: null,
  answered_by_user_id: null,
  answered_via: null,
  answered_at: null,
});

const approval = (n: number) => ({
  id: `00000000-0000-4000-8000-0000000005${String(n).padStart(2, '0')}`,
  task_id: '00000000-0000-4000-8000-0000000003a1',
  kind: 'plan',
  status: 'pending',
  requested_at: '2026-10-06T10:00:00.000Z',
  deadline_at: null,
  decided_by_user_id: null,
  decided_at: null,
  reason: null,
});

interface World {
  readonly projects: readonly ProjectSummary[];
  readonly running?: number;
  readonly questions?: number;
  readonly approvals?: number;
  readonly canStart?: boolean;
  /** The signed-in role; `member` unless a case needs another. */
  readonly role?: UserRole;
  /** The board's first page of tasks; empty unless a case needs some (S-25.7's Trial tab). */
  readonly tasks?: readonly TaskListItem[];
  /** How many trials (shadow batches) the project has; the read answers 404 when undefined. */
  readonly trials?: number;
  /**
   * S-32.2: the unhandled feedback the reader maintains; the read answers 404 when undefined, as an
   * older server does, and then adds nothing to the badge.
   */
  readonly feedback?: number;
}

/** A board row (S-25.7): a live task unless `mode` or the ticket's provider says otherwise. */
const task = (overrides: Partial<TaskListItem>): TaskListItem =>
  ({
    id: '00000000-0000-4000-8000-0000000000b1',
    project_id: '00000000-0000-4000-8000-000000000101',
    ticket: { provider: 'jira', key: 'ACME-21', url: 'https://tickets.example.invalid/ACME-21' },
    ticket_title: 'A ticket',
    template: 'feature',
    mode: 'normal',
    state: 'active',
    current_stage: 'implementation',
    size: null,
    branch: null,
    mr_ref: null,
    workpad_ref: null,
    iteration_counters: {},
    risk_classes: [],
    coverage: null,
    dependencies: null,
    required_reviewers: null,
    review_threads: null,
    conflict: null,
    cost_actual_usd: 0,
    unmeasured_runs: 0,
    budget_cap_usd: 50,
    paused_reason: null,
    paused_budget_scope: null,
    paused_budget_figures: null,
    cost_estimated_usd: 0,
    estimate_usd: null,
    estimate_basis: null,
    estimate_samples: null,
    estimate_accuracy: null,
    requested_by_user_id: null,
    requested_by_identity: null,
    created_at: '2026-06-01T09:00:00.000Z',
    updated_at: '2026-06-01T09:00:00.000Z',
    completed_at: null,
    ticket_claim: null,
    qa_stage: false,
    tracker_assignee: null,
    owner: null,
    owner_source: null,
    unlinked_assignee: null,
    owner_writes_back: false,
    waiting: null,
    // The card's glance (S-23.9a).
    stages: [],
    open_questions: 0,
    pending_approvals: 0,
    loop_limits: null,
    gate_wait: null,
    latest_return: null,
    stop: null,
    escalation_reason: null,
    ...overrides,
  }) as TaskListItem;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** How many times the trials were read: only once a live task makes them the question. */
let trialReads = 0;

const fetchFor = (world: World) =>
  (async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    const path = new URL(url, 'http://app.example.invalid').pathname;
    if (path === '/api/auth/get-session') {
      return json({ ...SESSION, user: { ...SESSION.user, role: world.role ?? 'member' } });
    }
    if (path === '/api/setup-state') return json({ first_sign_in: false });
    if (path === '/events/subscriptions') return json({});
    // S-23.23: the server's own answer — `project.create` is an administrator's.
    if (path === '/api/projects') {
      return json({ items: world.projects, can_create: (world.role ?? 'member') === 'admin' });
    }
    if (path === '/api/org/agents') {
      return json({
        items: Array.from({ length: world.running ?? 0 }, (_, index) => {
          const item = run(index + 1);
          return {
            run: item,
            project_id: item.project_id,
            task_id: item.task_id,
            role: item.role,
            last_output_at: null,
            // S-23.15: required on the wire; not claimed yet and no entry, which the frame ignores.
            seat: null,
            waiting: null,
            activity: null,
          };
        }),
      });
    }
    if (path === '/api/org/inbox') {
      return json({
        questions: Array.from({ length: world.questions ?? 0 }, (_, index) => question(index + 1)),
        approvals: Array.from({ length: world.approvals ?? 0 }, (_, index) => approval(index + 1)),
        ci_held: [],
        escalated: [],
      });
    }
    if (path === '/api/org/feedback' && world.feedback !== undefined) {
      return json({
        items: [],
        next_cursor: null,
        unhandled_total: world.feedback,
        covers_projects: true,
      });
    }
    if (/^\/api\/projects\/[^/]+\/shadow-batches$/.test(path) && world.trials !== undefined) {
      trialReads += 1;
      return json({
        items: Array.from({ length: world.trials }, (_, index) => ({
          id: `00000000-0000-4000-8000-0000000005${String(index).padStart(2, '0')}`,
          project_id: '00000000-0000-4000-8000-000000000101',
          created_at: '2026-06-01T09:00:00.000Z',
          completed_at: null,
          budget_usd: null,
          spent_usd: 0,
          tickets: 1,
          refused: 0,
        })),
        can_start: true,
        blocked_reason: null,
      });
    }
    if (/^\/api\/projects\/[^/]+\/tasks$/.test(path)) {
      return json({
        items: world.tasks ?? [],
        next_cursor: null,
        can_start_task: world.canStart === true,
        can_cancel_task: true,
        can_return_to_stage: true,
        can_pause_task: true,
        can_resume_task: true,
      });
    }
    return json(
      { error: { code: 'not_found', message: 'the fake server has no such route' } },
      404,
    );
  }) as typeof fetch;

const start = (world: World, path: string) => {
  window.history.pushState({}, '', path);
  return render(
    createApp({
      queryClient: new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      }),
      fetchImpl: fetchFor(world),
      realtime: false,
    }).element,
  );
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  trialReads = 0;
});

/** The top bar, once the authenticated route has rendered it. */
const banner = (): Promise<HTMLElement> => screen.findByRole('banner');

describe('the top bar', () => {
  it('counts the runs in flight from the agents read and links them to Agents', async () => {
    start({ projects: [project(1)], running: 3 }, '/');
    const link = await within(await banner()).findByRole('link', { name: '3 running' });
    expect(link.getAttribute('href')).toBe('/agents');
    // Something runs, so the dot is the animated beacon (reduced motion is the stylesheet's).
    expect(link.querySelector('[data-status="running"]')?.className).toContain('status-running');
  });

  it('says 0 running without the pulse, and no number at all before the read answers', async () => {
    start({ projects: [project(1)], running: 0 }, '/');
    const link = await within(await banner()).findByRole('link', { name: '0 running' });
    expect(link.querySelector('.status-running')).toBeNull();
    cleanup();
    // A read that fails is a number the frame does not know: no "0 running" is invented.
    window.history.pushState({}, '', '/');
    render(
      createApp({
        fetchImpl: (async (input: RequestInfo | URL) =>
          String(input).includes('/api/auth/get-session')
            ? json(SESSION)
            : json({ error: { code: 'not_found', message: 'no' } }, 404)) as typeof fetch,
        realtime: false,
      }).element,
    );
    expect(await within(await banner()).findByRole('link', { name: 'Agents' })).toBeTruthy();
    expect(within(await banner()).queryByText(/running/)).toBeNull();
  });

  it('counts open questions plus pending approvals on the inbox button', async () => {
    start({ projects: [project(1)], questions: 2, approvals: 3 }, '/');
    const inbox = await within(await banner()).findByRole('link', {
      name: 'Open the inbox, 5 waiting for you',
    });
    expect(inbox.getAttribute('href')).toBe('/inbox');
    expect(inbox.querySelector('[data-counter]')?.textContent).toBe('5');
    cleanup();
    start({ projects: [project(1)] }, '/');
    const empty = await within(await banner()).findByRole('link', {
      name: 'Open the inbox, nothing waiting for you',
    });
    expect(empty.querySelector('[data-counter]')).toBeNull();
  });

  it('adds the unhandled feedback the reader maintains to the inbox button (S-32.2)', async () => {
    start({ projects: [project(1)], questions: 2, approvals: 3, feedback: 4 }, '/');
    const inbox = await within(await banner()).findByRole('link', {
      name: 'Open the inbox, 9 waiting for you',
    });
    expect(inbox.querySelector('[data-counter]')?.textContent).toBe('9');
    cleanup();
    // Feedback alone is something waiting: the badge is not empty.
    start({ projects: [project(1)], feedback: 1 }, '/');
    const only = await within(await banner()).findByRole('link', {
      name: 'Open the inbox, 1 waiting for you',
    });
    expect(only.querySelector('[data-counter]')?.textContent).toBe('1');
  });

  it('keeps the connection’s live region and its exact word inside the indicator', async () => {
    start({ projects: [project(1)] }, '/');
    const status = await screen.findByTestId('connection-status');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    // `realtime: false` leaves the client idle: the word is the one `connectionLabel` gives it,
    // and the live region's whole text is that word (the realtime spec reads it with `toHaveText`).
    expect(status.textContent).toBe('Idle');
    expect(status.querySelector('[data-connection-dot]')).toBeTruthy();
    expect((await banner()).contains(status)).toBe(true);
  });

  it('shows the project switcher only inside a project, listing every project with the current checked', async () => {
    const user = userEvent.setup();
    start({ projects: [project(1), project(2, { name: 'Billing' })] }, '/');
    await within(await banner()).findByRole('link', { name: '0 running' });
    expect(within(await banner()).queryByRole('button', { name: /switch project/ })).toBeNull();
    cleanup();

    start({ projects: [project(1), project(2, { name: 'Billing' })] }, '/projects/p2/knowledge');
    const trigger = await within(await banner()).findByRole('button', {
      name: 'Billing, switch project',
    });
    await user.click(trigger);
    const menu = await screen.findByRole('menu');
    const items = within(menu).getAllByRole('menuitemradio');
    expect(items.map((item) => item.textContent)).toEqual(['p1Project 1', 'p2Billing']);
    expect(items.map((item) => item.getAttribute('aria-checked'))).toEqual(['false', 'true']);
    await user.click(items[0] as HTMLElement);
    await waitFor(() => {
      expect(window.location.pathname).toBe('/projects/p1');
    });
    expect(
      await within(await banner()).findByRole('button', { name: 'Project 1, switch project' }),
    ).toBeTruthy();
  });

  it('offers New project to an admin only, and Add a worker to everybody signed in', async () => {
    const user = userEvent.setup();
    // `project.create` is admin-only: a member is not offered a wizard that would answer 403 —
    // but `worker.register` is any signed-in user's (S-23.20), so a member has the menu too.
    start({ projects: [project(1)], canStart: true }, '/');
    await user.click(await within(await banner()).findByRole('button', { name: 'Create new…' }));
    expect(
      within(await screen.findByRole('menu'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Add a worker']);
    await user.click(within(await screen.findByRole('menu')).getByRole('menuitem'));
    await waitFor(() => {
      expect(window.location.pathname).toBe('/workers/new');
    });
    cleanup();

    start({ projects: [project(1)], canStart: true }, '/projects/p1/pipeline');
    await screen.findByRole('navigation', { name: 'Project' });
    await waitFor(async () => {
      await user.click(within(await banner()).getByRole('button', { name: 'Create new…' }));
      const items = within(await screen.findByRole('menu')).getAllByRole('menuitem');
      expect(items.map((item) => item.textContent)).toEqual(['Add a worker', 'Start a ticket…']);
    });
    cleanup();
  });

  it('offers New project everywhere to an admin and Start a ticket only where the caller may start one', async () => {
    const user = userEvent.setup();
    start({ projects: [project(1)], canStart: true, role: 'admin' }, '/');
    await user.click(await within(await banner()).findByRole('button', { name: 'Create new…' }));
    let menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['New project', 'Add a worker']);
    cleanup();

    start({ projects: [project(1)], canStart: false, role: 'admin' }, '/projects/p1');
    await screen.findByRole('heading', { level: 1, name: /Project 1/ });
    await user.click(within(await banner()).getByRole('button', { name: 'Create new…' }));
    menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: 'Start a ticket…' })).toBeNull();
    cleanup();

    start({ projects: [project(1)], canStart: true, role: 'admin' }, '/projects/p1/pipeline');
    await screen.findByRole('navigation', { name: 'Project' });
    // The tasks read is what offers the start; wait for it through the menu itself.
    await waitFor(async () => {
      await user.click(within(await banner()).getByRole('button', { name: 'Create new…' }));
      menu = await screen.findByRole('menu');
      expect(within(menu).getByRole('menuitem', { name: 'Start a ticket…' })).toBeTruthy();
    });
    await user.click(within(menu).getByRole('menuitem', { name: 'Start a ticket…' }));
    await waitFor(() => {
      expect(`${window.location.pathname}${window.location.hash}`).toBe(
        '/projects/p1#start-ticket',
      );
    });
    // The board's start dialog opens and its key field takes the focus, so the next keystroke is
    // the key (S-23.9a: a Dialog rather than a form above the columns).
    const dialog = await screen.findByRole('dialog', { name: 'Start a ticket' });
    const field = within(dialog).getByLabelText('Ticket key');
    await waitFor(() => {
      expect(document.activeElement).toBe(field);
    });

    // Closing it drops the hash, and the header's button opens it again with the focus in it.
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await waitFor(() => {
      expect(`${window.location.pathname}${window.location.hash}`).toBe('/projects/p1');
    });
    await user.click(await screen.findByRole('link', { name: 'Start a ticket' }));
    const again = await screen.findByRole('dialog', { name: 'Start a ticket' });
    await waitFor(() => {
      expect(document.activeElement).toBe(within(again).getByLabelText('Ticket key'));
    });
  });

  it('marks the current page inside the More menu when it has collapsed there', async () => {
    const user = userEvent.setup();
    // A 700 px viewport: Statistics is in the menu (below `md`); Agents stays in the row.
    const real = window.matchMedia.bind(window);
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
      const min = /min-width: (\d+)px/.exec(query);
      if (min === null) {
        return real(query);
      }
      return {
        matches: Number(min[1]) <= 700,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      } as unknown as MediaQueryList;
    });
    start({ projects: [project(1)] }, '/stats');
    await user.click(await screen.findByRole('button', { name: 'More navigation' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'Statistics (current)' })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: /^Agents/ })).toBeNull();
  });
});

describe('the organisation navigation', () => {
  it('is the five daily screens, and nothing of Settings’ Admin group (S-25.6, Q-UX-1)', () => {
    // The census changes once: product/10's 2026-11-06 amendment names the row.
    expect(NAV.map((entry) => [entry.label, entry.to])).toEqual([
      ['Home', '/'],
      ['Projects', '/projects'],
      ['Inbox', '/inbox'],
      ['Agents', '/agents'],
      ['Statistics', '/stats'],
    ]);
  });

  it('is NAV, in order, with Home current on Home and the counts beside their entries', async () => {
    start({ projects: [project(1), project(2)], running: 1, questions: 4 }, '/');
    const nav = await screen.findByRole('navigation', { name: 'Primary' });
    await within(nav).findByRole('link', { name: 'Projects 2' });
    const links = within(nav).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(NAV.map((entry) => entry.to));
    // Exactly one current entry: the router's own active marking does not add a second.
    expect(links.filter((link) => link.hasAttribute('aria-current'))).toHaveLength(1);
    expect(within(nav).getByRole('link', { name: 'Home' }).getAttribute('aria-current')).toBe(
      'page',
    );
    // Awaited: since S-32.2 the count waits for the feedback read as well as the inbox's.
    expect(await within(nav).findByRole('link', { name: 'Inbox 4' })).toBeTruthy();
    expect(within(nav).getByRole('link', { name: 'Agents 1' })).toBeTruthy();
    // Onboarding is not an entry: it is New project.
    expect(NAV.map((entry) => entry.label)).not.toContain('Onboarding');
    expect(NAV[0]?.label).toBe('Home');
  });

  it('marks the section of a nested path current, and gives way to the project tabs inside a project', async () => {
    start({ projects: [project(1)] }, '/stats');
    const nav = await screen.findByRole('navigation', { name: 'Primary' });
    expect(within(nav).getByRole('link', { name: 'Statistics' }).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(within(nav).getByRole('link', { name: 'Home' }).hasAttribute('aria-current')).toBe(
      false,
    );
    cleanup();
    // A moved screen marks no entry of the row: it is Settings' (`routes/admin-routes.test.tsx`).
    start({ projects: [project(1)] }, '/workers/approve');
    const row = await screen.findByRole('navigation', { name: 'Primary' });
    await screen.findByRole('navigation', { name: 'Settings' });
    expect(
      within(row)
        .getAllByRole('link')
        .filter((link) => link.hasAttribute('aria-current')),
    ).toEqual([]);
    cleanup();
    start({ projects: [project(1)] }, '/projects/p1');
    await screen.findByRole('navigation', { name: 'Project' });
    expect(screen.queryByRole('navigation', { name: 'Primary' })).toBeNull();
  });
});

describe('the Settings gear (S-25.6, review of #83)', () => {
  it('links the top bar to Settings, and is current there and on every Admin screen', async () => {
    start({ projects: [project(1)] }, '/');
    const gear = await within(await banner()).findByRole('link', { name: 'Settings' });
    expect(gear.getAttribute('href')).toBe('/settings');
    expect(gear.hasAttribute('aria-current')).toBe(false);
    // Between the inbox and the avatar.
    const order = [
      within(await banner()).getByRole('link', { name: /^Open the inbox/ }),
      gear,
      within(await banner()).getByRole('button', { name: 'Account menu' }),
    ];
    for (const [index, element] of order.slice(1).entries()) {
      expect(
        (order[index] as HTMLElement).compareDocumentPosition(element) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    cleanup();
    for (const path of ['/settings/keyboard', '/workers', '/workers/approve']) {
      start({ projects: [project(1)] }, path);
      const current = await within(await banner()).findByRole('link', { name: 'Settings' });
      await waitFor(() => {
        expect(current.getAttribute('aria-current'), path).toBe('page');
      });
      cleanup();
    }
  });
});

describe('the account menu', () => {
  it('holds Settings, which the top row no longer does (S-25.6)', async () => {
    const user = userEvent.setup();
    start({ projects: [project(1)] }, '/');
    await user.click(await within(await banner()).findByRole('button', { name: 'Account menu' }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Settings', 'Sign out']);
    await user.click(within(menu).getByRole('menuitem', { name: 'Settings' }));
    // A member lands on the first section they may change (S-25.6): Keyboard shortcuts.
    await waitFor(() => {
      expect(window.location.pathname).toBe('/settings/keyboard');
    });
  });
});

describe('the project layout route', () => {
  it('draws the header and the tabs over the board, with no URL changed', async () => {
    start({ projects: [project(1, { readiness_level: 3 })], canStart: true }, '/projects/p1');
    const heading = await screen.findByRole('heading', { level: 1 });
    expect(heading.textContent).toBe('Project 1p1');
    // product/17's 2026-11-06 amendment: the header's badge says what agents may do, and opens the
    // level's definition (S-25.2).
    expect(
      screen.getByRole('button', { name: 'Readiness: Agents plan on their own' }).textContent,
    ).toBe('Agents plan on their own');
    const tabs = screen.getByRole('navigation', { name: 'Project' });
    // No live task yet, so the Trial tab is there (S-25.7) once the tasks read has answered.
    await within(tabs).findByRole('link', { name: 'Trial' });
    const links = within(tabs).getAllByRole('link');
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Board', '/projects/p1'],
      ['Knowledge', '/projects/p1/knowledge'],
      ['Pipeline', '/projects/p1/pipeline'],
      ['Budgets', '/projects/p1/budgets'],
      ['Trial', '/projects/p1/shadow'],
      ['Settings', '/projects/p1/settings'],
    ]);
    expect(within(tabs).getByRole('link', { name: 'Board' }).getAttribute('aria-current')).toBe(
      'page',
    );
    // The page's one primary action, to the board's start form.
    const primary = await screen.findByRole('link', { name: 'Start a ticket' });
    expect(primary.hasAttribute('aria-current')).toBe(false);
    expect(primary.getAttribute('href')).toBe('/projects/p1#start-ticket');
    // The board is the index child — empty here, so its blankslate — and its old underlined links
    // to the sub-pages are gone.
    expect(
      await screen.findByRole('heading', { name: 'Tickets you label for agents appear here' }),
    ).toBeTruthy();
    const main = screen.getByRole('main');
    expect(
      within(main)
        .queryAllByRole('link', { name: 'Knowledge' })
        .filter((link) => !tabs.contains(link)),
    ).toEqual([]);
  });

  describe('the Trial tab (S-25.7, product/10’s IA amendment)', () => {
    const tabNames = async (): Promise<string[]> => {
      const tabs = await screen.findByRole('navigation', { name: 'Project' });
      return within(tabs)
        .getAllByRole('link')
        .map((link) => link.textContent ?? '');
    };

    it('is hidden once the project has a live task and no trial, and the trials are read to decide', async () => {
      start({ projects: [project(1)], tasks: [task({})], trials: 0 }, '/projects/p1');
      await waitFor(() => {
        expect(trialReads).toBe(1);
      });
      await waitFor(async () => {
        expect(await tabNames()).toEqual(['Board', 'Knowledge', 'Pipeline', 'Budgets', 'Settings']);
      });
    });

    it('is shown while a trial exists, even after the first live task', async () => {
      start({ projects: [project(1)], tasks: [task({})], trials: 1 }, '/projects/p1');
      await waitFor(async () => {
        expect(await tabNames()).toContain('Trial');
      });
    });

    it('is shown before the first live task — a trial’s own task and a discovery are not one — without reading the trials', async () => {
      start(
        {
          projects: [project(1)],
          tasks: [
            task({ id: '00000000-0000-4000-8000-0000000000c1', mode: 'shadow' }),
            task({
              id: '00000000-0000-4000-8000-0000000000c2',
              template: 'discovery',
              ticket: {
                provider: 'platform',
                key: 'discovery',
                url: 'https://platform.example.invalid/discovery',
              },
            }),
          ],
          trials: 0,
        },
        '/projects/p1',
      );
      await waitFor(async () => {
        expect(await tabNames()).toContain('Trial');
      });
      expect(trialReads).toBe(0);
    });

    it('is shown, and current, on the Trial page reached from Settings', async () => {
      start({ projects: [project(1)], tasks: [task({})], trials: 0 }, '/projects/p1/shadow');
      const tabs = await screen.findByRole('navigation', { name: 'Project' });
      const trial = await within(tabs).findByRole('link', { name: 'Trial' });
      expect(trial.getAttribute('aria-current')).toBe('page');
    });
  });

  it('marks the sub-page’s tab, and omits Start a ticket for a caller who may not start one', async () => {
    start({ projects: [project(1)], canStart: false }, '/projects/p1/budgets');
    const tabs = await screen.findByRole('navigation', { name: 'Project' });
    expect(within(tabs).getByRole('link', { name: 'Budgets' }).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(within(tabs).getByRole('link', { name: 'Board' }).hasAttribute('aria-current')).toBe(
      false,
    );
    expect(screen.queryByRole('link', { name: 'Start a ticket' })).toBeNull();
  });

  it('keeps the header’s Start a ticket to the board, so a sub-page or a task keeps its own primary', async () => {
    for (const path of [
      '/projects/p1/budgets',
      '/projects/p1/tasks/00000000-0000-4000-8000-0000000003a1',
    ]) {
      const asked: string[] = [];
      const base = fetchFor({ projects: [project(1)], canStart: true });
      window.history.pushState({}, '', path);
      render(
        createApp({
          fetchImpl: (async (input: RequestInfo | URL) => {
            asked.push(String(input));
            return base(input);
          }) as typeof fetch,
          realtime: false,
        }).element,
      );
      await screen.findByRole('navigation', { name: 'Project' });
      // The tasks read answered `can_start_task: true`, so the absence below is the rule.
      await waitFor(() => {
        expect(asked.some((url) => /\/api\/projects\/[^/]+\/tasks/.test(url))).toBe(true);
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.queryByRole('link', { name: 'Start a ticket' }), path).toBeNull();
      cleanup();
    }
  });

  it('keeps a task’s page on the Board tab and leaves the page its own h1', async () => {
    start({ projects: [project(1)] }, '/projects/p1/tasks/00000000-0000-4000-8000-0000000003a1');
    const tabs = await screen.findByRole('navigation', { name: 'Project' });
    expect(within(tabs).getByRole('link', { name: 'Board' }).getAttribute('aria-current')).toBe(
      'page',
    );
    const frame = document.querySelector('[data-project-frame]');
    expect(frame?.textContent).toContain('Project 1');
    expect(frame?.querySelector('h1')).toBeNull();
  });

  it('shows a task the server answers 404 for as not found, never as a failure (BD-035)', async () => {
    // The fake server answers every task read 404, which is how a hidden project's task reads.
    start({ projects: [project(1)] }, '/tasks/00000000-0000-4000-8000-0000000003a1');
    expect(await screen.findByText('No such task')).toBeTruthy();
    expect(screen.queryByText('Task could not be loaded.')).toBeNull();
    expect(
      screen
        .getAllByRole('link', { name: 'All projects' })
        .some((link) => link.getAttribute('href') === '/projects'),
    ).toBe(true);
  });

  it('says an unknown key once and renders no page below it', async () => {
    start({ projects: [project(1)] }, '/projects/nope/knowledge');
    expect(await screen.findByText('No such project')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Project' })).toBeNull();
    expect(screen.getAllByText('No such project')).toHaveLength(1);
    // The way out: the project list.
    const main = screen.getByRole('main');
    expect(within(main).getByRole('link', { name: 'All projects' }).getAttribute('href')).toBe(
      '/projects',
    );
  });
});

describe('the projects list', () => {
  it('lists every project with its key, readiness, open tasks and spend, under one primary action', async () => {
    start(
      {
        projects: [
          project(1, { readiness_level: 0, open_tasks: 4, spent_usd_30d: 12.5 }),
          project(2, { name: 'Billing', status: 'paused' }),
        ],
        role: 'admin',
      },
      '/projects',
    );
    const list = await screen.findByRole('list', { name: 'Projects' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    const first = rows[0] as HTMLElement;
    expect(within(first).getByRole('link', { name: 'Project 1' }).getAttribute('href')).toBe(
      '/projects/p1',
    );
    expect(first.textContent).toContain('p1');
    expect(
      within(first)
        .getByRole('button', { name: 'Readiness: Plans need your OK' })
        .getAttribute('data-readiness-tone'),
    ).toBe('neutral');
    expect(first.textContent).toContain('4 open');
    expect(first.textContent).toContain('$12.50');
    expect((rows[1] as HTMLElement).textContent).toContain('Paused');
    expect(screen.getByText('2 projects')).toBeTruthy();
    const main = screen.getByRole('main');
    expect(within(main).getByRole('heading', { level: 1, name: 'Projects' })).toBeTruthy();
    const action = within(main).getByRole('link', { name: 'New project' });
    expect(action.getAttribute('href')).toBe('/onboarding');
    // The org navigation marks Projects current on its own page.
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(within(nav).getByRole('link', { name: 'Projects 2' }).getAttribute('aria-current')).toBe(
      'page',
    );
  });

  it('teaches when there is no project, and offers New project', async () => {
    start({ projects: [], role: 'admin' }, '/projects');
    expect(await screen.findByText('No projects yet')).toBeTruthy();
    const main = screen.getByRole('main');
    const actions = within(main).getAllByRole('link', { name: 'New project' });
    expect(actions.map((link) => link.getAttribute('href'))).toEqual([
      '/onboarding',
      '/onboarding',
    ]);
    expect(within(main).queryByRole('list', { name: 'Projects' })).toBeNull();
  });

  // S-23.23 (the UX audit's item 3): `POST /api/projects` refuses everyone but an administrator, so
  // nobody else is offered the wizard — not in the header, the empty state or the switcher.
  it('offers a member no New project anywhere, and says who creates one', async () => {
    const user = userEvent.setup();
    start({ projects: [] }, '/projects');
    expect(await screen.findByText('No projects yet')).toBeTruthy();
    const main = screen.getByRole('main');
    expect(within(main).queryByRole('link', { name: 'New project' })).toBeNull();
    expect(main.textContent).toContain('Ask an administrator to create a project');
    cleanup();

    start({ projects: [project(1)] }, '/projects/p1/pipeline');
    await user.click(
      await within(await banner()).findByRole('button', { name: 'Project 1, switch project' }),
    );
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: 'All projects' })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: 'New project' })).toBeNull();
  });
});
