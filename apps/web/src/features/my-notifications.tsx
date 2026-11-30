/**
 * *Settings → Your notifications* (S-31.5, BD-036 decisions 1 and 5 and its 2026-11-30 amendment) —
 * which of your own task's waits reach you, on which channel, and a test to yourself.
 *
 * A matrix: one row per personal class (the six states where the pipeline waits on a task's owner),
 * one column per channel an administrator set up, every cell on until you turn it off. Each channel
 * says where you stand on it as **what, why and what next** — an unverified email address, an
 * account not linked, a provider that refused you — because a channel you cannot be reached on sends
 * nothing, and the matrix alone would read as if it did. *Send test* sends one message to you on
 * each channel you have any class on for, and says per channel what happened.
 *
 * **Quiet hours** (S-31.6, TD-039 amendment B): one daily window, in your own zone or the
 * organisation's, inside which every message of yours — escalations too — is held and sent when it
 * ends, never dropped and never folded into a digest. The section shows the window and its zone,
 * and each message it holds now as *held until HH:MM*, the time written in the window's zone through
 * `ui/time.ts`.
 *
 * Everything shown is platform text except a failed test's one line, which is the provider's,
 * redacted on the server and rendered as text (BD-022), and a held message's ticket key, rendered as
 * text.
 */
import type {
  NotificationPreferencesResponse,
  NotificationQuietHoursResponse,
  PersonalChannelState,
  PersonalNotificationClass,
} from '@platform/contracts';
import { type ReactElement, useId, useState } from 'react';
import {
  useMyNotificationCommands,
  useMyNotificationPreferences,
  useMyQuietHours,
  useSetMyQuietHours,
} from '../app/queries.js';
import { Badge, Button, Card, EmptyState, ErrorNotice, Field, Loading } from '../ui/kit.js';
import { formatTime, formatTimeOfDay, timeZoneNames } from '../ui/time.js';
import { UntrustedText } from '../ui/untrusted.js';

export const MY_NOTIFICATION_WORDS = {
  title: 'Your notifications',
  intro:
    'You are told only about tasks you own, and only when one waits for you. Every kind is on until you turn it off.',
  noChannels: 'No notification channel is set up',
  noChannelsHint:
    'An administrator sets up email, Telegram or Slack direct messages under Settings, Notification channels. Until then you are told on the task board only.',
  matrixLabel: 'What reaches you, and where',
  kindHeader: 'When',
  test: 'Send test',
  testing: 'Sending…',
  testRefused: 'The test could not be sent.',
  saveFailed: 'The change was not saved.',
  noTestChannels: 'Every kind is off on every channel, so there is nowhere to send a test.',
  delivered: 'Sent. Check that it arrived.',
  skipped: 'Not sent.',
  failed: 'The channel refused it.',
} as const;

/** What each class means, in a person's words. */
export const PERSONAL_CLASS_WORDS: Readonly<
  Record<PersonalNotificationClass, { readonly label: string; readonly hint: string }>
> = {
  escalation: {
    label: 'Needs you',
    hint: 'The pipeline stopped and handed your task to a person.',
  },
  question: { label: 'A question', hint: 'An agent asked something only a person can answer.' },
  approval: { label: 'Approval waiting', hint: 'Your task waits for an approval to go on.' },
  reminder: {
    label: 'Reminder',
    hint: 'A question or an approval of your task is still waiting.',
  },
  qa_waiting: { label: 'QA waiting', hint: 'Your task entered the QA stage.' },
  ready_to_merge: {
    label: 'Ready for you to merge',
    hint: 'Your task is ready, and on its project a person merges.',
  },
};

/** Where you stand on a channel: what, why, and what you can do next. */
export const CHANNEL_STATE_WORDS: Readonly<
  Record<
    PersonalChannelState,
    {
      readonly badge: string;
      readonly tone: 'success' | 'warning' | 'danger' | 'neutral';
      readonly what: string;
      readonly why: string;
      readonly next: string;
    }
  >
> = {
  ready: {
    badge: 'Ready',
    tone: 'success',
    what: 'Messages reach you here.',
    why: 'The platform knows where to reach you on this channel.',
    next: 'Send a test to check that it arrives.',
  },
  unverified: {
    badge: 'Not verified',
    tone: 'warning',
    what: 'Your email address is not verified, so nothing is sent to it.',
    why: 'Anyone can type an address, so the platform writes only to one its owner confirmed.',
    next: 'Verify your email address; messages start once it is verified.',
  },
  not_linked: {
    badge: 'Not linked',
    tone: 'warning',
    what: 'You have not linked an account on this channel, so nothing is sent here.',
    why: 'The platform never guesses who you are on another service.',
    next: 'Link your account for this channel, then send a test.',
  },
  unreachable: {
    badge: 'Unreachable',
    tone: 'danger',
    what: 'The channel refused your last message, so nothing more is sent here.',
    why: 'You may have blocked the bot or left the workspace.',
    next: 'Reconnect your account on this channel, then send a test.',
  },
  workspace_mismatch: {
    badge: 'Other workspace',
    tone: 'danger',
    what: 'This channel now belongs to another Slack workspace, so nothing is sent here.',
    why: 'Your linked Slack account is in the organisation’s workspace, and the platform never messages it from another one.',
    next: 'Ask an administrator to connect the channel to the organisation’s Slack workspace again.',
  },
  unavailable: {
    badge: 'Unavailable',
    tone: 'neutral',
    what: 'This channel cannot be used right now.',
    why: 'Its configuration does not load on this server.',
    next: 'Ask an administrator to check it under Settings, Notification channels.',
  },
};

const enabledIn = (
  view: NotificationPreferencesResponse,
  notificationClass: PersonalNotificationClass,
  provider: string,
): boolean =>
  view.preferences.find((cell) => cell.class === notificationClass && cell.provider === provider)
    ?.enabled ?? true;

export const MyNotifications = (): ReactElement => (
  <div className="flex flex-col gap-6">
    <NotificationMatrix />
    <QuietHours />
  </div>
);

export const QUIET_HOURS_WORDS = {
  title: 'Quiet hours',
  intro:
    'Inside this window nothing is sent to you. Every message, an escalation too, is held and sent when the window ends. Nothing is dropped.',
  none: 'You have no quiet hours: messages are sent when they happen.',
  from: 'From',
  until: 'Until',
  zone: 'Time zone',
  zoneHint: 'Leave empty for the organisation’s zone.',
  save: 'Save quiet hours',
  saving: 'Saving…',
  remove: 'Remove quiet hours',
  saveFailed: 'Your quiet hours were not saved.',
  loadFailed: 'Your quiet hours could not be loaded.',
  heldLabel: 'Held messages',
  nothingHeld: 'Nothing is held right now.',
  equalEnds: 'The window needs two different times.',
} as const;

/** *22:00–07:00, Europe/Prague* — or the organisation's zone, said as such. */
export const describeWindow = (view: NotificationQuietHoursResponse): string | null => {
  const window = view.quiet_hours;
  if (window === null) return null;
  const zone =
    window.time_zone === null
      ? `the organisation’s zone (${view.organisation_time_zone})`
      : window.time_zone;
  return `${formatTimeOfDay(window.starts_at)}–${formatTimeOfDay(window.ends_at)}, ${zone}`;
};

/** *held until 07:00* — the instant written in the zone the window is read in. */
export const heldUntilWords = (heldUntil: string, timeZone: string): string =>
  `held until ${formatTime(heldUntil, { timeZone })}`;

const QuietHours = (): ReactElement => {
  const view = useMyQuietHours();
  if (view.isPending) {
    return <Loading label="Loading your quiet hours…" />;
  }
  if (view.isError) {
    return <ErrorNotice title={QUIET_HOURS_WORDS.loadFailed} error={view.error} />;
  }
  return <QuietHoursForm key={JSON.stringify(view.data.quiet_hours)} view={view.data} />;
};

const QuietHoursForm = ({
  view,
}: {
  readonly view: NotificationQuietHoursResponse;
}): ReactElement => {
  const save = useSetMyQuietHours();
  const zonesId = useId();
  const [startsAt, setStartsAt] = useState(view.quiet_hours?.starts_at ?? '22:00');
  const [endsAt, setEndsAt] = useState(view.quiet_hours?.ends_at ?? '07:00');
  const [timeZone, setTimeZone] = useState(view.quiet_hours?.time_zone ?? '');
  const described = describeWindow(view);
  const zone = view.quiet_hours?.time_zone ?? view.organisation_time_zone;
  const equal = startsAt === endsAt;
  return (
    <section aria-label={QUIET_HOURS_WORDS.title} className="flex flex-col gap-3">
      <h3 className="text-base font-semibold">{QUIET_HOURS_WORDS.title}</h3>
      <p className="text-sm text-fg-muted">{QUIET_HOURS_WORDS.intro}</p>
      <Card className="flex flex-col gap-3">
        <p className="text-sm" data-quiet-window={described === null ? 'none' : 'set'}>
          {described ?? QUIET_HOURS_WORDS.none}
        </p>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (equal) return;
            save.mutate({
              quiet_hours: {
                starts_at: startsAt,
                ends_at: endsAt,
                time_zone: timeZone.trim() === '' ? null : timeZone.trim(),
              },
            });
          }}
        >
          <Field
            label={QUIET_HOURS_WORDS.from}
            type="time"
            value={startsAt}
            required
            onChange={(event) => setStartsAt(event.target.value)}
          />
          <Field
            label={QUIET_HOURS_WORDS.until}
            type="time"
            value={endsAt}
            required
            onChange={(event) => setEndsAt(event.target.value)}
          />
          <Field
            label={QUIET_HOURS_WORDS.zone}
            hint={`${QUIET_HOURS_WORDS.zoneHint} (${view.organisation_time_zone})`}
            value={timeZone}
            list={zonesId}
            placeholder={view.organisation_time_zone}
            onChange={(event) => setTimeZone(event.target.value)}
          />
          <datalist id={zonesId}>
            {timeZoneNames().map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          <Button type="submit" disabled={save.isPending || equal}>
            {save.isPending ? QUIET_HOURS_WORDS.saving : QUIET_HOURS_WORDS.save}
          </Button>
          {view.quiet_hours === null ? null : (
            <Button
              type="button"
              tone="danger"
              disabled={save.isPending}
              onClick={() => {
                save.mutate({ quiet_hours: null });
              }}
            >
              {QUIET_HOURS_WORDS.remove}
            </Button>
          )}
        </form>
        {equal ? <p className="text-sm text-fg-muted">{QUIET_HOURS_WORDS.equalEnds}</p> : null}
        {save.isError ? (
          <ErrorNotice title={QUIET_HOURS_WORDS.saveFailed} error={save.error} />
        ) : null}
        {view.held.length === 0 ? (
          <p className="text-sm text-fg-muted">{QUIET_HOURS_WORDS.nothingHeld}</p>
        ) : (
          <ul className="flex flex-col gap-1 text-sm" aria-label={QUIET_HOURS_WORDS.heldLabel}>
            {view.held.map((held) => (
              <li key={held.notification_id} data-held-class={held.class}>
                <span className="font-semibold">{PERSONAL_CLASS_WORDS[held.class].label}</span>
                {' · '}
                <UntrustedText value={held.ticket_key} />
                {' · '}
                <span data-held-until={held.held_until}>
                  {heldUntilWords(held.held_until, zone)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </section>
  );
};

const NotificationMatrix = (): ReactElement => {
  const view = useMyNotificationPreferences();
  const commands = useMyNotificationCommands();

  if (view.isPending) {
    return <Loading label="Loading your notifications…" />;
  }
  if (view.isError) {
    return (
      <ErrorNotice title="Your notification settings could not be loaded." error={view.error} />
    );
  }
  const data = view.data;
  if (data.channels.length === 0) {
    return (
      <EmptyState
        title={MY_NOTIFICATION_WORDS.noChannels}
        hint={MY_NOTIFICATION_WORDS.noChannelsHint}
      />
    );
  }
  const testable = data.channels.some((channel) =>
    data.classes.some((notificationClass) => enabledIn(data, notificationClass, channel.provider)),
  );

  return (
    <section aria-label={MY_NOTIFICATION_WORDS.title} className="flex flex-col gap-3">
      <p className="text-sm text-fg-muted">{MY_NOTIFICATION_WORDS.intro}</p>
      <ul className="flex flex-col gap-3" aria-label="Your channels">
        {data.channels.map((channel) => {
          const words = CHANNEL_STATE_WORDS[channel.state];
          return (
            <li key={channel.channel_id} data-personal-channel={channel.provider}>
              <Card className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-semibold">{channel.display_name}</h3>
                  <Badge tone={words.tone}>{words.badge}</Badge>
                </div>
                <p className="text-sm" data-channel-state={channel.state}>
                  {words.what}
                </p>
                <p className="text-sm text-fg-muted">{words.why}</p>
                <p className="text-sm text-fg-muted">{words.next}</p>
              </Card>
            </li>
          );
        })}
      </ul>
      <Card className="flex flex-col gap-3">
        <table className="text-sm" aria-label={MY_NOTIFICATION_WORDS.matrixLabel}>
          <thead>
            <tr>
              <th scope="col" className="text-left font-semibold">
                {MY_NOTIFICATION_WORDS.kindHeader}
              </th>
              {data.channels.map((channel) => (
                <th key={channel.channel_id} scope="col" className="px-2 font-semibold">
                  {channel.display_name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.classes.map((notificationClass) => {
              const words = PERSONAL_CLASS_WORDS[notificationClass];
              return (
                <tr key={notificationClass} data-personal-class={notificationClass}>
                  <th scope="row" className="py-1 text-left font-normal">
                    <span className="flex flex-col">
                      <span>{words.label}</span>
                      <span className="text-xs text-fg-muted">{words.hint}</span>
                    </span>
                  </th>
                  {data.channels.map((channel) => (
                    <td key={channel.channel_id} className="px-2 text-center">
                      <input
                        type="checkbox"
                        aria-label={`${words.label} by ${channel.display_name}`}
                        checked={enabledIn(data, notificationClass, channel.provider)}
                        disabled={commands.set.isPending}
                        onChange={(event) => {
                          commands.set.mutate({
                            preferences: [
                              {
                                class: notificationClass,
                                provider: channel.provider,
                                enabled: event.target.checked,
                              },
                            ],
                          });
                        }}
                      />
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
        {commands.set.isError ? (
          <ErrorNotice title={MY_NOTIFICATION_WORDS.saveFailed} error={commands.set.error} />
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            disabled={!testable || commands.test.isPending}
            onClick={() => {
              commands.test.mutate();
            }}
          >
            {commands.test.isPending ? MY_NOTIFICATION_WORDS.testing : MY_NOTIFICATION_WORDS.test}
          </Button>
          {testable ? null : (
            <span className="text-sm text-fg-muted">{MY_NOTIFICATION_WORDS.noTestChannels}</span>
          )}
        </div>
        {commands.test.isError ? (
          <ErrorNotice title={MY_NOTIFICATION_WORDS.testRefused} error={commands.test.error} />
        ) : null}
        {commands.test.data === undefined ? null : (
          <ul className="flex flex-col gap-1 text-sm" aria-label="Test results">
            {commands.test.data.results.map((result) => {
              const name =
                data.channels.find((channel) => channel.channel_id === result.channel_id)
                  ?.display_name ?? result.provider;
              return (
                <li key={result.channel_id} data-test-outcome={result.outcome}>
                  <span className="font-semibold">{name}: </span>
                  {result.outcome === 'delivered'
                    ? MY_NOTIFICATION_WORDS.delivered
                    : result.outcome === 'skipped'
                      ? `${MY_NOTIFICATION_WORDS.skipped} ${
                          result.reason === null ? '' : CHANNEL_STATE_WORDS[result.reason].what
                        }`
                      : MY_NOTIFICATION_WORDS.failed}
                  {result.detail === null ? null : (
                    <>
                      {' '}
                      <UntrustedText value={result.detail} />
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </section>
  );
};
