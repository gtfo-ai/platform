/**
 * *Settings → Notification channels* (S-31.1, BD-036 decisions 3 and 5, TD-039 decision 2) — one
 * card per shipped notification provider, the administrator's.
 *
 * A credential is **pasted once and never shown again**: the card says whether each credential field
 * is *set* and since when, its password field is `type=password autocomplete=new-password`, is
 * **never pre-filled** (the server sends no value to fill it with) and is **cleared after the
 * answer**, whichever it was — so a pasted value lives in this form for one request and is not kept
 * for a retry. A field left empty on a saved channel keeps its value (omit = keep).
 *
 * The provider's setup guide is one click away (*Setup guide*), rendered through the markdown reader
 * (`ui/markdown.tsx`) as React elements, never HTML (BD-022). *Send test* asks the provider whether
 * the credential works; its answer is the provider's text, redacted on the server, shown as text.
 *
 * A setting is labelled by its field name unless {@link CONFIG_FIELD_WORDS} gives it words of its own
 * (the SMTP channel's optional `reply_to`); an optional field left empty on a saved channel is sent
 * as `remove`, so clearing it deletes it.
 *
 * A lazy chunk of its own, like *Your accounts*: the markdown reader stays out of the settings chunk.
 */
import type { NotificationChannel, NotificationChannelProvider } from '@platform/contracts';
import { type FormEvent, type ReactElement, useState } from 'react';
import { readErrorDetail } from '../api/read-error.js';
import {
  useNotificationChannelCommands,
  useNotificationChannels,
  useNotificationSetupGuide,
  useSession,
} from '../app/queries.js';
import { ConfirmDialog } from '../ui/confirm-dialog.js';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorNotice,
  Field,
  formatDateTime,
  Loading,
} from '../ui/kit.js';
import { UntrustedProse } from '../ui/markdown.js';
import { UntrustedText } from '../ui/untrusted.js';

export const NOTIFICATION_CHANNEL_WORDS = {
  title: 'Notification channels',
  intro:
    'How a person is told about their own task — by email, Telegram or a Slack direct message. Paste each channel’s credential once: it is sealed on the server and never shown again. To change it, paste a new one.',
  noProviders: 'No notification channel ships with this version yet',
  noProvidersHint:
    'Email, Telegram and Slack direct messages arrive in a later version; each will have its own card here.',
  notSetUp: 'Not set up',
  setUp: 'Set up',
  removed: 'Removed',
  credentialSet: (at: string | null): string => (at === null ? 'Set' : `Set ${formatDateTime(at)}`),
  credentialNotSet: 'Not set',
  credentialHint: 'Leave empty to keep the saved value. It is never shown again.',
  credentialHintNew: 'Paste it once. It is never shown again.',
  save: 'Save',
  saving: 'Saving…',
  saved: 'Saved. The credential fields were cleared; what is saved shows as set.',
  saveFailed: 'The channel was not saved.',
  test: 'Send test',
  testing: 'Testing…',
  testPassed: 'The test passed.',
  testFailed: 'The test failed.',
  testRefused: 'The test could not be run.',
  guide: 'Setup guide',
  hideGuide: 'Hide the setup guide',
  remove: 'Remove',
  removeTitle: 'Remove this notification channel?',
  removeConsequence:
    'Its credentials are destroyed and nobody is told through it any more. It stays in the audit log, and you can set this kind of channel up again afterwards.',
  removeFailed: 'The channel was not removed.',
  removedHint: (at: string): string =>
    `Removed ${formatDateTime(at)}: its credentials are destroyed and nobody is told through it.`,
} as const;

/**
 * A label and a one-line hint for a configuration field whose name alone does not say what it does;
 * any other field is labelled by its name.
 */
export const CONFIG_FIELD_WORDS: Readonly<
  Record<string, { readonly label: string; readonly hint: string }>
> = {
  reply_to: {
    label: 'Reply-To address',
    hint: 'Optional. Where a reply to these emails goes, for example a team inbox; the platform never reads replies.',
  },
};

/** The form's text values, by config field. */
type ConfigDraft = Record<string, string>;

const configDraftOf = (
  provider: NotificationChannelProvider,
  channel: NotificationChannel | null,
): ConfigDraft =>
  Object.fromEntries(
    provider.config_fields
      .filter((field) => field.kind !== 'other')
      .map((field) => {
        const value = channel?.config[field.name];
        return [field.name, value === undefined || value === null ? '' : String(value)];
      }),
  );

/** A draft value as the field's kind: a number for a numeric field, `true`/`false` for a boolean. */
const typed = (kind: string, value: string): string | number | boolean =>
  kind === 'integer' || kind === 'number'
    ? Number(value)
    : kind === 'boolean'
      ? value === 'true'
      : value;

const SetupGuide = ({ provider }: { readonly provider: string }): ReactElement => {
  const guide = useNotificationSetupGuide(provider, true);
  if (guide.isPending) {
    return <Loading label="Loading the setup guide…" />;
  }
  if (guide.isError) {
    return <ErrorNotice title="That setup guide could not be loaded." error={guide.error} />;
  }
  return (
    <div
      className="flex flex-col gap-3 rounded-md border border-line bg-default p-4"
      data-setup-guide={provider}
    >
      <h3 className="text-base font-semibold">
        <UntrustedText value={guide.data.title} />
      </h3>
      <UntrustedProse value={guide.data.markdown} />
    </div>
  );
};

const ChannelCard = ({
  provider,
}: {
  readonly provider: NotificationChannelProvider;
}): ReactElement => {
  const commands = useNotificationChannelCommands();
  const channel = provider.channel;
  const retired = channel !== null && channel.retired_at !== null;
  const [config, setConfig] = useState<ConfigDraft>(() => configDraftOf(provider, channel));
  // Never pre-filled, and emptied after every answer (the module note).
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const fields = provider.config_fields.filter((field) => field.kind !== 'other');
  const saving = commands.create.isPending || commands.update.isPending;
  // Kept here rather than read off the mutation: the mutation is reset after every answer, because
  // its `variables` hold the pasted credential (the module note).
  const [saveError, setSaveError] = useState<unknown>(null);

  const clearSecrets = (): void => {
    setSecrets({});
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (saving || retired) return;
    setSaved(false);
    setSaveError(null);
    const pasted = Object.fromEntries(
      Object.entries(secrets).filter(([, value]) => value.length > 0),
    );
    const typedConfig = Object.fromEntries(
      fields
        .filter((field) => (config[field.name] ?? '') !== '')
        .map((field) => [field.name, typed(field.kind, config[field.name] ?? '')]),
    );
    const settled = {
      onSuccess: () => {
        setSaved(true);
      },
      onError: (error: unknown) => {
        setSaveError(error);
      },
      onSettled: () => {
        clearSecrets();
        // Drop the request — and the credential in its variables — from React Query's state.
        commands.create.reset();
        commands.update.reset();
      },
    };
    if (channel === null) {
      commands.create.mutate(
        { provider: provider.id, config: typedConfig, secrets: pasted },
        settled,
      );
      return;
    }
    const remove = fields
      .filter(
        (field) => (config[field.name] ?? '') === '' && channel.config[field.name] !== undefined,
      )
      .map((field) => field.name);
    commands.update.mutate(
      {
        channelId: channel.id,
        body: {
          config: typedConfig,
          ...(remove.length === 0 ? {} : { remove }),
          ...(Object.keys(pasted).length === 0 ? {} : { secrets: pasted }),
        },
      },
      settled,
    );
  };

  return (
    // The provider's mark on the item: `Card` passes no attribute through.
    <li data-notification-provider={provider.id}>
      <Card className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-semibold">
            <UntrustedText value={provider.display_name} />
          </h3>
          <Badge tone={channel === null ? 'neutral' : retired ? 'danger' : 'success'}>
            {channel === null
              ? NOTIFICATION_CHANNEL_WORDS.notSetUp
              : retired
                ? NOTIFICATION_CHANNEL_WORDS.removed
                : NOTIFICATION_CHANNEL_WORDS.setUp}
          </Badge>
          <Button
            className="ml-auto"
            size="sm"
            aria-expanded={guideOpen}
            onClick={() => {
              setGuideOpen((open) => !open);
            }}
          >
            {guideOpen ? NOTIFICATION_CHANNEL_WORDS.hideGuide : NOTIFICATION_CHANNEL_WORDS.guide}
          </Button>
        </div>
        {guideOpen ? <SetupGuide provider={provider.id} /> : null}
        {retired && channel?.retired_at !== null && channel?.retired_at !== undefined ? (
          <p className="text-sm text-fg-muted">
            {NOTIFICATION_CHANNEL_WORDS.removedHint(channel.retired_at)}
          </p>
        ) : (
          <form
            aria-label={`${provider.display_name} channel`}
            className="flex flex-col gap-3"
            onSubmit={submit}
          >
            {fields.map((field) => {
              const words = CONFIG_FIELD_WORDS[field.name];
              return (
                <Field
                  key={field.name}
                  label={words?.label ?? field.name}
                  {...(words === undefined ? {} : { hint: words.hint })}
                  name={field.name}
                  required={field.required}
                  value={config[field.name] ?? ''}
                  onChange={(event) => {
                    setConfig((draft) => ({ ...draft, [field.name]: event.target.value }));
                  }}
                />
              );
            })}
            {provider.secret_fields.map((field) => {
              const state = channel?.secrets[field];
              return (
                <div key={field} className="flex flex-col gap-1">
                  <Field
                    label={field}
                    type="password"
                    name={field}
                    autoComplete="new-password"
                    required={channel === null}
                    maxLength={4096}
                    hint={
                      channel === null
                        ? NOTIFICATION_CHANNEL_WORDS.credentialHintNew
                        : NOTIFICATION_CHANNEL_WORDS.credentialHint
                    }
                    value={secrets[field] ?? ''}
                    onChange={(event) => {
                      setSecrets((draft) => ({ ...draft, [field]: event.target.value }));
                    }}
                  />
                  <span className="text-xs text-fg-muted" data-credential-state={field}>
                    {state?.set === true
                      ? NOTIFICATION_CHANNEL_WORDS.credentialSet(state.updated_at)
                      : NOTIFICATION_CHANNEL_WORDS.credentialNotSet}
                  </span>
                </div>
              );
            })}
            <div className="flex flex-wrap gap-2">
              <Button tone="primary" type="submit" disabled={saving}>
                {saving ? NOTIFICATION_CHANNEL_WORDS.saving : NOTIFICATION_CHANNEL_WORDS.save}
              </Button>
              {channel === null ? null : (
                <>
                  <Button
                    disabled={commands.test.isPending}
                    onClick={() => {
                      commands.test.mutate(channel.id);
                    }}
                  >
                    {commands.test.isPending
                      ? NOTIFICATION_CHANNEL_WORDS.testing
                      : NOTIFICATION_CHANNEL_WORDS.test}
                  </Button>
                  <Button
                    tone="danger"
                    onClick={() => {
                      commands.retire.reset();
                      setRemoving(true);
                    }}
                  >
                    {NOTIFICATION_CHANNEL_WORDS.remove}
                  </Button>
                </>
              )}
            </div>
            {saved && saveError === null ? (
              <p role="status" className="text-sm text-fg-muted">
                {NOTIFICATION_CHANNEL_WORDS.saved}
              </p>
            ) : null}
            {saveError === null ? null : (
              <ErrorNotice title={NOTIFICATION_CHANNEL_WORDS.saveFailed} error={saveError} />
            )}
            {commands.test.isError ? (
              <ErrorNotice
                title={NOTIFICATION_CHANNEL_WORDS.testRefused}
                error={commands.test.error}
              />
            ) : null}
            {commands.test.data === undefined ? null : (
              <p role="status" className="text-sm" data-test-result={String(commands.test.data.ok)}>
                {commands.test.data.ok
                  ? NOTIFICATION_CHANNEL_WORDS.testPassed
                  : NOTIFICATION_CHANNEL_WORDS.testFailed}{' '}
                <UntrustedText value={commands.test.data.detail} />
              </p>
            )}
          </form>
        )}
      </Card>
      {channel === null ? null : (
        <ConfirmDialog
          open={removing}
          onOpenChange={setRemoving}
          title={NOTIFICATION_CHANNEL_WORDS.removeTitle}
          consequence={NOTIFICATION_CHANNEL_WORDS.removeConsequence}
          confirmLabel={NOTIFICATION_CHANNEL_WORDS.remove}
          pending={commands.retire.isPending}
          error={commands.retire.error}
          errorTitle={NOTIFICATION_CHANNEL_WORDS.removeFailed}
          onConfirm={() => {
            commands.retire.mutate(channel.id, {
              onSuccess: () => {
                setRemoving(false);
              },
            });
          }}
        />
      )}
    </li>
  );
};

export const NotificationChannels = (): ReactElement => {
  const session = useSession();
  const isAdmin = session.data?.user.role === 'admin';
  const channels = useNotificationChannels(isAdmin);
  const items = channels.data?.items ?? [];
  return (
    <section aria-label={NOTIFICATION_CHANNEL_WORDS.title} className="flex flex-col gap-3">
      <p className="text-sm text-fg-muted">{NOTIFICATION_CHANNEL_WORDS.intro}</p>
      {channels.isPending && isAdmin ? <Loading label="Loading notification channels…" /> : null}
      {channels.isError ? (
        <ErrorNotice
          title="The notification channels could not be loaded."
          error={channels.error}
          detail={readErrorDetail(channels.error, 'Notification channels need the admin role.')}
        />
      ) : null}
      {channels.isSuccess && items.length === 0 ? (
        <EmptyState
          title={NOTIFICATION_CHANNEL_WORDS.noProviders}
          hint={NOTIFICATION_CHANNEL_WORDS.noProvidersHint}
        />
      ) : null}
      <ul className="flex flex-col gap-3" aria-label={NOTIFICATION_CHANNEL_WORDS.title}>
        {items.map((provider) => (
          <ChannelCard key={provider.id} provider={provider} />
        ))}
      </ul>
    </section>
  );
};
