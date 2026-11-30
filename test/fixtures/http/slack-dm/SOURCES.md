# Slack direct-message (`slack-dm`) HTTP fixtures — where each one comes from

S-31.4 was implemented **without access to a Slack workspace**. Nothing here was recorded from a
live call: every document is derived from Slack's published documentation, and every interaction
carries a `source` block naming the page, the date it was read and how far the interaction sits
from it. The shape and the labels are the Slack corpus's (`test/fixtures/http/slack/SOURCES.md`
explains `documented-adapted` and why an error body is always two documented facts joined by us).

The channel reuses the Slack thin client (`packages/integrations/src/providers/slack/http.ts`), so
these fixtures cover only what is new: `auth.test` as the save check's question (which workspace a
pasted token is in) and `chat.postMessage` to a **user id**.

`match.token` in `auth-test.json` is not a Slack field: the replay in
`test/contract/integrations/slack-dm.contract.test.ts` answers by the bearer token the request
carried (`accepted` or `refused`), because `auth.test` has no body to tell two tokens apart.

## Sources

All read **2026-11-30**.

- `https://docs.slack.dev/reference/methods/chat.postMessage` — "provide the user's ID as the
  `channel` value and a direct message conversation will be opened if it isn't open already"; the
  `chat:write` bot scope; `mrkdwn` ("Disable Slack markup parsing by setting to `false`"),
  `unfurl_links`, `unfurl_media`; "limit the `text` field to 4,000 characters"; the error list
  (`channel_not_found` — also "if your app doesn't have permission to enter into a DM" —,
  `messages_tab_disabled`, `not_in_channel`, `missing_scope`, …) and the example success response.
- `https://docs.slack.dev/reference/methods/auth.test` — the example response, `team_id`, and the
  note that a bot token's answer carries `bot_id`; `invalid_auth`.
- `https://docs.slack.dev/apis/web-api/` — the `{ok: false, error}` envelope every error body here
  is dressed in.
- `https://docs.slack.dev/reference/scopes/im.write` — the methods `im:write` covers
  (`conversations.open` and the other `conversations.*`), none of which this channel calls. **No
  fixture file**: it is why the manifest asks no `im:write` (`slack/manifest.ts`).
- `https://docs.slack.dev/surfaces/app-home` — "Your app needs the chat:write scope to use the
  Messages tab". **No fixture file**: the manifest's `messages_tab_enabled`.
- `https://docs.slack.dev/reference/app-manifest` — `features.app_home.messages_tab_enabled` and
  `messages_tab_read_only_enabled`. **No fixture file**: the manifest itself, held by
  `slack/manifest.test.ts`.
- `https://docs.slack.dev/messaging/formatting-message-text` — `&`, `<` and `>` as "control
  characters for special parsing", and `link_names` for automatic mention parsing of top-level
  text. **No fixture file**: why the adapter escapes even with `mrkdwn: false`.

## Not measured, and where that is recorded

Whether `chat.postMessage` to a user id with `chat:write` alone reaches the person when the
manifest's Messages tab is on and read-only, and which slug a real workspace answers with the tab
off or for a deactivated member, is the `docs/TODO.md` entry the owner measures after deploy.
