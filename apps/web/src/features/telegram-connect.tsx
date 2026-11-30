/**
 * *Connect Telegram* (BD-036, TD-039 decision 4, S-31.3) — a person links their own private chat
 * with the organisation's bot, so their own work can reach them there.
 *
 * Shown only when the organisation has a Telegram channel (`GET /api/me/notification-addresses`
 * lists it). The state is said as what, why and what next:
 *
 *  - **not linked** — *Connect Telegram* answers a one-time link (`POST …/telegram`), shown once:
 *    the server keeps only its SHA-256, so it lives in this component's state; a reload shows that
 *    a link is waiting without it. The page re-reads every 3 s while it waits.
 *  - **linked** — since when; *Connect again* replaces the chat (another phone, another account).
 *  - **unreachable** — Telegram refused the last message, most likely because the person blocked the
 *    bot; unblock it and connect again.
 *
 * The link is a URL the server built, still rendered through `ExternalLink` (`safeHref`), as every
 * URL in this application is; the bot's name is shown as text.
 */
import type { MyNotificationAddress, TelegramLinkIssued } from '@platform/contracts';
import { type ReactElement, useState } from 'react';
import { useConnectTelegram, useMyNotificationAddresses } from '../app/queries.js';
import { Flash } from '../ui/flash.js';
import { Button, Card, ErrorNotice, formatDateTime } from '../ui/kit.js';
import { ExternalLink, UntrustedText } from '../ui/untrusted.js';

export const TELEGRAM_CONNECT_WORDS = {
  title: 'Telegram',
  why: 'Be told in a private chat with the organisation’s bot when your own task needs you — an escalation, a question, an approval, QA waiting.',
  notLinked: 'Not connected.',
  linked: (since: string) => `Connected since ${since}.`,
  unreachable:
    'Telegram refused the last message, so nothing reaches you there. You may have blocked the bot or deleted the chat: unblock it in Telegram, then connect again.',
  connect: 'Connect Telegram',
  connectAgain: 'Connect again',
  connecting: 'Making a link…',
  open: 'Open Telegram',
  instruction:
    'Open the link and press Start in the chat with the bot. It links this account within a few seconds.',
  pending: (until: string) =>
    `Waiting for you to press Start in Telegram — the link works until ${until}, once.`,
  shownOnce: 'The link is shown only now. If you lose it, connect again for a new one.',
  refused: 'Telegram could not be connected.',
  botLabel: 'Bot',
} as const;

const WORDS = TELEGRAM_CONNECT_WORDS;

const TelegramChannel = ({ item }: { readonly item: MyNotificationAddress }): ReactElement => {
  const [issued, setIssued] = useState<TelegramLinkIssued | null>(null);
  const connect = useConnectTelegram((answer) => {
    setIssued(answer);
  });
  const linked = item.state === 'linked';
  const waiting = item.pending_until !== null && !linked;

  return (
    <Card className="flex flex-col gap-3 text-sm" header={WORDS.title}>
      <p className="text-fg-muted">{WORDS.why}</p>
      {item.bot_username === null ? null : (
        <p>
          {WORDS.botLabel}: <UntrustedText value={`@${item.bot_username}`} />
        </p>
      )}
      {item.state === 'unreachable' ? (
        <Flash tone="warning" live="status">
          {WORDS.unreachable}
        </Flash>
      ) : null}
      {item.state === 'not_linked' ? <p role="status">{WORDS.notLinked}</p> : null}
      {linked && item.updated_at !== null ? (
        <p role="status">{WORDS.linked(formatDateTime(item.updated_at))}</p>
      ) : null}

      {issued !== null && !linked ? (
        <div className="flex flex-col gap-1">
          <ExternalLink url={issued.url} label={WORDS.open} className="font-medium underline" />
          <p>{WORDS.instruction}</p>
          <p className="text-xs text-fg-muted">{WORDS.shownOnce}</p>
        </div>
      ) : null}
      {waiting && item.pending_until !== null ? (
        <p role="status" className="text-fg-muted">
          {WORDS.pending(formatDateTime(item.pending_until))}
        </p>
      ) : null}

      <div>
        <Button
          // Never the page's amber primary: *Your accounts* keeps that for the account link.
          tone="default"
          disabled={connect.isPending}
          onClick={() => {
            setIssued(null);
            connect.mutate();
          }}
        >
          {connect.isPending
            ? WORDS.connecting
            : item.state === 'not_linked'
              ? WORDS.connect
              : WORDS.connectAgain}
        </Button>
      </div>
      {connect.isError ? <ErrorNotice title={WORDS.refused} error={connect.error} /> : null}
    </Card>
  );
};

/** One card per channel that needs a link; nothing when the organisation has none. */
export const TelegramConnect = (): ReactElement | null => {
  const addresses = useMyNotificationAddresses();
  const items = addresses.data?.items ?? [];
  if (addresses.isError) {
    return (
      <ErrorNotice title="Your Telegram connection could not be read." error={addresses.error} />
    );
  }
  if (items.length === 0) {
    return null;
  }
  return (
    <>
      {items.map((item) => (
        <TelegramChannel key={item.channel_id} item={item} />
      ))}
    </>
  );
};
