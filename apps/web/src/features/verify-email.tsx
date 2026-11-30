/**
 * *Verify your email* — under Settings → Session, the signed-in person proves the address personal
 * email goes to (TD-039 decision 4, S-31.2).
 *
 * Email reaches a person only when their address is verified, because an invitee types their own
 * address and nobody checked it. The button asks the server (`POST /api/me/email-verification`) to
 * send Better Auth's verification link to the person's **own** address over the organisation's
 * email channel; opening the link verifies it and brings the browser back here. The state is read
 * off the session (`emailVerified`), which Better Auth reads from the `users` row on every read.
 *
 * Every refusal says what happened, why and what to do next through the server's code (no channel
 * set up — an administrator's step; too many asks — when; the server refused — Send test), and the
 * address is shown as text (BD-022).
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { queryKeys } from '../api/keys.js';
import { useSession } from '../app/queries.js';
import { useServices } from '../app/services.js';
import { Flash } from '../ui/flash.js';
import { Badge, Button, Card, ErrorNotice } from '../ui/kit.js';
import { UntrustedText } from '../ui/untrusted.js';

export const VERIFY_EMAIL_WORDS = {
  title: 'Your email',
  verified: 'Verified',
  unverified: 'Not verified',
  verifiedBody: 'Agentic can email you here when your own work needs you.',
  unverifiedBody:
    'Agentic sends no email to an address nobody has confirmed. Ask for a link, then open it from your inbox within an hour.',
  send: 'Verify your email',
  sending: 'Sending…',
  sendAgain: 'Send another link',
  failed: 'No link was sent',
  sentTitle: 'Check your inbox',
  sent: (email: string) =>
    `A link is on its way to ${email}. Open it within an hour to verify the address; this page shows it verified after that.`,
} as const;

export const VerifyEmail = (): ReactElement | null => {
  const { endpoints } = useServices();
  const queryClient = useQueryClient();
  const user = useSession().data?.user;
  const request = useMutation({
    mutationFn: () => endpoints.requestEmailVerification(),
    onSettled: async () => {
      // A refusal of an address that is already verified means the session is stale.
      await queryClient.invalidateQueries({ queryKey: [...queryKeys.session] });
    },
  });
  if (user === undefined) {
    return null;
  }
  const verified = user.emailVerified === true;
  return (
    <section aria-label={VERIFY_EMAIL_WORDS.title}>
      <Card className="flex flex-col gap-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">{VERIFY_EMAIL_WORDS.title}</span>
          <span className="text-fg-muted">
            <UntrustedText value={user.email} />
          </span>
          <Badge tone={verified ? 'success' : 'warning'}>
            {verified ? VERIFY_EMAIL_WORDS.verified : VERIFY_EMAIL_WORDS.unverified}
          </Badge>
        </div>
        <p className="text-fg-muted">
          {verified ? VERIFY_EMAIL_WORDS.verifiedBody : VERIFY_EMAIL_WORDS.unverifiedBody}
        </p>
        {verified ? null : (
          <div>
            <Button
              type="button"
              disabled={request.isPending}
              onClick={() => {
                request.mutate();
              }}
            >
              {request.isPending
                ? VERIFY_EMAIL_WORDS.sending
                : request.isSuccess
                  ? VERIFY_EMAIL_WORDS.sendAgain
                  : VERIFY_EMAIL_WORDS.send}
            </Button>
          </div>
        )}
        {request.isSuccess ? (
          <Flash tone="success" live="status" title={VERIFY_EMAIL_WORDS.sentTitle}>
            <p>
              <UntrustedText value={VERIFY_EMAIL_WORDS.sent(request.data.email)} />
            </p>
          </Flash>
        ) : null}
        {request.isError ? (
          <ErrorNotice title={VERIFY_EMAIL_WORDS.failed} error={request.error} />
        ) : null}
      </Card>
    </section>
  );
};
