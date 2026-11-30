/**
 * Calling a personal notification channel through `IntegrationActionExecutor` (TD-039 decisions 1,
 * 2 and 8, M31).
 *
 * The executor applies its audit, rate limit, egress check and shadow guard to a channel as to any
 * binding. What it does **not** carry is the channel's own credential: its redactor is the
 * process's (TD-012 step 2, patterns), and an exact-match redactor is per account. So every call
 * here redacts with the **channel's** redactor at the one place a provider's error can leave the
 * adapter — inside `perform`, before the executor records the failure — and once more on whatever
 * comes back, so a provider that quoted the password in a `535` reaches no audit row, no
 * `integration.action.failed` event, no `integrations.health` and no HTTP answer (TD-039 decision
 * 2, "Logs"). The fake channel's scripted failure echoes the password precisely so this is what a
 * test proves (`notification/fake.ts`, divergence 1).
 *
 * S-31.1 composes the administrator's *Send test* from {@link probeNotificationChannel}; S-31.5's
 * `notify_personal` duty adds the send beside it.
 */
import type { JsonObject } from '@platform/contracts';
import {
  type IntegrationActionExecutor,
  redactErrorInPlace,
} from '../integrations/action-executor.js';
import type { SecretRedactor } from '../ports/integrations/audit.js';
import { type HealthProbe, IntegrationError } from '../ports/integrations/common.js';
import type { NotificationChannelPort } from '../ports/integrations/notification.js';

/** The `integration_actions.action` of the *Send test* probe — the prober's own name. */
export const NOTIFICATION_PROBE_ACTION = 'test_connection';

export interface NotificationProbeOutcome {
  readonly ok: boolean;
  readonly checkedAt: string;
  /** One line, through the channel's redactor. Platform text for a refused call. */
  readonly detail: string;
}

/**
 * The administrator's *Send test* for a channel (TD-039 decision 8): the provider's read-only
 * probe, audited and rate-limited by the executor.
 *
 * `ok: false` is a **successful test reporting a failed channel** — a probe that answered `ok:
 * false`, and also a probe that **threw** an `IntegrationError` (an authentication refusal, an
 * outage, a host nobody declared): those are the answers an administrator needs, in one line,
 * redacted. Anything else thrown is a defect and is re-thrown, redacted, never swallowed.
 */
export const probeNotificationChannel = async (input: {
  readonly executor: IntegrationActionExecutor;
  /** The channel's built adapter (named `channel`, never `port`: the task-management census reads `port.`). */
  readonly channel: NotificationChannelPort;
  /** The channel's own credentials, composed over the platform's patterns (TD-012 steps 1–2). */
  readonly redactor: SecretRedactor;
  /** The audit row's payload: the channel's non-secret identity, never a credential. */
  readonly payload: JsonObject;
  readonly now: () => string;
}): Promise<NotificationProbeOutcome> => {
  const redact = (text: string): string => input.redactor.redactText(text).value;
  try {
    const outcome = await input.executor.execute<HealthProbe>({
      integration: input.channel.ref,
      action: NOTIFICATION_PROBE_ACTION,
      payload: input.payload,
      projectId: null,
      taskId: null,
      mutating: false,
      perform: async () => {
        try {
          return await input.channel.testConnection();
        } catch (error) {
          // Before the executor records the failure: its redactor does not know this credential.
          redactErrorInPlace(input.redactor, error);
          throw error;
        }
      },
      describeResult: (result) => ({ ok: result.ok }),
    });
    return {
      ok: outcome.result.ok,
      checkedAt: outcome.result.checked_at,
      // `healthProbeSchema.detail` obliges the provider to redact it; applied again, because this
      // is the one place that can hold a provider that forgot to the promise made to the operator.
      detail: redact(outcome.result.detail ?? ''),
    };
  } catch (error) {
    redactErrorInPlace(input.redactor, error);
    if (error instanceof IntegrationError) {
      return {
        ok: false,
        checkedAt: input.now(),
        detail: redact(`${error.code}: ${error.message}`),
      };
    }
    throw error;
  }
};
