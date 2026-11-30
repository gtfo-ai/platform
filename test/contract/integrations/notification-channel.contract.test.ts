/**
 * The Notification channel contract against the in-memory fake (technical/10 contract tier,
 * TD-039 decision 1). S-31.2–S-31.4 add a runner per shipped provider against the same suite.
 *
 * Beside the suite, the fake's **harshest** divergence is asserted positively (checklist item 5):
 * a `failure: 'throw'` echoes the credential into the thrown error, which is what makes the
 * canary's failing *Send test* a test of the caller's redaction rather than of a polite fake.
 */
import { IntegrationError, noSecretsRedactor } from '@platform/application';
import { createFakeNotificationChannel } from '@platform/integrations';
import { describe, expect, it } from 'vitest';
import { runNotificationChannelContract } from '../support/integrations/notification-channel-contract-suite.js';

const INTEGRATION_ID = '00000000-0000-4000-8000-0000000003a1';
/** Obviously fake (BD-002), shaped past any provider's token pattern (standing rule 93). */
const CREDENTIAL = 'FAKE-contract-notification-password-0000';

const build = (failure?: 'throw' | 'answer') =>
  createFakeNotificationChannel({
    integrationId: INTEGRATION_ID as never,
    host: 'mail.example.test',
    password: CREDENTIAL,
    redactor: noSecretsRedactor(),
    unreachable: ['blocked@example.test'],
    ...(failure === undefined ? {} : { failure }),
  });

runNotificationChannelContract({
  name: 'in-memory fake',
  create: async () => ({
    port: build(),
    recipient: 'owner@example.test',
    unreachableRecipient: 'blocked@example.test',
    refusedPort: build('answer'),
    credential: CREDENTIAL,
  }),
});

describe('the fake notification channel’s declared divergences', () => {
  it('echoes the credential into a thrown failure (divergence 1), so a caller’s redaction is tested', async () => {
    const port = build('throw');
    let caught: unknown;
    try {
      await port.testConnection();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IntegrationError);
    expect((caught as Error).message).toContain(CREDENTIAL);
  });

  it('refuses an empty credential at construction (divergence 3)', () => {
    expect(() =>
      createFakeNotificationChannel({
        integrationId: INTEGRATION_ID as never,
        host: 'mail.example.test',
        password: '',
        redactor: noSecretsRedactor(),
      }),
    ).toThrow(IntegrationError);
  });

  it('keeps what it delivered, in order, with sequential ids (divergence 6)', async () => {
    const port = build();
    await port.send({ recipient: 'owner@example.test', subject: 'one', text: 'first' });
    await port.send({ recipient: 'owner@example.test', subject: 'two', text: 'second' });
    expect(port.delivered().map((message) => [message.message_id, message.subject])).toEqual([
      ['fake-1', 'one'],
      ['fake-2', 'two'],
    ]);
  });
});
