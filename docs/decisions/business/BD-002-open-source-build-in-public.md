# BD-002 — Open source, build in public, zero secrets in the repository

- **Status:** accepted
- **Date:** 2026-08-28
- **Deciders:** founder

## Context
The product will be developed publicly on GitHub. Credentials for Jira, GitLab, Slack, Sentry, Loki and Claude are needed to run it.

## Decision
The repository is public from day one. No secret, token, or customer data ever enters the repository, including in docs, tests, fixtures or CI logs. `.env.example` (and `.env` defaults used only for local development with non-secret values) is the only place environment variables are listed. Secrets are provided at runtime via environment variables or mounted files.

## Rationale
Trust and adoption for a self-hosted tool depend on transparency; a single leaked token destroys it. Preventing leaks by rule is cheaper than by remediation.

## Alternatives considered
- Private until MVP — loses early community feedback; does not remove the need for the rule.

## Consequences
- CI must run secret scanning on every push; commit hooks locally (Round 2: tooling choice).
- Test fixtures use obviously fake values (`xoxb-FAKE-…`).
- The platform itself must redact secret-shaped strings from transcripts and KB commits (product/09).
- License: **Apache-2.0** (founder decision 2026-08-28, Q1). Bundled AGPL binaries (e.g. `logcli`) are executed, never linked; the notice file lists third-party licenses.

## Amendment 2026-11-30 — notification channel credentials are pasted once and never read back (BD-036)
The rule that a credential never crosses the API (as built: `POST /api/integrations` takes environment-variable *names*, `apps/server/src/routes/onboarding.ts:67-73`) has **one exception**: the credential of a **notification channel** (SMTP password, Telegram bot token, Slack DM bot token). An admin pastes it in the UI. The server seals it with `APP_SECRET_KEY` in that request, and no read, log, event, audit row or idempotency record carries it afterwards. It is write-only and never readable back (BD-036, TD-039 decision 2). Every other integration credential keeps this record's rule unchanged. The repository rule — no secret in code, docs, fixtures or CI logs — is untouched.
