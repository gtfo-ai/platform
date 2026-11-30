# Telegram — personal notifications from a bot

A Telegram channel lets each person be told about **their own** work — a task of theirs that needs
them, a question, an approval, QA waiting — in a private chat with your organisation's bot. An
administrator sets the bot up once; each person then connects their own Telegram account from
*Settings → Your accounts → Connect Telegram*.

No public URL is needed. The platform reads the bot's messages by polling Telegram (`getUpdates`),
never through a webhook, and only for the 30 minutes after somebody clicks *Connect Telegram*.

## 1. Create the bot with BotFather

1. In Telegram, open a chat with **@BotFather** (the blue tick is Telegram's own).
2. Send `/newbot`, then a display name (for example `Acme Agentic`), then a username that ends in
   `bot` (for example `acme_agentic_bot`).
3. BotFather answers with the bot's **token**, a line such as `123456789:AA…`. Copy it. Anyone who
   holds it can send messages as your bot, so do not paste it anywhere but the field in step 3.

Optional, in the same chat: `/setdescription` and `/setuserpic`, so people recognise the bot.

## 2. Allow the platform to reach Telegram

The platform calls no host an operator has not declared. Add Telegram's API host to
`APP_INTEGRATION_HOSTS` in the server's environment and recreate the containers (`docker compose up -d`):

```
APP_INTEGRATION_HOSTS=api.telegram.org,<your other hosts>
```

Without it, saving the channel answers `403 integration_host_not_permitted`.

## 3. Configure the channel

*Settings → Notification channels → Telegram*:

- **Bot username** — the username from step 1, without the `@` (`acme_agentic_bot`).
- **Bot token** — paste the token from step 1. It is sealed with the server's key when you save,
  and nobody can read it back afterwards: the screen only says that it is set, and when.
- **Base URL** — leave it at `https://api.telegram.org` unless you run Telegram's own Bot API
  server or a proxy; whatever host you use must be in `APP_INTEGRATION_HOSTS`.

Press **Send test**. The platform asks Telegram who the token belongs to (`getMe`) and checks that it
is the bot you named. A wrong token, or a token of a different bot, is reported in one line.

To rotate the token, revoke it in BotFather (`/revoke`), paste the new one, and save. A field you
leave empty keeps the token already saved.

## 4. Do not set a webhook

Telegram refuses `getUpdates` while the bot has a webhook, so a bot that another tool configured with
a webhook cannot link anybody. Use a bot that is dedicated to the platform. If you reused one, remove
its webhook with BotFather or with `deleteWebhook`.

## 5. What each person does

1. *Settings → Your accounts → Connect Telegram*. The platform opens `https://t.me/<your bot>` with a
   one-time code in the link.
2. In Telegram, press **Start**. The bot's chat with that person is linked within a few seconds.

The code is valid for 30 minutes and works once. It is never shown, stored or logged in readable form;
only its SHA-256 is kept. A code started from a group chat, an expired code, a used code or another
person's code links nothing — press *Connect Telegram* again for a new one.

If a person blocks the bot, the next message to them fails and their settings say *unreachable*, with
*Connect Telegram* to link again after unblocking.

## What the messages look like

Plain text only: Telegram is asked for no formatting (`parse_mode` is never sent) and no link
previews. A message is a subject line, a blank line, and at most 3934 characters of body, with the
task's link built from `APP_BASE_URL`.
