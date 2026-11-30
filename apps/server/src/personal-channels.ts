/**
 * **Opening a personal notification channel for one call** (TD-039 decisions 1–2, S-31.5): the
 * `integrations` row of type `notification`, its sealed credentials opened with `APP_SECRET_KEY`,
 * the provider's registration, the strict config parse, and the adapter built with a redactor that
 * carries the channel's own credentials over the platform's patterns.
 *
 * Used by the `notify_personal` duty and a person's own *Send test*, both outside every
 * transaction; the administrator's *Send test* (`routes/notification-channels.ts`) does the same
 * steps with its own refusals as HTTP answers. Nothing here logs or returns a credential: a
 * configuration that does not parse is named by its paths only, and an unopenable sealed row reads
 * as absent, exactly as the channel routes read it.
 *
 * `open` answers `null` — the duty records `skipped: channel_unavailable` — for a channel that is
 * gone, retired, of a provider this build cannot build, or whose stored document does not parse.
 */
import {
  bindingSecretRedactor,
  composeSecretRedactors,
  type IntegrationActionExecutor,
  type Logger,
  type OpenedPersonalChannel,
  type PersonalChannels,
  type SecretRedactor,
} from '@platform/application';
import type { Id, JsonObject } from '@platform/contracts';
import { secrets as secretAdapters } from '@platform/infrastructure';
import type { ProviderRegistration } from '@platform/integrations';
import type pg from 'pg';

export interface PersonalChannelsOptions {
  readonly pool: Pick<pg.Pool, 'query'>;
  /** `APP_SECRET_KEY`. */
  readonly secretKey: string;
  /** The notification registrations this process can build, read at call time. */
  readonly registrations: () => readonly ProviderRegistration<'notification'>[];
  readonly executor: IntegrationActionExecutor;
  /** TD-012 step 2 (and the run credentials), composed under the channel's own exact redactor. */
  readonly platformRedactor: SecretRedactor;
  readonly logger?: Logger;
}

export const createPersonalChannels = (options: PersonalChannelsOptions): PersonalChannels => {
  const key = secretAdapters.deriveSecretKey(options.secretKey);
  return {
    executor: options.executor,
    open: async (channelId: Id): Promise<OpenedPersonalChannel | null> => {
      const { rows } = await options.pool.query<{
        provider: string;
        config: JsonObject;
        secret_ids: string[];
      }>(
        `select provider, config, secret_ids from integrations
          where id = $1 and type = 'notification' and retired_at is null`,
        [channelId],
      );
      const row = rows[0];
      if (row === undefined) {
        return null;
      }
      const registration = options
        .registrations()
        .find((candidate) => candidate.id === row.provider);
      if (registration === undefined) {
        options.logger?.warn(
          { channel_id: channelId, provider: row.provider },
          'a personal notification channel names a provider this build cannot build',
        );
        return null;
      }
      const values: Record<string, string> = {};
      if (row.secret_ids.length > 0) {
        const sealed = await options.pool.query<{ id: string; ciphertext: Buffer }>(
          'select id, ciphertext from secrets where id = any($1::uuid[])',
          [row.secret_ids],
        );
        for (const secret of sealed.rows) {
          try {
            const document = secretAdapters.secretDocumentSchema.parse(
              JSON.parse(secretAdapters.openSecret(key, secret.ciphertext, secret.id)),
            );
            values[document.field] = document.value;
          } catch {
            // Never the error's text: it is about a credential row. The field reads as absent.
          }
        }
      }
      const redactor = composeSecretRedactors(
        bindingSecretRedactor(
          Object.entries(values).map(([field, value]) => ({
            name: `${row.provider}:${channelId}:${field}`,
            value,
          })),
        ),
        options.platformRedactor,
      );
      const parsed = registration.configSchema.safeParse({ ...row.config, ...values });
      if (!parsed.success) {
        options.logger?.warn(
          {
            channel_id: channelId,
            provider: row.provider,
            // Paths only: the merged document holds the credential.
            paths: parsed.error.issues.map((issue) => issue.path.join('.') || '(root)'),
          },
          'a personal notification channel’s stored configuration does not parse; change it under Settings, Notification channels',
        );
        return null;
      }
      const channel = registration.create({
        integrationId: channelId,
        config: parsed.data,
        secrets: values,
        redactor,
      });
      return { channel, redactor, provider: row.provider };
    },
  };
};
