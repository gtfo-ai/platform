# TD-020 — Configuration: env vars with `APP_` prefix for platform settings, tool-native names for integration credentials, `<NAME>_FILE` variants, zod-validated at boot

- **Status:** accepted
- **Date:** 2026-08-28
- **Relates to:** technical/12, BD-014, BD-020

## Decision
Platform settings use the neutral prefix `APP_` (rename-friendly, BD-014); standard 12-factor names stay unprefixed (`PORT`, `DATABASE_URL`, `LOG_LEVEL`, `TZ`); integration credentials keep the names the bundled CLIs read (`GITLAB_TOKEN`, `GITLAB_HOST`, `JIRA_API_TOKEN`, `LOKI_ADDR`, `SENTRY_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`) so run environments need no re-mapping; every secret accepts a `_FILE` variant. All configuration is parsed and validated with zod at boot (fail fast, print the offending key, never the value). `.agentic/config.yml` and `pipeline.yml` are validated against published JSON Schemas; unknown keys are errors.

## Amendment 2026-11-30 — the one credential that is not an environment variable (BD-036)
Notification channel credentials (`integrations.type = 'notification'`: providers `smtp`, `telegram`, `slack-dm`) are **not** read from the environment and have no `_FILE` variant. An admin pastes them through `/api/org/notification-channels`, and they are sealed in the `secrets` table by the same envelope. Only the `SecretSource` differs: a request-scoped source replaces `environmentSecretSource` at the same call sites. `APP_INTEGRATION_SECRET_ENV` does not apply to them. `APP_INTEGRATION_HOSTS` does, without exemption (TD-039 decisions 2–3). No new environment variable is introduced.
