# Email over SMTP

The **Email (SMTP)** channel sends a person a plain-text email when their own task needs them —
it escalated, an agent asked a question, an approval is waiting, or QA or a merge waits for them.
It sends only to an address its owner has **verified** (*Settings → Session → Verify your email*),
and the verification link itself travels over this channel, so set it up before anybody can verify.

You configure it once, as an administrator, in *Settings → Notification channels*. The password is
pasted once: it is sealed with the server's `APP_SECRET_KEY` in that request, and no screen, export,
log or audit row can show it again. To change it, paste a new one; to remove it, remove the channel.

## Before you start: allow the host

The platform calls only hosts its operator has declared. Add the SMTP host to
`APP_INTEGRATION_HOSTS` and recreate the `app` container, for example:

```
APP_INTEGRATION_HOSTS=gitlab.example.com,acme.atlassian.net,smtp.example.com
```

A host that is not on the list is refused when you save the channel (*integration host not
permitted*) and again when the platform sends.

## The settings

| Field | What to enter |
|---|---|
| `host` | The SMTP server's host name, without `smtp://` and without a port: `smtp.example.com` |
| `port` | The port your provider gives for the TLS mode you choose (see below) |
| `tls` | `starttls` — connect, then upgrade with STARTTLS (usually 587, 2525 or 25); `implicit` — TLS from the first byte (usually 465) |
| `username` | The SMTP login your provider gives you |
| `from_address` | The address the email comes from; your provider must allow sending from it |
| `from_name` | The name shown beside it; `Agentic` when left empty |
| `reply_to` | Optional — the *Reply-To address*: where a person's reply goes, for example a team inbox such as `support@example.com`. Left empty, the email has no Reply-To and a reply goes to `from_address`. The platform never reads replies |
| `password` | The SMTP password — pasted once, never shown again (at least 8 characters) |

**There is no unencrypted mode.** The channel always uses TLS 1.2 or later and always checks the
server's certificate. With `starttls`, a server that does not offer STARTTLS is refused before the
password is sent. There is no setting to turn either check off.

## Gmail (or Google Workspace) with an app password

1. Turn on 2-Step Verification for the Google account that will send the email. Google offers app
   passwords only to accounts with 2-Step Verification, and not to accounts that use only security
   keys, to most work or school accounts, or to accounts with Advanced Protection.
2. Create an app password at <https://myaccount.google.com/apppasswords> and copy the 16 letters.
3. Fill in: `host` `smtp.gmail.com`, `port` `587` with `tls` `starttls` (or `465` with `implicit`),
   `username` the full Gmail address, `from_address` the same address, `password` the app password.
4. Add `smtp.gmail.com` to `APP_INTEGRATION_HOSTS`.

## Amazon SES

1. In the SES console, verify the identity (the domain or the address) you will send from. While
   your account is in the SES sandbox, SES also delivers only to verified recipient addresses.
2. Choose **SMTP settings → Create SMTP credentials**. SES SMTP credentials are not your AWS access
   keys, and they belong to one AWS Region. The password is shown only once.
3. Fill in: `host` `email-smtp.<region>.amazonaws.com` (for example
   `email-smtp.eu-west-1.amazonaws.com`), `port` `587` with `tls` `starttls` (or `465` with
   `implicit`), `username` and `password` the SMTP credentials, `from_address` the verified identity.
4. Add the same `email-smtp.<region>.amazonaws.com` host to `APP_INTEGRATION_HOSTS`.

## Mailgun

1. In Mailgun, open **Sending → Domain settings**, pick your sending domain, and open
   **SMTP credentials** to create or reset a login for it.
2. Fill in: `host` `smtp.mailgun.org` (an EU-region account uses the host its dashboard shows),
   `port` `587` with `tls` `starttls` (or `465` with `implicit`), `username` the SMTP login (an
   address on your domain), `password` its password, `from_address` an address on that domain.
3. Add the host to `APP_INTEGRATION_HOSTS`.

## Postmark

1. In Postmark, open your server and its transactional message stream. Use either the **Server API
   token** as both the username and the password, or an **SMTP token** (its access key is the
   username, its secret key the password — shown only once).
2. Fill in: `host` `smtp.postmarkapp.com`, `port` `587` with `tls` `starttls` (Postmark offers TLS
   through STARTTLS on ports 25, 2525 and 587), `from_address` a sender signature or an address on a
   verified domain.
3. Add `smtp.postmarkapp.com` to `APP_INTEGRATION_HOSTS`.

## SendGrid

1. In SendGrid, open **Settings → API Keys** and create a key with at least **Mail Send**
   permission. It is shown only once.
2. Fill in: `host` `smtp.sendgrid.net`, `port` `587` with `tls` `starttls` (or `465` with
   `implicit`), `username` the literal word `apikey` (not the key), `password` the API key.
3. `from_address` must be a sender SendGrid has verified: a **Single Sender** you verified, or an
   address on a domain you authenticated under **Settings → Sender Authentication**. SendGrid
   refuses mail from any other address. It is a real address, so it is never `apikey`.
   `reply_to` is not checked this way: SendGrid verifies the sender's **From** address (its
   verification email goes there) and treats *Reply To* only as where replies go, so a team inbox
   that is not a verified sender can be the reply address.
4. Add `smtp.sendgrid.net` to `APP_INTEGRATION_HOSTS`.

## Send test

**Send test** on the channel's card emails **you**, the administrator, at your own address — so
verify your own address first (*Settings → Session*). The answer says whether the server accepted
the message; if it did not, it shows the server's own reply with the password removed. Every test
is recorded in the audit log.

## What the email looks like

Plain text only: no HTML, no images, no tracking. The subject and the sender are the platform's own
words. A ticket title is quoted as text and cut short, and the only link the platform writes is the
task's page on this instance. Your mail program may still turn a web address inside a ticket title
into a link; the platform never makes one there.

## Sources

- Gmail SMTP: <https://developers.google.com/workspace/gmail/imap/imap-smtp> (retrieved
  2026-11-30); app passwords: <https://support.google.com/accounts/answer/185833> (retrieved
  2026-11-30).
- Amazon SES: <https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html> (retrieved
  2026-11-30).
- Mailgun: <https://documentation.mailgun.com/docs/mailgun/user-manual/sending-messages/send-smtp>
  (retrieved 2026-11-30).
- Postmark: <https://postmarkapp.com/developer/user-guide/send-email-with-smtp> (retrieved
  2026-11-30).
- SendGrid SMTP: <https://www.twilio.com/docs/sendgrid/for-developers/sending-email/integrating-with-the-smtp-api>
  (retrieved 2026-11-30); sender identity:
  <https://www.twilio.com/docs/sendgrid/for-developers/sending-email/sender-identity> (retrieved
  2026-11-30); Single Sender verification — the verification email goes to the From address, and
  *Reply To* is "the email message to which any replies go":
  <https://www.twilio.com/docs/sendgrid/ui/sending-email/sender-verification> (retrieved
  2026-11-30). The page does not say in so many words that a Reply-To needs no verification; that
  only the From address is verified is what it describes.
