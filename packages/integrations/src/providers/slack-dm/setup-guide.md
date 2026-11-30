# Slack direct messages

Agentic can send a person a Slack direct message when a task they own needs them — an escalation,
a question, an approval, a reminder, QA waiting, or a merge waiting for them. Each person chooses
which of these reach them. The message is plain text with one link, to the task's page.

You set this up once for the organisation. It uses the same Slack app as your chat account, with
one change to the app and one token pasted here.

## 1. Allow Slack's host

Every call goes to `https://slack.com/api`. Make sure `slack.com` is in `APP_INTEGRATION_HOSTS` on
the server — it already is if your Slack chat account works. Without it, saving this channel is
refused with *host not allowed*.

## 2. Turn on the app's Messages tab, then reinstall the app

A direct message from the app lands in the app's own conversation with the person — its
**Messages tab**. The shipped manifest (`packages/integrations/src/providers/slack/app-manifest.json`)
already has it on:

```json
"app_home": {
  "home_tab_enabled": false,
  "messages_tab_enabled": true,
  "messages_tab_read_only_enabled": true
}
```

If your app was created from an older manifest, open **api.slack.com → Your Apps → your app →
App Manifest**, set those three values under `features`, and save. Or, on **App Home**, switch on
**Messages Tab** and leave *Allow users to send Slash commands and messages from the messages tab*
off: Agentic does not read what people write there, so the tab is read-only.

No new scope is needed. Sending a direct message uses `chat:write`, which the app already has.
`im:write` is not requested: it covers `conversations.open`, which Agentic does not call.

Then **reinstall the app** (*Install App → Reinstall to Workspace*), so the change reaches the
workspace.

## 3. Paste the bot token

Under **OAuth & Permissions**, copy the **Bot User OAuth Token** (`xoxb-…`). In Agentic, open
**Settings → Notification channels → Slack direct messages**, paste it into *bot_token*, and save.
The token is sealed when you save and can never be read back; to change it, paste a new one.

## The same-workspace rule

When you save, Agentic asks Slack which workspace the token belongs to, and asks the same of your
organisation's Slack chat account. **They must be the same workspace.** A person's Slack account
is linked by their Slack member id, and a member id means that person only in the workspace it was
linked in. If they differ, saving is refused with *the token belongs to another Slack workspace*,
and nothing is kept.

The rule is checked again **at every send**: Agentic asks Slack which workspace your chat account
is in now, and sends nothing when it is no longer the channel's, or when it cannot ask. To fix it,
paste the bot token again, so the workspace is checked and saved again.

If your organisation has no Slack chat account, the token's own workspace is recorded, and the
Slack accounts you link must be from that workspace.

## Who receives a message

A person receives Slack direct messages only when their Slack account is linked. An administrator
links it under **Settings → Linked accounts**: provider *Slack*, the person's Slack member id (in
Slack: their profile → ⋯ → *Copy member ID*), and the person. Nobody is ever looked up by email.

A person with no linked Slack account is skipped, and their settings say how to link one.

## Send test

*Send test* sends **you** a test direct message, through the same path as every real one. If your
own Slack account is not linked, it says so and sends nothing.

## When something goes wrong

| What you see | Why | What to do |
|---|---|---|
| *host not allowed* when saving | `slack.com` is not in `APP_INTEGRATION_HOSTS` | Add it on the server, recreate the containers (`docker compose up -d`), then save again |
| *the token belongs to another Slack workspace* | The token and the chat account are in different workspaces | Paste the bot token of the app installed in the chat account's workspace |
| *the Slack workspace could not be checked* | Slack refused the token, or did not answer | Copy the Bot User OAuth Token again after reinstalling, then save again |
| Send test says *forbidden … cannot reach this person* | The Messages tab is off, or the person left the workspace | Do step 2 and reinstall the app; check the linked member id |
| Send test says *unauthorised … not allowed to send* | The app lacks `chat:write`, or a workspace policy blocks it | Reinstall the app from the shipped manifest |
