/**
 * *Connect Telegram*'s pure half and its poller, over in-memory ports (S-31.3 acceptance items 3–5;
 * TD-039 decision 4). The Postgres half of the claim — expiry, single use, another person's token —
 * is `test/integration/server/telegram-link.integration.test.ts`; the two-process half is the
 * topology e2e.
 */
import { createHash } from 'node:crypto';
import type { Id } from '@platform/contracts';
import { fixedClock } from '@platform/domain';
import { describe, expect, it } from 'vitest';
import {
  createIntegrationActionExecutor,
  type IntegrationActionExecutor,
} from '../integrations/action-executor.js';
import { allowAnyIntegrationHost } from '../integrations/egress.js';
import { noSecretsRedactor } from '../integrations/redaction.js';
import { IntegrationError } from '../ports/integrations/common.js';
import { createMemoryAuditLog, createVirtualTimer } from '../testing/memory-integrations.js';
import {
  issueTelegramLinkToken,
  linkStartOf,
  startTelegramLinkPolling,
  TELEGRAM_LINK_TOKEN_PATTERN,
  TELEGRAM_LINK_TOKEN_TTL_MS,
  TELEGRAM_POLL_ACTION,
  type TelegramLinkChannel,
  type TelegramLinkClaim,
  type TelegramLinkUpdate,
  type TelegramPollScheduler,
  telegramDeepLink,
  telegramLinkTokenDigest,
} from './telegram-link.js';

const CHANNEL = '00000000-0000-4000-8000-0000000003c1' as Id;
const TOKEN = `${'A'.repeat(21)}_-${'z'.repeat(20)}`;

const privateStart = (updateId: number, text: string, chatId = 100000001): TelegramLinkUpdate => ({
  update_id: updateId,
  message: { chat: { id: chatId, type: 'private' }, text },
});

describe('the Connect Telegram token', () => {
  it('is 43 characters of base64url, stored as its SHA-256, valid 30 minutes', () => {
    const now = new Date('2026-11-30T10:00:00.000Z');
    const issued = issueTelegramLinkToken(now);
    expect(issued.token).toMatch(TELEGRAM_LINK_TOKEN_PATTERN);
    expect(issued.token).toHaveLength(43);
    expect(issued.tokenSha256).toBe(createHash('sha256').update(issued.token).digest('hex'));
    expect(issued.tokenSha256).not.toContain(issued.token);
    expect(issued.expiresAt.getTime() - now.getTime()).toBe(TELEGRAM_LINK_TOKEN_TTL_MS);
    expect(TELEGRAM_LINK_TOKEN_TTL_MS).toBe(30 * 60_000);
    // Two draws differ: the seam is the CSPRNG, not a constant.
    expect(issueTelegramLinkToken(now).token).not.toBe(issued.token);
  });

  it('draws 32 bytes, and refuses a seam that answers another length', () => {
    const asked: number[] = [];
    const issued = issueTelegramLinkToken(new Date(), (bytes) => {
      asked.push(bytes);
      return Buffer.alloc(bytes, 0xfb);
    });
    expect(asked).toEqual([32]);
    expect(issued.token).toMatch(TELEGRAM_LINK_TOKEN_PATTERN);
    expect(() => issueTelegramLinkToken(new Date(), () => Buffer.alloc(31))).toThrow(TypeError);
  });

  it('makes the deep link https://t.me/<bot>?start=<token>', () => {
    expect(telegramDeepLink('acme_example_bot', TOKEN)).toBe(
      `https://t.me/acme_example_bot?start=${TOKEN}`,
    );
  });
});

describe('what a /start links', () => {
  it('claims a private chat’s exact /start <token>, as the token’s digest only', () => {
    expect(linkStartOf(privateStart(1, `/start ${TOKEN}`))).toEqual({
      chatId: '100000001',
      tokenSha256: telegramLinkTokenDigest(TOKEN),
    });
  });

  it.each([
    [
      'a group chat',
      { update_id: 1, message: { chat: { id: -5, type: 'group' }, text: `/start ${TOKEN}` } },
    ],
    [
      'a supergroup',
      { update_id: 1, message: { chat: { id: -5, type: 'supergroup' }, text: `/start ${TOKEN}` } },
    ],
    [
      'a channel',
      { update_id: 1, message: { chat: { id: -5, type: 'channel' }, text: `/start ${TOKEN}` } },
    ],
    ['no message', { update_id: 1 }],
    ['no text', { update_id: 1, message: { chat: { id: 5, type: 'private' } } }],
    ['a bare /start', privateStart(1, '/start')],
    ['a token one character short', privateStart(1, `/start ${TOKEN.slice(1)}`)],
    ['a token one character long', privateStart(1, `/start ${TOKEN}x`)],
    ['a token with a character outside base64url', privateStart(1, `/start ${TOKEN.slice(1)}=`)],
    ['text around the command', privateStart(1, `hello /start ${TOKEN}`)],
    ['a second line', privateStart(1, `/start ${TOKEN}\nmore`)],
    ['another command', privateStart(1, `/help ${TOKEN}`)],
  ] as const)('links nothing for %s', (_what, update) => {
    expect(linkStartOf(update as TelegramLinkUpdate)).toBeNull();
  });
});

/** A scheduler whose timers fire only when the test says so. */
const manualScheduler = () => {
  const pending: { ms: number; run: () => void; cancelled: boolean }[] = [];
  const scheduler: TelegramPollScheduler = {
    after: (ms, run) => {
      const entry = { ms, run, cancelled: false };
      pending.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  };
  return { scheduler, pending };
};

const executorFor = (): {
  executor: IntegrationActionExecutor;
  audit: ReturnType<typeof createMemoryAuditLog>;
} => {
  const audit = createMemoryAuditLog();
  return {
    audit,
    executor: createIntegrationActionExecutor({
      egress: allowAnyIntegrationHost(),
      auditLog: audit,
      redactor: noSecretsRedactor(),
      timer: createVirtualTimer({ autoAdvance: true }),
      clock: fixedClock('2026-11-30T10:00:00.000Z'),
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 },
    }),
  };
};

interface Harness {
  readonly consumed: TelegramLinkClaim[];
  readonly asked: (number | null)[];
  readonly released: Id[];
  awaiting: boolean;
}

/** One channel whose `getUpdates` answers the given pages in turn, then stops awaiting a link. */
const pollerOver = (
  pages: readonly (readonly TelegramLinkUpdate[] | Error)[],
  options: {
    readonly lock?: boolean;
    readonly consume?: (claim: TelegramLinkClaim) => Promise<'linked' | 'no_token'>;
  } = {},
) => {
  const harness: Harness = { consumed: [], asked: [], released: [], awaiting: true };
  let page = 0;
  const channel: TelegramLinkChannel = {
    ref: { integrationId: CHANNEL, provider: 'telegram', type: 'notification', host: null },
    getUpdates: async ({ offset }) => {
      harness.asked.push(offset);
      const answer = pages[page];
      page += 1;
      if (page >= pages.length) {
        harness.awaiting = false;
      }
      if (answer instanceof Error) {
        throw answer;
      }
      return answer ?? [];
    },
  };
  const { scheduler, pending } = manualScheduler();
  const { executor, audit } = executorFor();
  const handle = startTelegramLinkPolling({
    store: {
      channelsAwaitingLink: async () => (harness.awaiting ? [CHANNEL] : []),
      awaitingLink: async () => harness.awaiting,
      consume: async (_channelId, claim) => {
        harness.consumed.push(claim);
        return options.consume === undefined ? 'linked' : options.consume(claim);
      },
    },
    lock: {
      tryAcquire: async (channelId) =>
        options.lock === false
          ? null
          : {
              lost: () => false,
              release: async () => {
                harness.released.push(channelId);
              },
            },
    },
    channelFor: async () => channel,
    executor,
    scheduler,
    failureBackoffMs: 1,
  });
  /** Ticks, then runs the backoff pauses the loop scheduled until it is done. */
  const drain = async (): Promise<void> => {
    await handle.tick();
    for (let round = 0; round < 50 && handle.polling().length > 0; round += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      for (const entry of pending.splice(0)) {
        if (!entry.cancelled && entry.ms === 1) {
          entry.run();
        }
      }
    }
  };
  return { handle, harness, audit, drain };
};

describe('the link poller', () => {
  it('moves the offset past every update, used or not, and links the private /start', async () => {
    const { handle, harness, audit, drain } = pollerOver([
      [
        { update_id: 10, message: { chat: { id: -5, type: 'group' }, text: `/start ${TOKEN}` } },
        privateStart(11, `/start ${TOKEN}`),
        { update_id: 12 },
      ],
      [privateStart(13, 'hello')],
    ]);
    await drain();
    expect(harness.asked).toEqual([null, 13]);
    expect(handle.offsetOf(CHANNEL)).toBe(14);
    expect(harness.consumed).toEqual([
      { chatId: '100000001', tokenSha256: telegramLinkTokenDigest(TOKEN) },
    ]);
    expect(harness.released).toEqual([CHANNEL]);
    // Each long poll is one audit row, carrying the offset and a count — never an update.
    const rows = audit.entriesFor(TELEGRAM_POLL_ACTION);
    expect(rows.map((row) => row.payload)).toEqual([{ offset: null }, { offset: 13 }]);
    expect(JSON.stringify(audit.entries)).not.toContain(TOKEN);
    await handle.stop();
  });

  it('does not move past an update whose link could not be recorded', async () => {
    let failures = 1;
    const { handle, harness, drain } = pollerOver(
      [
        [privateStart(20, `/start ${TOKEN}`), { update_id: 21 }],
        [privateStart(20, `/start ${TOKEN}`), { update_id: 21 }],
      ],
      {
        consume: async () => {
          if (failures > 0) {
            failures -= 1;
            throw new Error('database unavailable');
          }
          return 'linked';
        },
      },
    );
    await drain();
    // The first poll's update 20 failed: the second poll asks for 20 again, not 22.
    expect(harness.asked).toEqual([null, null]);
    expect(harness.consumed).toHaveLength(2);
    expect(handle.offsetOf(CHANNEL)).toBe(22);
    await handle.stop();
  });

  it('polls nothing when another process holds the channel’s lock', async () => {
    const { handle, harness, drain } = pollerOver([[privateStart(1, `/start ${TOKEN}`)]], {
      lock: false,
    });
    await drain();
    expect(harness.asked).toEqual([]);
    expect(harness.consumed).toEqual([]);
    await handle.stop();
  });

  it('polls nothing while no channel awaits a link', async () => {
    const { handle, harness, drain } = pollerOver([]);
    harness.awaiting = false;
    await drain();
    expect(harness.asked).toEqual([]);
    await handle.stop();
  });

  it('keeps polling after a failed poll, and keeps the offset it had', async () => {
    const { handle, harness, drain } = pollerOver([
      [{ update_id: 5 }],
      new IntegrationError('conflict', 'telegram', 'getUpdates answered 409'),
      [{ update_id: 6 }],
    ]);
    await drain();
    expect(harness.asked).toEqual([null, 6, 6]);
    expect(handle.offsetOf(CHANNEL)).toBe(7);
    await handle.stop();
  });

  it('aborts the long poll in flight when stopped', async () => {
    let aborted = false;
    const { scheduler } = manualScheduler();
    const { executor } = executorFor();
    let entered: () => void = () => undefined;
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const handle = startTelegramLinkPolling({
      store: {
        channelsAwaitingLink: async () => [CHANNEL],
        awaitingLink: async () => true,
        consume: async () => 'linked',
      },
      lock: { tryAcquire: async () => ({ lost: () => false, release: async () => undefined }) },
      channelFor: async () => ({
        ref: { integrationId: CHANNEL, provider: 'telegram', type: 'notification', host: null },
        getUpdates: ({ signal }) =>
          new Promise((_resolve, reject) => {
            entered();
            signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new IntegrationError('unavailable', 'telegram', 'getUpdates aborted'));
            });
          }),
      }),
      executor,
      scheduler,
    });
    await handle.tick();
    await inFlight;
    await handle.stop();
    expect(aborted).toBe(true);
    expect(handle.polling()).toEqual([]);
  });
});
