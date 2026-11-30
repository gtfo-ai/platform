/**
 * The verification email's words (S-31.2, TD-039 decision 6): platform text, plain, one link — the
 * one Better Auth built — and a subject the port's schema accepts. The send itself, through the
 * channel and the executor, is `test/integration/server/email-verification.integration.test.ts`.
 */
import { notificationMessageSchema } from '@platform/application';
import { describe, expect, it } from 'vitest';
import { EmailChannelNotConfiguredError, verificationEmailText } from './notification-email.js';

const URL_ =
  'https://agentic.example.test/api/auth/verify-email?token=FAKE.jwt.token&callbackURL=%2Fsettings%2Fsession';

describe('verificationEmailText', () => {
  it('carries the link and names the instance, and nothing a port would refuse', () => {
    const words = verificationEmailText({ url: URL_, instance: 'agentic.example.test' });
    expect(words.text).toContain(URL_);
    expect(words.text).toContain('agentic.example.test');
    expect(words.text.match(/https?:\/\//g)).toHaveLength(1);
    expect(
      notificationMessageSchema.safeParse({
        recipient: 'person@example.test',
        subject: words.subject,
        text: words.text,
      }).success,
    ).toBe(true);
  });
});

describe('EmailChannelNotConfiguredError', () => {
  it('says what is missing and who sets it up', () => {
    const error = new EmailChannelNotConfiguredError();
    expect(error.message).toContain('no email channel is set up');
    expect(error.message).toContain('Settings → Notification channels');
  });
});
