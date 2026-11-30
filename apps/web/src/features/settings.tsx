/**
 * Org settings (product/10 § "Settings (org)") — since S-23.11b GitHub's settings shape: a NavList
 * of sections (`features/settings-sections.ts`) and one section per page at `/settings/<section>`,
 * each with one Save where it writes anything (research/19 § 5.2):
 *
 *  - **Organisation** — *Policies* (the command, autonomy and parallel tasks maximums) and *Notifications*
 *    (quiet hours, digest, the default chat account), the two halves of the organisation settings
 *    document (`features/org-settings.tsx`, `GET/PATCH /api/org`, WP-93), *Notification channels*
 *    (the administrator's, S-31.1: the personal channels whose credential is pasted once,
 *    `features/notification-channels.tsx`) and *Budgets* — BD-010's organisation caps,
 *    `GET/PUT /api/org/budgets` (WP-30);
 *  - **People** — *Users* (`GET /api/org/users`, which needs `org.read`; an administrator also sees
 *    *Invite people*, the one-time invite links of TD-022's 2026-11-26 amendment,
 *    `features/invites.tsx`) and *Linked accounts*
 *    (`features/identities.tsx`, WP-43), without which every decision arriving from Slack, Jira or
 *    GitLab is `unmapped_identity`;
 *  - **Admin** (S-25.6) — *Integrations*, *Workers* and the *Audit log*, three screens at their own
 *    URLs that this NavList links to and draws itself around (`features/admin-frame.tsx`);
 *  - **Operations**, the administrator's only — *Stuck events* (`features/dead-letters.tsx`, WP-95:
 *    the events the dispatcher gave up on, and the re-queue), *Failed background jobs*
 *    (`features/failed-jobs.tsx`, WP-108) and *Instance* (the version and build);
 *  - **Personal** — *Session* (who is signed in, with which role, and *Verify your email* — S-31.2,
 *    `features/verify-email.tsx`: personal email goes only to a verified address), *Keyboard shortcuts* (whether
 *    single-key shortcuts are on — this browser's own choice, `app/shortcuts.ts`) and *Your
 *    accounts* (the person's own Jira and GitLab accounts, linked by a provider-proven code —
 *    `features/your-accounts.tsx`, S-26.8a, a lazy chunk of its own) and *Password* (the person's
 *    own, `features/change-password.tsx`); there is no *Appearance*,
 *    since the application has one dark theme (TD-033's 2026-11-05 amendment).
 *
 * `/settings` opens the first section the caller's role may change (S-25.6, research/21 S13):
 * *Policies* for an administrator, *Budgets* for a maintainer, *Keyboard shortcuts* for anybody else.
 * An address that is no section (`/settings/your-accounts`; the page is `/settings/accounts`) says
 * so inside the NavList, with a link back to Settings (S-25.15).
 *
 * The budgets were the expensive absence once: `insert into budgets` occurred in exactly two files
 * and both were tests, so the organisation cap that is supposed to stop every new run everywhere was
 * a row no instance could have. What is *still* not here is the Claude provider mode (an environment
 * setting, `APP_PROVIDER_MODE`) and feature flags (a project's `features.*`): the document does not
 * carry them, and the Instance page says so rather than drawing controls that silently do nothing.
 *
 * A **project's** settings are `features/project-settings.tsx`, which mirrors the whole wizard.
 */
import { Link } from '@tanstack/react-router';
import { lazy, type ReactElement, Suspense } from 'react';
import { readErrorDetail } from '../api/read-error.js';
import {
  useOrgBudgets,
  useOrgUsers,
  useSession,
  useSettingsCommands,
  useVersion,
} from '../app/queries.js';
import { setShortcutsEnabled, useShortcutsEnabled } from '../app/shortcuts.js';
import { displayName } from '../auth/session.js';
import { ForAdministrators } from '../ui/admin-notes.js';
import { Avatar } from '../ui/avatar.js';
import { Blankslate } from '../ui/blankslate.js';
import { buttonClassName } from '../ui/button.js';
import { USER_ROLE_LABEL } from '../ui/humanize.js';
import { Badge, Card, ErrorNotice, formatDateTime, Loading } from '../ui/kit.js';
import { ListBox, ListBoxHeader, ListRow } from '../ui/list-box.js';
import { PageHeader } from '../ui/page-header.js';
import { StatusIcon } from '../ui/status.js';
import { UntrustedText } from '../ui/untrusted.js';
import { USER_STATUS_LABEL } from '../ui/words/settings.js';
import { ChangePassword } from './change-password.js';
import { DeadLetters } from './dead-letters.js';
import { FailedJobs } from './failed-jobs.js';
import { IdentityMappings } from './identities.js';
import { InviteLinks } from './invites.js';
import { Budgets } from './operating-mode.js';
import {
  OrganisationClock,
  OrganisationNotifications,
  OrganisationPolicies,
} from './org-settings.js';
import { SettingsFrame, SettingsSectionHeader } from './settings-frame.js';
import { type OrgSettingsSectionId, orgSettingsGroupsFor } from './settings-sections.js';
import { VerifyEmail } from './verify-email.js';

/**
 * *Your accounts* (S-26.8a) is its own chunk: the link flow is read by a person once or twice, and
 * keeping it out of this module keeps the settings chunk — and anything that preloads it — small.
 */
const YourAccounts = lazy(async () => ({
  default: (await import('./your-accounts.js')).YourAccounts,
}));

/**
 * *Notification channels* (S-31.1) is its own chunk too: an administrator opens it rarely, and it
 * renders a provider's setup guide through the markdown reader.
 */
/** *Your notifications* (S-31.5) — a person's own matrix, a chunk of its own like *Your accounts*. */
const MyNotifications = lazy(async () => ({
  default: (await import('./my-notifications.js')).MyNotifications,
}));

const NotificationChannels = lazy(async () => ({
  default: (await import('./notification-channels.js')).NotificationChannels,
}));

const KeyboardShortcuts = (): ReactElement => {
  const enabled = useShortcutsEnabled();
  return (
    <>
      <SettingsSectionHeader
        title="Keyboard shortcuts"
        description="Single keys that jump around the application. The choice applies as you make it, and is kept in this browser only."
      />
      <Card>
        <label className="flex w-fit items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => {
              setShortcutsEnabled(event.target.checked);
            }}
            className="mt-0.5"
          />
          <span className="flex flex-col gap-0.5">
            Use single-key shortcuts
            <span className="text-xs text-fg-muted">
              Such as g h for Home, j and k in a list, and ? for the whole list. They never fire
              while you type in a field, and ⌘ K or Ctrl K opens the search either way.
            </span>
          </span>
        </label>
      </Card>
    </>
  );
};

const Session = (): ReactElement => {
  const session = useSession();
  const user = session.data?.user;
  return (
    <>
      <SettingsSectionHeader
        title="Session"
        description="Who is signed in, with which role, and whether their email address is verified."
      />
      {user === undefined ? (
        <p className="text-sm text-fg-muted">Not signed in.</p>
      ) : (
        <Card className="flex items-center gap-3 text-sm">
          <Avatar name={displayName(user)} size={40} decorative />
          <div className="flex flex-col">
            <span className="font-semibold">
              <UntrustedText value={displayName(user)} />
            </span>
            <span className="text-fg-muted">
              <UntrustedText value={user.email} />
            </span>
            <span className="text-xs text-fg-muted">{`Role: ${USER_ROLE_LABEL[user.role]}`}</span>
          </div>
        </Card>
      )}
      {/* S-31.2: personal email goes only to a verified address (TD-039 decision 4). */}
      <VerifyEmail />
    </>
  );
};

const Users = (): ReactElement => {
  const users = useOrgUsers();
  const session = useSession();
  const items = users.data?.items ?? [];
  return (
    <>
      <SettingsSectionHeader
        title="Users"
        description="Everybody with an account on this instance, and their role."
      />
      {/* An administrator's only, as all three invite routes are (`org.users.manage`). */}
      {session.data?.user.role === 'admin' ? <InviteLinks /> : null}
      {users.isPending ? <Loading label="Loading users…" /> : null}
      {users.isError ? (
        <ErrorNotice
          title="The user list could not be loaded."
          error={users.error}
          detail={readErrorDetail(
            users.error,
            'Reading the organisation needs the viewer role or above.',
          )}
        />
      ) : null}
      {users.isSuccess && items.length === 0 ? (
        <Blankslate
          informational
          title="No users"
          hint="A fresh instance’s first administrator is the one set when it was installed; everyone else is invited by an administrator."
          secondary={<ForAdministrators note="bootstrap_admin" />}
        />
      ) : null}
      {items.length === 0 ? null : (
        <ListBox
          label="Users"
          header={
            <ListBoxHeader>
              <span className="font-semibold text-fg">
                {items.length === 1 ? '1 person' : `${items.length} people`}
              </span>
            </ListBoxHeader>
          }
        >
          {items.map((user) => (
            <ListRow
              key={user.id}
              leading={<Avatar name={user.name ?? user.email} decorative />}
              title={<UntrustedText value={user.name ?? user.email} />}
              meta={user.name === null ? undefined : <UntrustedText value={user.email} />}
              trailing={
                <>
                  <Badge tone={user.role === 'admin' ? 'accent' : 'neutral'}>
                    {USER_ROLE_LABEL[user.role]}
                  </Badge>
                  <span className="inline-flex items-center gap-1">
                    <StatusIcon
                      status={user.status === 'active' ? 'success' : 'waiting'}
                      decorative
                      size={12}
                    />
                    {USER_STATUS_LABEL[user.status]}
                  </span>
                </>
              }
            />
          ))}
        </ListBox>
      )}
    </>
  );
};

const OrgBudgets = (): ReactElement => {
  const budgets = useOrgBudgets();
  const commands = useSettingsCommands();
  return (
    <>
      {/* The heading is the `Budgets` component's own — `Organisation budgets` — so this page
          does not repeat it: two elements with one string is a locator that cannot be written. */}
      {budgets.isPending ? <Loading label="Loading budgets…" /> : null}
      {budgets.isError ? (
        <ErrorNotice
          title="The organisation budgets could not be loaded."
          error={budgets.error}
          detail={readErrorDetail(
            budgets.error,
            'Reading a budget needs the viewer role; setting one needs maintainer.',
          )}
        />
      ) : null}
      <Budgets
        projectId={null}
        budgets={budgets.data?.items ?? []}
        scopeLabel="Organisation"
        primary
        onSave={(window, limitUsd) =>
          commands.setOrgBudget.mutateAsync({ window, limit_usd: limitUsd })
        }
      />
    </>
  );
};

const Instance = (): ReactElement => {
  const version = useVersion();
  return (
    <>
      <SettingsSectionHeader title="Instance" description="The release this server is running." />
      <Card className="flex flex-col gap-3">
        {version.data === undefined ? (
          <p className="text-sm text-fg-muted">Version unavailable.</p>
        ) : (
          <dl className="grid w-fit grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm">
            <dt className="text-fg-muted">Version</dt>
            <dd className="font-mono">
              <UntrustedText value={version.data.version} />
            </dd>
            {version.data.commit === null ? null : (
              <>
                <dt className="text-fg-muted">Commit</dt>
                <dd className="font-mono">
                  <UntrustedText value={version.data.commit} />
                </dd>
              </>
            )}
            {version.data.built_at === null ? null : (
              <>
                <dt className="text-fg-muted">Built</dt>
                <dd>{formatDateTime(version.data.built_at)}</dd>
              </>
            )}
          </dl>
        )}
        <p className="text-xs text-fg-muted">
          Whether agents run on an API key or a Claude subscription is an environment setting, and
          feature flags are a project’s, so neither is editable here. The organisation’s maximums
          are under Policies, and its budgets under Budgets.
        </p>
      </Card>
    </>
  );
};

const SECTION: Readonly<Record<OrgSettingsSectionId, () => ReactElement>> = {
  keyboard: KeyboardShortcuts,
  session: Session,
  password: ChangePassword,
  accounts: () => (
    <Suspense fallback={<Loading label="Loading your accounts…" />}>
      <YourAccounts />
    </Suspense>
  ),
  'my-notifications': () => (
    <>
      <SettingsSectionHeader
        title="Your notifications"
        description="Which of your own task’s waits reach you, and on which channel."
      />
      <Suspense fallback={<Loading label="Loading your notifications…" />}>
        <MyNotifications />
      </Suspense>
    </>
  ),
  policies: () => (
    <>
      <SettingsSectionHeader
        title="Policies"
        description="The maximums every project is held to: the commands a run may use, the highest autonomy level and the work in progress."
      />
      <OrganisationPolicies />
    </>
  ),
  notifications: () => (
    <>
      <SettingsSectionHeader
        title="Notifications"
        description="When the organisation’s own messages are posted, and by which chat account."
      />
      <OrganisationNotifications />
    </>
  ),
  'notification-channels': () => (
    <>
      <SettingsSectionHeader
        title="Notification channels"
        description="Email, Telegram and Slack direct messages that tell a person about their own task. Each credential is pasted once and never shown again."
      />
      <Suspense fallback={<Loading label="Loading notification channels…" />}>
        <NotificationChannels />
      </Suspense>
    </>
  ),
  'date-time': () => (
    <>
      <SettingsSectionHeader
        title="Date & time"
        description="How every screen writes a time of day, for everybody in the organisation."
      />
      <OrganisationClock />
    </>
  ),
  budgets: OrgBudgets,
  users: Users,
  identities: IdentityMappings,
  'dead-letters': DeadLetters,
  'failed-jobs': FailedJobs,
  instance: Instance,
};

/**
 * An address under `/settings/` that is no section (S-25.15): said, inside Settings, with the way
 * back — before, the route redirected it to Policies, which read as the page the link meant.
 */
const NotFound = (): ReactElement => (
  <Blankslate
    title="There’s no settings page at this address."
    hint="The link may be mistyped or out of date. Every settings page is listed beside this one."
    action={
      <Link to="/settings" className={buttonClassName('default')}>
        Open Settings
      </Link>
    }
  />
);

export const SettingsScreen = ({
  section,
}: {
  /** `null` for an address that is no section: the *not found* page, inside the NavList. */
  readonly section: OrgSettingsSectionId | null;
}): ReactElement => {
  const session = useSession();
  const Section = section === null ? NotFound : SECTION[section];
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Settings" />
      <SettingsFrame
        label="Settings"
        groups={orgSettingsGroupsFor(session.data?.user.role)}
        current={section}
        link={(id, props) => <Link to="/settings/$section" params={{ section: id }} {...props} />}
      >
        <Section />
      </SettingsFrame>
    </div>
  );
};
