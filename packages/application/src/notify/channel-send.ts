/**
 * Sending one message through a personal notification channel, through `IntegrationActionExecutor`
 * (TD-039 decisions 1, 2 and 8, S-31.2).
 *
 * The send half beside `personal-channel.ts`'s probe, with the same redaction rule: the channel's
 * own redactor is applied **inside `perform`**, before the executor records a failure, because the
 * executor's redactor is the process's and does not know this channel's credential; and once more
 * on whatever leaves here.
 *
 * Three properties of the call are decided here rather than at each caller:
 *
 *  - **A mutation** (`send_notification`): a message reaching a person changes the world, so the
 *    shadow guard applies — a shadow task's message is `would_have`, never sent.
 *  - **One attempt** (`singleAttempt`): an SMTP server that dropped the connection after `DATA` may
 *    have delivered, and a blind retry would deliver twice. The caller owns the retry — a job's
 *    tries, or the person pressing the button again.
 *  - **The audit payload is the caller's, and never the message.** The recipient, the subject and
 *    the body stay out of `integration_actions`: a verification email's body carries a bearer
 *    token no redactor knows, and a notification's body is task text. `describeResult` records that
 *    the provider accepted it, and nothing the provider said.
 *
 * Used by the administrator's *Send test* and the *Verify your email* link (S-31.2), and by S-31.5's
 * `notify_personal` duty.
 */
import type { JsonObject, TaskMode } from '@platform/contracts';
import {
  type IntegrationActionExecutor,
  redactErrorInPlace,
} from '../integrations/action-executor.js';
import type { SecretRedactor } from '../ports/integrations/audit.js';
import type {
  NotificationChannelPort,
  NotificationMessage,
  NotificationReceipt,
} from '../ports/integrations/notification.js';

/** The `integration_actions.action` of a message sent through a personal channel. */
export const NOTIFICATION_SEND_ACTION = 'send_notification';

export interface ChannelSendOutcome {
  /** `true` when the provider accepted it; `false` for a shadow task's `would_have`. */
  readonly delivered: boolean;
  readonly receipt: NotificationReceipt;
}

/**
 * Sends `message` through `channel`. A thrown error leaves **redacted** with the channel's own
 * credentials — an `IntegrationError` for a provider's refusal or outage, the caller's to word.
 */
export const sendThroughNotificationChannel = async (input: {
  readonly executor: IntegrationActionExecutor;
  /** The channel's built adapter (named `channel`, never `port`: the task-management census reads `port.`). */
  readonly channel: NotificationChannelPort;
  /** The channel's own credentials, composed over the platform's patterns (TD-012 steps 1–2). */
  readonly redactor: SecretRedactor;
  readonly message: NotificationMessage;
  /** The audit row's payload: what was sent and why, in platform words — never the message. */
  readonly payload: JsonObject;
  /** `tasks.mode` of the task the message is about; `normal` for a message about no task. */
  readonly mode: TaskMode;
  readonly taskId?: string | null;
  readonly projectId?: string | null;
}): Promise<ChannelSendOutcome> => {
  let performed = false;
  try {
    const outcome = await input.executor.execute<NotificationReceipt>({
      integration: input.channel.ref,
      action: NOTIFICATION_SEND_ACTION,
      payload: input.payload,
      projectId: (input.projectId ?? null) as never,
      taskId: (input.taskId ?? null) as never,
      mutating: true,
      mode: input.mode,
      singleAttempt: true,
      shadowResult: () => ({ message_id: null }),
      describeResult: () => ({ accepted: true }),
      perform: async () => {
        try {
          const receipt = await input.channel.send(input.message);
          performed = true;
          return receipt;
        } catch (error) {
          // Before the executor records the failure: its redactor does not know this credential.
          redactErrorInPlace(input.redactor, error);
          throw error;
        }
      },
    });
    return { delivered: performed, receipt: outcome.result };
  } catch (error) {
    redactErrorInPlace(input.redactor, error);
    throw error;
  }
};
