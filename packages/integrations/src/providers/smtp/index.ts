/**
 * The `smtp` notification provider's registration (BD-017: "a new provider is one module plus
 * registration"; TD-039 decisions 1, 3 and 7; S-31.2).
 *
 * A `notification` provider: an organisation's channel, configured by an administrator who pastes
 * the password once (`/api/org/notification-channels`), never bound to a project, and served by no
 * integration screen (`shippedIntegrationProviders()` leaves it out).
 *
 * `derivedEgressUrls` names the host as `https://<host>` — the spelling the executor's call-time
 * check uses for every ref (`IntegrationActionExecutor` asks the policy about `https://${host}`) —
 * because `host` is a bare name the write-time URL sweep would otherwise not see, so the save is
 * refused `403 integration_host_not_permitted` exactly when the send would be.
 */
import type { ProviderRegistration } from '../../registry.js';
import { SMTP_PROVIDER_ID, smtpConfigSchema, smtpHostSchema, smtpSecretFields } from './config.js';
import { createSmtpChannel } from './provider.js';

export const smtpProviderRegistration: ProviderRegistration<'notification'> = {
  id: SMTP_PROVIDER_ID,
  type: 'notification',
  displayName: 'Email (SMTP)',
  configSchema: smtpConfigSchema,
  secretFields: [...smtpSecretFields],
  setupGuidePath: 'packages/integrations/src/providers/smtp/setup-guide.md',
  // No agent ever holds a notification channel (TD-039 decision 2: no run receives these).
  agentTooling: null,
  derivedEgressUrls: (config) =>
    typeof config.host === 'string' && smtpHostSchema.safeParse(config.host).success
      ? [`https://${config.host}`]
      : [],
  create: (input) =>
    createSmtpChannel({
      integrationId: input.integrationId,
      config: smtpConfigSchema.parse(input.config),
      // Standing rule 31: the caller's redactor, under the adapter's own credential forms.
      redactor: input.redactor,
    }),
};

export {
  SMTP_MAX_MESSAGE_BYTES,
  SMTP_PROVIDER_ID,
  SMTP_TIMEOUTS,
  type SmtpConfig,
  smtpConfigSchema,
  smtpTransportOptions,
} from './config.js';
export {
  assertPlainTextOnly,
  composeSmtpMessage,
  HEADER_VALUE_MAX_CHARS,
  headerValue,
  SmtpMessageRefusedError,
} from './message.js';
export { createSmtpChannel, type SmtpChannelOptions, smtpFailure } from './provider.js';
export { authLoginLines, authPlainArgument, smtpCredentialRedactor } from './redaction.js';
