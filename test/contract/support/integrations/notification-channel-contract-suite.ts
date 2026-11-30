/**
 * The **Notification channel** contract (TD-039 decision 1, BD-017: a type port + fake + contract
 * suite + setup guide) — what every `NotificationChannelPort` owes its caller, run against the fake
 * by `test/contract/integrations/notification-channel.contract.test.ts` and against each real
 * provider (`smtp`, `telegram`, `slack-dm`) by its own runner when S-31.2–S-31.4 ship them.
 *
 * The obligations:
 *
 * - its `ref` says `notification`, and its capabilities stay within the port's bound;
 * - `testConnection` answers the probe shape and never throws for a working channel;
 * - `send` delivers a message the port's schema accepts and answers a receipt;
 * - `send` **refuses** a subject with a line break (a header injection) and a body past the bound —
 *   `invalid_request`, never a truncation the caller cannot see (TD-039 decision 6);
 * - a recipient the provider refuses is `forbidden` (TD-039 decision 4: the address turns
 *   unreachable), never a silent success;
 * - a probe that answers `ok: false` carries **no credential** in its `detail` (`healthProbeSchema`'s
 *   obligation on every provider; the caller's redaction is the second layer, not the first).
 */
import {
  healthProbeSchema,
  NOTIFICATION_SUBJECT_MAX_CHARS,
  NOTIFICATION_TEXT_MAX_CHARS,
  type NotificationChannelPort,
  notificationReceiptSchema,
} from '@platform/application';
import { describe, expect, it } from 'vitest';
import { expectIntegrationError } from './shared.js';

export interface NotificationChannelContractContext {
  /** A working channel. */
  readonly port: NotificationChannelPort;
  /** A recipient `port` accepts. */
  readonly recipient: string;
  /** A recipient `port`'s provider refuses. */
  readonly unreachableRecipient: string;
  /** The same channel whose credential the provider refuses; its probe answers `ok: false`. */
  readonly refusedPort: NotificationChannelPort;
  /** The credential `refusedPort` was built with — which its probe's detail must not carry. */
  readonly credential: string;
}

export const runNotificationChannelContract = (suite: {
  readonly name: string;
  readonly create: () => Promise<NotificationChannelContractContext>;
}): void => {
  describe(`NotificationChannelPort contract — ${suite.name}`, () => {
    it('says it is a notification channel, within the port’s body bound', async () => {
      const { port } = await suite.create();
      expect(port.ref.type).toBe('notification');
      expect(port.capabilities().maxTextChars).toBeLessThanOrEqual(NOTIFICATION_TEXT_MAX_CHARS);
      expect(port.capabilities().maxTextChars).toBeGreaterThan(0);
    });

    it('answers its recipient scope: null, or the one refusal the port names (S-31.5)', async () => {
      const { port } = await suite.create();
      // Required on the port (fail closed): every channel says whether it may address people now.
      expect(typeof port.recipientScopeRefusal).toBe('function');
      expect([null, 'workspace_mismatch']).toContain(await port.recipientScopeRefusal());
    });

    it('answers its probe in the probe shape', async () => {
      const { port } = await suite.create();
      const probe = healthProbeSchema.parse(await port.testConnection());
      expect(probe.ok).toBe(true);
    });

    it('delivers a plain-text message and answers a receipt', async () => {
      const { port, recipient } = await suite.create();
      const receipt = await port.send({
        recipient,
        subject: 'Your task needs you',
        text: 'PROJ-1 is waiting for you.\nhttps://agentic.example.test/tasks/1',
      });
      expect(notificationReceiptSchema.safeParse(receipt).success).toBe(true);
    });

    it('refuses a subject that carries a line break, and the boundary control passes', async () => {
      const { port, recipient } = await suite.create();
      await expectIntegrationError(
        () => port.send({ recipient, subject: 'Hello\r\nBcc: someone@example.test', text: 'x' }),
        'invalid_request',
      );
      await expectIntegrationError(
        () =>
          port.send({
            recipient,
            subject: 'x'.repeat(NOTIFICATION_SUBJECT_MAX_CHARS + 1),
            text: 'x',
          }),
        'invalid_request',
      );
      // Both sides of the bound (checklist item 6): the longest subject is accepted — asserted,
      // so a replayed provider's answer is followed by an assertion (`http-replay.ts`).
      const receipt = await port.send({
        recipient,
        subject: 'x'.repeat(NOTIFICATION_SUBJECT_MAX_CHARS),
        text: 'x',
      });
      expect(notificationReceiptSchema.safeParse(receipt).success).toBe(true);
    });

    it('refuses a body past the port’s bound rather than cutting it unseen', async () => {
      const { port, recipient } = await suite.create();
      await expectIntegrationError(
        () =>
          port.send({ recipient, subject: 'x', text: 'x'.repeat(NOTIFICATION_TEXT_MAX_CHARS + 1) }),
        'invalid_request',
      );
    });

    it('answers forbidden for a recipient the provider refuses', async () => {
      const { port, unreachableRecipient } = await suite.create();
      await expectIntegrationError(
        () => port.send({ recipient: unreachableRecipient, subject: 'x', text: 'x' }),
        'forbidden',
      );
    });

    it('answers a refused credential with ok: false and no credential in the detail', async () => {
      const { refusedPort, credential } = await suite.create();
      const probe = healthProbeSchema.parse(await refusedPort.testConnection());
      expect(probe.ok).toBe(false);
      expect(probe.detail ?? '').not.toContain(credential);
      // The positive anchor: the detail is not empty, so the check above read something.
      expect((probe.detail ?? '').length).toBeGreaterThan(0);
    });
  });
};
