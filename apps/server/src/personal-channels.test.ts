/**
 * `createPersonalChannels` (S-31.5): the channel opened from its row and its sealed credentials,
 * built by its registration with the channel's own redactor — and `null`, never a throw, for every
 * channel the duty must record as `skipped: channel_unavailable`.
 */
import { randomUUID } from 'node:crypto';
import { exactSecretRedactor, type IntegrationActionExecutor } from '@platform/application';
import type { Id } from '@platform/contracts';
import { secrets as secretAdapters } from '@platform/infrastructure';
import { fakeNotificationRegistration } from '@platform/integrations';
import { describe, expect, it } from 'vitest';
import { createPersonalChannels } from './personal-channels.js';

const SECRET_KEY = 'not-a-real-app-secret-key-s315-channels-00000';
/** Obviously fake (BD-002), shaped past any provider's token pattern (standing rule 93). */
const PASSWORD = 'FAKE-s315-opener-password-000000000';
const SIGNING = 'FAKE-s315-opener-signing-key-0000000';
const CHANNEL = '00000000-0000-4000-8000-0000000031c1' as Id;

const sealed = (fields: Readonly<Record<string, string>>) => {
  const key = secretAdapters.deriveSecretKey(SECRET_KEY);
  return Object.entries(fields).map(([field, value]) => {
    const id = randomUUID();
    return {
      id,
      ciphertext: secretAdapters.sealSecret(key, secretAdapters.secretDocument(field, value), id),
    };
  });
};

const opener = (
  row: { provider: string; config: object; secret_ids: string[] } | null,
  secrets: readonly { id: string; ciphertext: Buffer }[],
) =>
  createPersonalChannels({
    pool: {
      query: (async (text: string) =>
        text.includes('from integrations')
          ? { rows: row === null ? [] : [row] }
          : { rows: secrets }) as never,
    },
    secretKey: SECRET_KEY,
    registrations: () => [fakeNotificationRegistration()],
    executor: {} as IntegrationActionExecutor,
    platformRedactor: exactSecretRedactor([]),
  });

describe('createPersonalChannels (S-31.5)', () => {
  it('builds a live channel from its sealed credentials, with a redactor that carries them', async () => {
    const secrets = sealed({ password: PASSWORD, signing_key: SIGNING });
    const opened = await opener(
      {
        provider: 'fake-notification',
        config: { host: 'mail.example.test' },
        secret_ids: secrets.map((secret) => secret.id),
      },
      secrets,
    ).open(CHANNEL);
    expect(opened?.provider).toBe('fake-notification');
    expect(opened?.channel.capabilities().recipientKind).toBe('email');
    expect(opened?.redactor.redactText(`the password is ${PASSWORD}`).value).not.toContain(
      PASSWORD,
    );
  });

  it('answers null for a channel that is gone or retired, of a provider it cannot build, or that does not parse', async () => {
    expect(await opener(null, []).open(CHANNEL)).toBeNull();
    const secrets = sealed({ password: PASSWORD, signing_key: SIGNING });
    expect(
      await opener(
        { provider: 'carrier-pigeon', config: {}, secret_ids: secrets.map((s) => s.id) },
        secrets,
      ).open(CHANNEL),
    ).toBeNull();
    // One credential missing: the strict parse refuses, and nothing is built.
    const half = sealed({ password: PASSWORD });
    expect(
      await opener(
        {
          provider: 'fake-notification',
          config: { host: 'mail.example.test' },
          secret_ids: half.map((s) => s.id),
        },
        half,
      ).open(CHANNEL),
    ).toBeNull();
    // A row sealed under another key reads as absent, never as an error.
    const foreign = [{ id: randomUUID(), ciphertext: Buffer.from('not a sealed document') }];
    expect(
      await opener(
        {
          provider: 'fake-notification',
          config: { host: 'mail.example.test' },
          secret_ids: foreign.map((s) => s.id),
        },
        foreign,
      ).open(CHANNEL),
    ).toBeNull();
  });
});
