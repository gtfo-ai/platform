/**
 * The `telegram` notification provider's registration (TD-039 decisions 1 and 7, S-31.3) — a
 * channel an administrator configures once, never a binding.
 */
import type { ProviderRegistration } from '../../registry.js';
import { telegramConfigSchema, telegramSecretFields } from './config.js';
import { TELEGRAM_PROVIDER_ID, type TelegramFetch } from './http.js';
import { createTelegramProvider, type TelegramChannelPort } from './provider.js';

export interface TelegramRegistrationDeps {
  /** Defaults to `globalThis.fetch`; the contract suite and the e2e tier pass a double. */
  readonly fetch?: TelegramFetch;
}

/** The registration, typed so a caller that needs `getUpdates` gets the Telegram port back. */
export type TelegramProviderRegistration = Omit<ProviderRegistration<'notification'>, 'create'> & {
  readonly create: (
    input: Parameters<ProviderRegistration<'notification'>['create']>[0],
  ) => TelegramChannelPort;
};

export const createTelegramRegistration = (
  deps: TelegramRegistrationDeps = {},
): TelegramProviderRegistration => ({
  id: TELEGRAM_PROVIDER_ID,
  type: 'notification',
  displayName: 'Telegram',
  configSchema: telegramConfigSchema,
  secretFields: [...telegramSecretFields],
  setupGuidePath: 'packages/integrations/src/providers/telegram/setup-guide.md',
  agentTooling: null,
  create: (input) =>
    createTelegramProvider({
      integrationId: input.integrationId,
      config: telegramConfigSchema.parse({ ...(input.config as object), ...input.secrets }),
      // Standing rule 31: required in the type, and supplied by the path that runs in production.
      redactor: input.redactor,
      ...(deps.fetch === undefined ? {} : { fetchImpl: deps.fetch }),
    }),
});

export const telegramProviderRegistration: TelegramProviderRegistration =
  createTelegramRegistration();

export {
  TELEGRAM_BOT_TOKEN_PATTERN,
  TELEGRAM_BOT_USERNAME_PATTERN,
  type TelegramConfig,
  type TelegramConfigInput,
  telegramConfigSchema,
  telegramSecretFields,
} from './config.js';
export {
  createTelegramHttp,
  isUsableBotToken,
  TELEGRAM_MAX_RESPONSE_BYTES,
  TELEGRAM_PROVIDER_ID,
  TELEGRAM_UPDATES_LIMIT,
  type TelegramFetch,
  type TelegramRequestInit,
  telegramRetryAfterMs,
  telegramTokenRedactor,
} from './http.js';
export {
  createTelegramProvider,
  TELEGRAM_MAX_POLL_SECONDS,
  TELEGRAM_MAX_TEXT_CHARS,
  TELEGRAM_MESSAGE_MAX_CHARS,
  type TelegramChannelPort,
  type TelegramGetUpdatesInput,
  type TelegramProviderOptions,
  type TelegramUpdate,
} from './provider.js';
