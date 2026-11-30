# BD-036 — Personal notifications: a person is told about their own work over email, Telegram or Slack; an admin pastes a channel's credential once and can never read it back

- **Status:** accepted
- **Date:** 2026-11-30
- **Deciders:** the product owner (the rule); the architect (the shape, TD-039)
- **Relates to:** BD-002 and TD-020 (amended 2026-11-30), BD-022, BD-035 (amended 2026-11-30), BD-017, product/08 § "Personal notifications", TD-039, M31

## Context
Today the platform posts to **one chat channel per project** (product/08 § Slack; `packages/application/src/notify/`). Nobody is told *personally* that their own task needs them: an owner whose claimed task escalates finds out on the board. The owner's words: *channels are email (SMTP), Telegram and Slack; an admin saves and edits each channel's configuration in the UI; credentials are encrypted, the key stays on the server, and once saved an admin can never read or decode them again — the plain text exists only in the save request; each channel has a setup guide; example trigger: "his claimed task (assigned to him) needs human".*

That contradicts BD-002/TD-020 as built: *"a credential never crosses the API"*. `POST /api/integrations` takes `secret_refs`, the **names** of environment variables, and the server reads and seals the value itself (`apps/server/src/routes/onboarding.ts:67-73`).

## Decision
1. **Three personal channels**: email over SMTP, a Telegram bot, a Slack bot's direct messages. An organisation configures each at most once; each person chooses per kind of message which configured channels reach them.
2. **The recipient is the person whose work it is**: the task's owner (TD-031, M26). A task with no owner tells nobody personally. Nobody else is told, not even a maintainer who could decide the task's approval (the owner's answer to Q137, 2026-11-30).
3. **A notification channel's credential is pasted once in the UI by an admin** (SMTP password, Telegram bot token, Slack bot token). It is sealed with the server's `APP_SECRET_KEY` in the save request's transaction, and from then on **no read, no export, no log, no event and no audit row** carries it: every read answers *set / not set* and when it was set. Editing without the field keeps the old value; a new value replaces it; deleting the channel deletes it. **Write-only, not recoverable**: a lost value is pasted again.
4. **This door is for notification channels only.** Every other integration keeps BD-002's env-var-name door unchanged.
5. **Each channel has a setup guide and a *Send test***: an admin's test for the channel, and each person's own test to themselves.
6. **What a message says is the platform's text**: plain text only, bounded, redacted, with the task page link built from `APP_BASE_URL`. A ticket title is quoted as untrusted text, never rendered as markup (BD-022).

## Rationale
The owner wants channels configured where people already work, not in an `.env`. A write-only field keeps BD-002's purpose — no credential in the repository, no credential readable back out of the product — while moving the input from the environment to one request. Sealing reuses the envelope every other credential uses, so only the input door is new.

## Alternatives considered
- **Keep env-var names for channels too.** Rejected: the owner asked for UI configuration explicitly.
- **A readable-back credential for admins ("show password").** Rejected by the owner's words, and it would make every admin session a credential-exfiltration path.
- **Open the paste door to every integration.** Rejected: not asked for, and it widens the risk to tokens that act on code and tickets. Reopen with a new BD.
- **Tell the project's channel instead.** That is today's behaviour; a busy channel is exactly what hides one person's escalation.

## Consequences
- BD-002 and TD-020 are amended (2026-11-30) to name this one exception; BD-035 is amended for messages about a person's own task.
- A pasted value travels through the browser, the TLS connection and the server's memory for one request. That is the residual the owner accepted; TD-039 lists every surface it must not reach and the canary that proves it.
- **Future scope, not built:** weekly digests.
- M31 in technical/13 builds this.

## Amendment 2026-11-30 — only what waits for the owner, quiet hours, owner only (the product owner)
The owner's words: *"we really want only 'needs me' or 'waiting for me' (etc when QA is needed) notifications"*. Decided by the owner on 2026-11-30:
1. **Classes.** The personal classes are the states where the pipeline waits on the owner. All six are on by default, and a person may turn any of them off:
   - *needs you*: escalation to Needs human;
   - *question*: an agent asks;
   - *approval waiting*;
   - *reminder*: a question or approval still waiting;
   - *QA waiting*: the task entered the human QA stage;
   - *ready for you to merge*: the task entered Ready for merge on a project where a person merges.

   Started, returned, completed, cancelled, budget and maintenance messages are **never** personal.
2. **Recipients: the task owner only**, in v1. Q137 is closed.
3. **Quiet hours per person.** A person sets a daily window. Every message that falls inside it is **held** and sent when the window ends: none is dropped, none is folded into a digest, and no class bypasses the window.
4. **BD-035's amendment is the owner's decision**: a person always hears about their own task.
