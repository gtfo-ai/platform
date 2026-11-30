/**
 * The storage half of personal notification channels — the write-only credential door (BD-036
 * decision 3, TD-039 decisions 1–2, S-31.1).
 *
 * A channel is an `integrations` row of type `notification`, `name` = its provider id, so the
 * table's `unique (org_id, type, name)` allows one per provider. Its credentials are sealed into
 * `secrets` by the envelope every other credential uses (`secrets/envelope.ts`); **only the input
 * differs**: the value arrives in the request ({@link requestSecretSource}) instead of being read
 * from the process environment (`environmentSecretSource`). The create is `createIntegration`
 * itself, with that source; the retire is `retireIntegration`. What is new here is the change — one
 * transaction for a configuration and a credential together, so a request that carries both never
 * half-applies — and the reads, which answer whether each field is **set** and since when, never a
 * value.
 *
 * ## What a credential never reaches (TD-039 decision 2)
 *
 * The value is sealed and dropped: it is not in an error message (a missing field is named by its
 * field), not in `human_actions` (`secret_fields_set` names fields), not in `command_idempotency`
 * (the digest is over the keyed HMAC, `keyedSecretValues`), not in `integrations.config`
 * (`assertNoCredentialInConfig`) and not in any read (`secretStatesOf` opens a row only to learn its
 * field and when it was sealed, and discards the plaintext). The canary that proves it is
 * `test/integration/server/notification-channel-canary.integration.test.ts`.
 */
import type { IntegrationEgressPolicy } from '@platform/application';
import type { Id, IsoDateTime, JsonObject, NotificationChannel } from '@platform/contracts';
import { db as dbAdapters, secrets as secretAdapters } from '@platform/infrastructure';
import type { ProviderCatalogueEntry } from '@platform/integrations';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { HttpError } from '../errors.js';
import type { Database } from './identity-queries.js';
import { healthOf } from './integration-queries.js';
import {
  assertConfigParses,
  assertHostIsDeclared,
  assertNoCredentialInConfig,
  assertNotRetired,
  type HumanActionInput,
  insertHumanAction,
  MissingSecretError,
  type SecretSource,
} from './onboarding-queries.js';

const { commandIdempotency, integrations, secrets, userIdentities } = dbAdapters.schema;

/**
 * The pasted values as a {@link SecretSource}, **keyed by credential field** (TD-020's 2026-11-30
 * amendment): `createIntegration` is called with `secretRefs = {field: field}`, so the "name" it
 * reads is the field, and a refusal it raises names the field — never the value, which a source
 * keyed by value would have put into `MissingSecretError`'s text.
 */
export const requestSecretSource = (values: Readonly<Record<string, string>>): SecretSource => ({
  read: async (field: string) => {
    const value = Object.hasOwn(values, field) ? values[field] : undefined;
    if (value === undefined || value.length === 0) {
      throw new MissingSecretError(`no value was given for the credential field "${field}"`);
    }
    return value;
  },
});

/** One channel row, as this module reads it. */
export interface NotificationChannelRow {
  readonly id: string;
  readonly provider: string;
  readonly config: JsonObject;
  readonly health: JsonObject;
  readonly secretIds: readonly string[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly retiredAt: Date | null;
}

const columns = {
  id: integrations.id,
  provider: integrations.provider,
  config: integrations.config,
  health: integrations.health,
  secretIds: integrations.secretIds,
  createdAt: integrations.createdAt,
  updatedAt: integrations.updatedAt,
  retiredAt: integrations.retiredAt,
} as const;

/** Every channel, retired ones included (a retired channel still holds its provider's name). */
export const listNotificationChannelRows = async (
  database: Database,
): Promise<NotificationChannelRow[]> =>
  database
    .select(columns)
    .from(integrations)
    .where(eq(integrations.type, 'notification'))
    .orderBy(asc(integrations.provider));

/** The channel with this id — `undefined` for no row **and** for a row of any other type. */
export const findNotificationChannelRow = async (
  database: Database,
  channelId: string,
): Promise<NotificationChannelRow | undefined> => {
  const rows = await database
    .select(columns)
    .from(integrations)
    .where(and(eq(integrations.id, channelId), eq(integrations.type, 'notification')))
    .limit(1);
  return rows[0];
};

/** The field a sealed row holds and its plaintext, or `null` when it cannot be opened. */
const openRow = (
  key: secretAdapters.SecretKey,
  secretId: string,
  ciphertext: Buffer,
): { readonly field: string; readonly value: string } | null => {
  try {
    return secretAdapters.secretDocumentSchema.parse(
      JSON.parse(secretAdapters.openSecret(key, ciphertext, secretId)),
    );
  } catch {
    // Never the error's text: it is about a credential row. The row reads as not set.
    return null;
  }
};

const sealedRows = async (
  database: Pick<Database, 'select'>,
  secretIds: readonly string[],
): Promise<{ readonly id: string; readonly ciphertext: Buffer; readonly createdAt: Date }[]> =>
  secretIds.length === 0
    ? []
    : database
        .select({ id: secrets.id, ciphertext: secrets.ciphertext, createdAt: secrets.createdAt })
        .from(secrets)
        .where(inArray(secrets.id, [...secretIds]));

/**
 * `{set, updated_at}` per declared credential field (TD-039 decision 2, "Reads") — the only thing
 * a read says about a credential. The field lives inside the sealed document, so each row is opened
 * and its plaintext dropped on the spot; a row that cannot be opened (sealed under another key)
 * reads as **not set**, which is what it is to every load, and a GET never fails on one.
 */
export const secretStatesOf = async (
  database: Database,
  key: secretAdapters.SecretKey,
  row: Pick<NotificationChannelRow, 'secretIds'>,
  declared: readonly string[],
): Promise<NotificationChannel['secrets']> => {
  const sealedAt = new Map<string, Date>();
  for (const secret of await sealedRows(database, row.secretIds)) {
    const opened = openRow(key, secret.id, secret.ciphertext);
    if (opened !== null) {
      sealedAt.set(opened.field, secret.createdAt);
    }
  }
  return Object.fromEntries(
    declared.map((field) => {
      const at = sealedAt.get(field);
      return [
        field,
        {
          set: at !== undefined,
          updated_at: at === undefined ? null : (at.toISOString() as IsoDateTime),
        },
      ];
    }),
  );
};

/** The channel's credentials, opened — for the one caller that builds its adapter (*Send test*). */
export const openChannelSecrets = async (
  database: Database,
  key: secretAdapters.SecretKey,
  row: Pick<NotificationChannelRow, 'secretIds'>,
): Promise<Readonly<Record<string, string>>> => {
  const opened: Record<string, string> = {};
  for (const secret of await sealedRows(database, row.secretIds)) {
    const document = openRow(key, secret.id, secret.ciphertext);
    if (document !== null) {
      opened[document.field] = document.value;
    }
  }
  return opened;
};

/** The wire shape of one channel: non-secret configuration and `{set, updated_at}` per field. */
export const toNotificationChannel = (
  row: NotificationChannelRow,
  states: NotificationChannel['secrets'],
): NotificationChannel => ({
  id: row.id as Id,
  provider: row.provider,
  config: row.config,
  secrets: states,
  health: healthOf({ ...row, type: 'notification', name: row.provider }),
  created_at: row.createdAt.toISOString() as IsoDateTime,
  updated_at: row.updatedAt.toISOString() as IsoDateTime,
  retired_at: row.retiredAt === null ? null : (row.retiredAt.toISOString() as IsoDateTime),
});

/** Refuses a credential field the provider does not declare, by name. */
export const assertDeclaredSecretFields = (
  provider: ProviderCatalogueEntry,
  fields: readonly string[],
): void => {
  const declared = new Set(provider.secretFields);
  const unknown = fields.filter((field) => !declared.has(field));
  if (unknown.length > 0) {
    throw new HttpError(
      400,
      'invalid_request',
      `provider "${provider.id}" declares no credential field named ${unknown.join(', ')}; it declares ${[...declared].join(', ') || 'none'}`,
    );
  }
};

export type UpdateNotificationChannelResult =
  | { readonly status: 'not_found' }
  /** This caller's key already performed this change: nothing was sealed or written. */
  | { readonly status: 'replayed' }
  | {
      readonly status: 'updated';
      readonly sealedFields: readonly string[];
      readonly destroyedSecrets: number;
    };

/**
 * `PATCH /api/org/notification-channels/:id` — a configuration change and a credential replacement
 * in **one transaction** under the row's lock (TD-039 decision 2, "Edit and rotation").
 *
 * - `set`/`remove` change the configuration; the merged document goes through every check the
 *   create makes (no credential in `config`, every host declared, the provider's schema).
 * - A credential field in `values` **replaces** that field's sealed row: the new row is inserted
 *   and the old one deleted in this transaction, so a rotated password leaves the database. A field
 *   not named keeps its row (omit = keep). A row that cannot be opened is deleted too when anything
 *   is sealed — it fails every load already.
 * - `health` is reset when anything changed: the stored verdict was about the old channel.
 * - The `Idempotency-Key`, when sent, is claimed **with the effect** (`routes/idempotency.ts`): a
 *   second request under it blocks on this one's uncommitted claim and answers `replayed`.
 *
 * The values are sealed **before** the transaction opens (CPU only, but nothing is held across it).
 */
export const updateNotificationChannel = async (
  database: Database,
  input: {
    readonly channelId: string;
    readonly provider: ProviderCatalogueEntry;
    readonly set: JsonObject;
    readonly remove: readonly string[];
    readonly values: Readonly<Record<string, string>>;
    readonly egress: IntegrationEgressPolicy;
    readonly secretKey: secretAdapters.SecretKey;
    readonly newId: () => string;
    readonly idempotency: { readonly key: string; readonly digest: string } | null;
    readonly audit: HumanActionInput;
  },
): Promise<UpdateNotificationChannelResult> => {
  const fields = Object.keys(input.values).sort();
  assertDeclaredSecretFields(input.provider, fields);
  const sealed = fields.map((field) => {
    const secretId = input.newId();
    return {
      id: secretId,
      ciphertext: secretAdapters.sealSecret(
        input.secretKey,
        secretAdapters.secretDocument(field, input.values[field] as string),
        secretId,
      ),
    };
  });

  return database.transaction(async (tx) => {
    const rows = await tx
      .select({
        config: integrations.config,
        secretIds: integrations.secretIds,
        retiredAt: integrations.retiredAt,
      })
      .from(integrations)
      .where(and(eq(integrations.id, input.channelId), eq(integrations.type, 'notification')))
      .for('update');
    const row = rows[0];
    if (row === undefined) {
      return { status: 'not_found' } as const;
    }
    assertNotRetired(input.channelId, row.retiredAt);

    const merged: Record<string, JsonObject[string]> = { ...row.config, ...input.set };
    for (const key of input.remove) {
      delete merged[key];
    }
    const config = merged as JsonObject;
    assertNoCredentialInConfig(config, input.provider);
    assertHostIsDeclared(
      { ...input.provider.configDefaults, ...config },
      input.egress,
      input.provider,
    );
    assertConfigParses(config, input.provider);

    if (input.idempotency !== null) {
      const claimed = await tx
        .insert(commandIdempotency)
        .values({
          userId: input.audit.userId,
          action: input.audit.action,
          idempotencyKey: input.idempotency.key,
          bodyDigest: input.idempotency.digest,
        })
        .onConflictDoNothing()
        .returning({ claimedAt: commandIdempotency.claimedAt });
      if (claimed[0] === undefined) {
        return { status: 'replayed' } as const;
      }
    }

    const replaced: string[] = [];
    if (fields.length > 0) {
      const named = new Set(fields);
      for (const secret of await sealedRows(tx, row.secretIds)) {
        const opened = openRow(input.secretKey, secret.id, secret.ciphertext);
        if (opened === null || named.has(opened.field)) {
          replaced.push(secret.id);
        }
      }
      for (const secret of sealed) {
        await tx
          .insert(secrets)
          .values({ id: secret.id, ciphertext: secret.ciphertext, keyId: input.secretKey.keyId });
      }
      if (replaced.length > 0) {
        await tx.delete(secrets).where(inArray(secrets.id, replaced));
      }
    }
    const secretIds = row.secretIds
      .filter((id) => !replaced.includes(id))
      .concat(sealed.map((secret) => secret.id));
    await tx
      .update(integrations)
      .set({ config, secretIds, health: {}, updatedAt: sql`now()` })
      .where(eq(integrations.id, input.channelId));
    await insertHumanAction(tx, {
      ...input.audit,
      params: {
        ...input.audit.params,
        // Field names, never values (TD-039 decision 2, "`human_actions`").
        secret_fields_set: fields,
        destroyed_secrets: replaced.length,
        ...(input.idempotency === null
          ? {}
          : { idempotency_key: input.idempotency.key, body_digest: input.idempotency.digest }),
      },
    });
    return { status: 'updated', sealedFields: fields, destroyedSecrets: replaced.length } as const;
  });
};

/**
 * Refuses a write that names a config key only the server writes (S-31.4: `slack-dm`'s `team_id`,
 * the save check's answer) — in `config` or in `remove`. A person's value there would decide which
 * workspace a Slack id is trusted in.
 */
export const assertNoServerOwnedFields = (
  provider: ProviderCatalogueEntry,
  keys: readonly string[],
): void => {
  const named = keys.filter((key) => provider.serverOwnedFields.includes(key)).sort();
  if (named.length > 0) {
    throw new HttpError(
      400,
      'notification_config_server_owned',
      `${named.join(', ')} ${named.length === 1 ? 'is' : 'are'} written by the server when the channel is saved and cannot be set; leave ${named.length === 1 ? 'it' : 'them'} out`,
      named.map((path) => ({ path, message: 'written by the server' })),
    );
  }
};

/**
 * Writes the save check's answer — the provider's **server-owned** config keys and nothing else —
 * into a live channel's `config` (S-31.4). The third writer of the column in this file's census
 * (`integration-config-writers.test.ts`): it runs the create's credential and schema checks over the
 * merged document, and no host check because it adds no URL (a server-owned key is never one; the
 * provider's own schema refuses anything else). No `human_actions` row: the save that ran the check
 * wrote one. `false` when the channel was retired or removed meanwhile.
 */
export const writeServerOwnedConfig = async (
  database: Database,
  input: {
    readonly channelId: string;
    readonly provider: ProviderCatalogueEntry;
    readonly fields: JsonObject;
  },
): Promise<boolean> => {
  const foreign = Object.keys(input.fields).filter(
    (key) => !input.provider.serverOwnedFields.includes(key),
  );
  if (foreign.length > 0) {
    throw new Error(
      `the ${input.provider.id} save check answered keys it does not own: ${foreign.join(', ')}`,
    );
  }
  return database.transaction(async (tx) => {
    const rows = await tx
      .select({ config: integrations.config })
      .from(integrations)
      .where(
        and(
          eq(integrations.id, input.channelId),
          eq(integrations.type, 'notification'),
          isNull(integrations.retiredAt),
        ),
      )
      .for('update');
    const row = rows[0];
    if (row === undefined) {
      return false;
    }
    const config = { ...row.config, ...input.fields } as JsonObject;
    assertNoCredentialInConfig(config, input.provider);
    assertConfigParses(config, input.provider);
    await tx
      .update(integrations)
      .set({ config, updatedAt: sql`now()` })
      .where(eq(integrations.id, input.channelId));
    return true;
  });
};

/** One live Slack chat account, as the `slack-dm` save check reads it. */
export interface SlackChatAccountRow {
  readonly id: string;
  readonly config: JsonObject;
  readonly secretIds: readonly string[];
}

/**
 * Every **live** Slack chat account of the organisation (`type = 'communication'`, `provider =
 * 'slack'`, not retired) — what a `slack-dm` channel's workspace is compared with (TD-039
 * decision 4).
 */
export const listLiveSlackChatAccounts = async (
  database: Database,
): Promise<SlackChatAccountRow[]> =>
  database
    .select({ id: integrations.id, config: integrations.config, secretIds: integrations.secretIds })
    .from(integrations)
    .where(
      and(
        eq(integrations.type, 'communication'),
        eq(integrations.provider, 'slack'),
        isNull(integrations.retiredAt),
      ),
    )
    .orderBy(asc(integrations.id));

/** A person's linked accounts of one provider — the `slack-dm` recipient's candidates. */
export const linkedIdentitiesOf = async (
  database: Database,
  userId: string,
  provider: string,
): Promise<
  {
    readonly provider: string;
    readonly externalId: string;
    readonly kind: 'person' | 'machine';
    readonly createdAt: string;
  }[]
> => {
  const rows = await database
    .select({
      provider: userIdentities.provider,
      externalId: userIdentities.externalId,
      kind: userIdentities.kind,
      createdAt: userIdentities.createdAt,
    })
    .from(userIdentities)
    .where(and(eq(userIdentities.userId, userId), eq(userIdentities.provider, provider)));
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
};
