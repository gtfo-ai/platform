# Telegram HTTP fixtures — where each one comes from

S-31.3 was implemented **without a Telegram bot**. Nothing here was recorded from a live call. Every
document is derived from Telegram's published Bot API reference, and every interaction carries a
`source` block naming the page, the date it was retrieved and how far the interaction sits from it.
Two answers — a person who blocked the bot (`403`) and `getUpdates` while a webhook is set (`409`) —
are `inferred` and are measured by the owner on a real bot after deploy (`docs/TODO.md`).

## The provenance lives on the interaction

Each file is one recorded conversation, `{"interactions": [...]}`, replayed by
`test/contract/support/integrations/http-replay.ts` with the API base `/bot<token>` stripped — so no
fixture path carries a token. A second state of one method (`refused`, `blocked`, `flood`,
`webhook`) is a recorded interaction with a `variant`, served only when the harness activates it.

| `evidence` | what it means here |
|---|---|
| `documented-adapted` | Telegram's documented object (User, Message) in the documented `{ok, result}` envelope, with obviously fake ids and names (BD-002). |
| `composed` | The objects are documented; the situation is not — an update list mixing a group `/start`, a private `/start` and a sticker, or a whole `429` assembled from `ResponseParameters`. |
| `inferred` | The envelope is documented, the specific failure is not: the `401`, `403` and `409` bodies. The adapter reads the status only. |

`test/contract/integrations/fixture-provenance.contract.test.ts` holds every interaction to its
`source` block and every cited host to this file.

## Sources

All retrieved **2026-11-30**.

- `https://core.telegram.org/bots/api#making-requests` — requests go to
  `https://api.telegram.org/bot<token>/METHOD_NAME`; every answer has a Boolean `ok`; on failure an
  Integer `error_code`, a `description`, and sometimes `parameters`.
- `https://core.telegram.org/bots/api#authorizing-your-bot` — the token's shape (digits, a colon, the
  secret part). **No fixture.**
- `https://core.telegram.org/bots/api#getme` — "A simple method for testing your bot's authentication
  token"; `get-me.json`.
- `https://core.telegram.org/bots/api#sendmessage` — `chat_id`, `text` ("1-4096 characters after
  entities parsing"), `parse_mode` (never sent), `link_preview_options`; `send-message.json`.
- `https://core.telegram.org/bots/api#linkpreviewoptions` — `is_disabled`: "True, if the link preview is
  disabled". **No fixture**; asserted on the request the adapter sends.
- `https://core.telegram.org/bots/api#responseparameters` — `retry_after`, the flood-control wait in
  seconds; the `429` in `send-message.json`.
- `https://core.telegram.org/bots/api#getupdates` — `offset`, `limit`, `timeout`, `allowed_updates`,
  and "This method will not work if an outgoing webhook is set up"; `get-updates.json`.
- `https://core.telegram.org/bots/api#update` — "Update identifiers start from a certain positive
  number and increase sequentially"; the offset the link loop advances.
- `https://core.telegram.org/bots/features#deep-linking` — `https://t.me/<bot>?start=<parameter>`,
  "A-Z, a-z, 0-9, _ and - are allowed", "up to 64 characters", and the bot receiving `/start <parameter>`
  in a private chat. **No fixture**; the link loop's parser.
