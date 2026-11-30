# Operator guide

> How to install, run, upgrade and back up a self-hosted instance. Everything here was run against
> this repository; where something has not been measured it says so. The companion is the
> [user guide](user-guide.md), which is about the product rather than the deployment.
>
> Decisions behind it: [BD-020](decisions/business/BD-020-docker-12-factor-deployment.md) (a single
> `docker compose` starts a complete instance), [TD-018](decisions/technical/TD-018-docker-images-and-compose.md)
> (the five images), [TD-021](decisions/technical/TD-021-workspace-isolation.md) (which container
> holds the Docker socket), [TD-023](decisions/technical/TD-023-config-logging-metrics-otel.md)
> (health probes), [TD-020](decisions/technical/TD-020-configuration-and-env-naming.md) (variable
> naming and `_FILE` secrets). The full variable reference is `.env.example`; it is the source, and
> this guide names only the ones an install needs.
>
> **Setting up a first test on a Mac** with GitLab, Jira Cloud and a Claude subscription (`local`
> mode)? [The first local test](first-local-test.md) is a runbook for exactly that, from an empty
> clone to a first ticket, with every command marked run or not run.

## 1. What you are installing

Seven containers, from `compose.yml`:

| Service | What it is | Notes |
|---|---|---|
| `db` | PostgreSQL 18 | the only stateful service; volume `db-data` |
| `migrate` | one-shot schema migration | runs to completion before `app` starts |
| `app` | the API, the SSE stream, the webhook endpoint **and the browser application** | publishes `${APP_PORT:-8080}` |
| `runner` | the worker that **runs agent stages** | same image as `app`; no published port |
| `docker-socket-proxy` | a filtered Docker API | the **only** container with the socket |
| `launcher` | creates a container per agent run | reaches the daemon only through the proxy |
| `db-backup` | scheduled `pg_dump` | profile `backup`, off unless asked for |

Two more images exist that no service starts — `platform-runtime` (the container an agent run
happens in) and `platform-egress` (its outbound proxy). The launcher creates them per run.

### The runner, and why it is a container of its own

`runner` is the same image and the same code as `app`; what makes it the runner is one mount and two
variables. It carries the control volume TD-025 gives the runner a static mount of, and
`APP_LAUNCHER_URL` + `APP_LAUNCHER_TOKEN`, which point it at the launcher's control plane on an
`internal: true` network with no published port. Only `runner` and `launcher` join that network, and
`runner` has **no** route to the Docker proxy.

**A process runs agent stages only when it has both variables**, never because of its `ROLE`
([TD-028](decisions/technical/TD-028-launcher-control-plane.md) decision 5). pg-boss hands a job to
any subscribed worker, so gating on a role name would give half a split deployment's agent stages to
a process that composes no runner and fail each of them. `app` is therefore pinned to *no* launcher
even when `.env` carries the token.

**Set both lines or the instance runs no agent**, in `.env`:

```bash
APP_LAUNCHER_URL=http://launcher:7780          # must match APP_LAUNCHER_PORT
APP_LAUNCHER_TOKEN=$(openssl rand -hex 32)     # at least 32 characters
```

Exactly one of the two is a **startup refusal naming the other**, which is why compose pins neither
on the service: a pinned URL beside an empty token would put a stock instance in the very state the
refusal exists for. The token is instance configuration rather than a credential the platform mints,
both halves refuse anything shorter than 32 characters, and the launcher with no token exposes **no
control plane at all** rather than an unauthenticated one. It is compared in constant time on every
request in addition to the network isolation, because a control plane that is safe only because of a
compose file is safe until somebody writes a different compose file — and this one creates
containers.

**A compose instance without a configured runner runs everything except the agent runs themselves.**
Since WP-276/WP-277 ([TD-031](decisions/technical/TD-031-run-offers-and-remote-workers.md) decision
13, TD-028's 2026-11-04 amendment) every worker takes `stage.execute`: the job plans an agent stage,
stores its sealed plan and **offers** the run, and it evaluates the platform gates — `ci_gate`,
`rebase_gate`, `merged_gate` — with no runner at all. What a process without `APP_LAUNCHER_URL` and
`APP_LAUNCHER_TOKEN` does not do is **claim** an offer and run it; it says so in its start log
(*this process is not a claimant*), and the run waits as an open offer. **Two places show it**:

- `/readyz` reports `claimants`: `server` when this process — or, since WP-281, any other process of
  the instance — runs the server claimant (its liveness row is fresh), `workers: <n>` when remote
  workers are connected (an authenticated protocol call in the last 60 s), or `none`. `none` is **not** degraded by
  itself — a core where every run is meant for workers is a valid state — and becomes `degraded`
  (still **200**), with `"details": {"claimants": "unclaimed"}` and the offer named in
  `oldest_unclaimed_offer`, only once an offer has waited five minutes with no claimant.
- `/metrics` exports `run_offers_open{project}` (open offers — runs waiting for a claimant) and
  `run_offer_wait_seconds{project}` (how long the oldest has waited). `jobs_queued{queue="stage.execute"}`
  is **no longer** an agent backlog: the job ends at the offer, so it counts plans and gates waiting
  for any worker.

```bash
curl -fsS localhost:8080/readyz
curl -fsS localhost:8080/metrics | grep '^run_offer'
```

Both are asserted through `app` with the runner absent and then present in
`test/e2e/topology/two-processes.e2e.test.ts`; these two `curl` lines against a compose instance
were not run.

Everything else — intake, the board, the knowledge index, every outbound provider call, the cost
ledger, the audit — runs in `app`.

**Orphaned run workspaces are removed only by `runner`'s recovery pass.** The pass that removes a run
container nobody holds (WP-103) is composed only in a process configured with the launcher
(`APP_LAUNCHER_URL` and `APP_LAUNCHER_TOKEN`, which on a stock instance is `runner`), and it runs on
`APP_INTAKE_RECONCILE_INTERVAL_MS` — at `0` it does not run at all and logs that it is off. So an
instance without a runner removes no orphan, and nothing counts one in `orphan_run_workspaces_total`.
An instance that runs no agent creates no new orphan; the case to know is one that *had* a runner
and stopped running agents (the `runner` service removed or stopped, its launcher variables dropped)
while a run's containers were still on the Docker host. Remove those by hand with the commands under
*Upgrading past the build that removes orphaned run containers* in [§ 5](#5-upgrade): with no runner,
no run is being driven, so every run id listed for this instance (the rows whose second column is
this instance's `com.agentic.instance` value) is an orphan; leave its `ws-<run>` to the launcher's
retention sweep as that paragraph says — while the `launcher` service still runs; with it removed too,
nothing sweeps, and `ws-<run>` is removed by hand like the others. Read off the code (`composeOrphanWorkspaceReaper`
in `apps/server/src/workspaces.ts` and its one call in `apps/server/src/runtime.ts`), not measured.

### The topology, and splitting it further with `ROLE`

A stock instance is **already two product processes**: `app` (`ROLE` from `.env`, `all` by default —
the API *and* a worker, with no runner) and `runner` (`ROLE=runner` — a worker with the runner, and
no API). They share nothing but the database, and everything that has to cross between them crosses
through it. `ROLE` is also how you scale out further: the same image under a different value runs a
different share of the work. Every role below was started in a test as its own process against a
shared database (`test/e2e/topology/two-processes.e2e.test.ts`, WP-72), each crossing asserted
through the processes rather than reasoned about.

| `ROLE` | Serves the API, SSE and `/webhooks/*` | Runs the dispatcher and the job workers | Smallest `APP_DB_POOL_MAX` (concurrency 1) |
|---|---|---|---|
| `all` | yes | yes | 25 |
| `api` | yes | no — it only **enqueues** | 4 |
| `worker`, `runner`, `indexer` | no | yes | 23 |

Each process refuses to start below its own number and names it, listing what the number is made of. The table is held to the code by a test (`apps/server/src/config.test.ts`), so it moves when a workload is added. `runner` and `indexer` are workers
named for what you deploy them for; whether a worker runs agents is its launcher configuration,
never its role (above).

**What crosses, and how:**

- **A command's effect.** A command answered by a process that runs no worker (`ROLE=api`) is handed
  to a worker through the job queue in the database: that role holds an enqueue-only queue client
  and never takes a job itself (WP-72; before it, such a process held none, so a knowledge approval
  waited for the nightly pass and every command that starts a stage was refused). The processes
  may start in any order: `migrate` declares every job queue, so a `ROLE=api` process accepts a
  command before any worker has started, and the job waits in the queue until one does (WP-86).
- **The live run.** The runner writes the transcript and announces it with PostgreSQL `NOTIFY`; the
  process that serves your browser reads the rows back, so the run screen fills from `app` while the
  run executes in `runner`.
- **Steer, take-over and cancel cross through the database** (WP-85, TD-028 decision 9; cancel
  since WP-101, decision 11). The process that
  serves the API never holds a run, so it does not deliver the command: it records it (a
  `run_commands` row) and wakes the process holding the run's lease with PostgreSQL `NOTIFY`. The
  command is **accepted, then applied or refused** — a steer answers `202`, and the run screen shows,
  per command, whether the runner applied it or refused it (`run_ended` when the run finished first;
  it is never applied late). A take-over pauses the task, records which run it stopped, and the runner
  stops that run and exports its workspace. A run cancel does the same without the export when the
  runner holds the run's lease (`202`; the run ends `cancelled` in the runner with what it cost), and
  ends the run in place when no process holds it (`200`). The runner also polls on its lease heartbeat (every 100
  s), so a command recorded while its `NOTIFY` connection was reconnecting is applied within one beat
  — a steer that sits at *pending* for a couple of minutes means the runner's database connection is
  struggling. Nothing new listens on a port. The steer limit (one message per 5 s per person) is one
  window for the whole installation since WP-101 — it is read off the recorded steers under a
  per-user database lock — so adding API replicas does not multiply it.
- **The chat connection.** Slack's Socket Mode is held by the process that serves `/webhooks/*`, and
  that process renews a liveness row for it every 20 s (fresh for 60 s). An approval is posted with
  buttons only while the row is fresh; with no such process running — a worker-only deployment, or
  `app` down — it is posted as text naming the task page instead of buttons nobody can press.
- **A run's git credential.** The runner that minted it redacts it by exact value. Every other
  process — `app` above all, which stores and posts what quotes it: a webhook, a CI log, a
  merge-request diff — redacts it by its recorded *shape* (the prefix, GitLab's random part, the
  length), which the runner writes beside the mint's audit row and every process re-reads when that
  row commits, and every five seconds as the fallback (WP-80, WP-107). A process whose re-reads keep
  failing logs it once at `error` after a minute of failures and keeps the rules it last read. **If your GitLab administrator changed the personal-access-token prefix**, set
  the GitLab integration's `token_prefix` to it: a minted token that does not start with
  `token_prefix` is revoked and refused rather than used, because no other process could redact it.
  A credential minted through an integration the project has since been unbound from is still
  revoked through that integration; one whose integration row is gone is reported and lives to its
  expiry.
- **A merge request's diff** is read at most once per revision *per worker process*, so one gate
  entry may read it once in `app` and once in `runner`.

### Requirements

- Docker Engine with the `docker compose` plugin. Measured here on Docker **29.7.2**
  (`linux/arm64`, Docker Desktop on macOS) with Compose **v5.5.1**; CI builds the same images on
  `ubuntu-latest` and `ubuntu-24.04-arm`.
- Room in the Docker VM for the images. Measured unpacked at WP-22, the product and launcher again
  at WP-82: base 547 MB, runtime 1.32 GB, egress 13.2 MB, product 801 MB, launcher 661 MB. Those
  sum to about **3.3 GB**, which counts the base inside each of the three images built on it, so it
  is an upper bound; plus whatever the database grows to.
- Outbound network access at build time (the images fetch Node, the CLIs and the npm packages).
- Nothing else: no pnpm and no PostgreSQL on the host — and no Node either, unless you build the
  images with `node scripts/build-images.mjs` (Node 24; the plain `docker build` lines in
  [first-local-test.md](first-local-test.md) § 4 do the same without it).

## 2. Install

```bash
git clone https://github.com/gtfo-ai/platform.git agentic
cd agentic
cp .env.example .env
```

Generate the secret key first — **paste the value, never the command**:

```bash
openssl rand -base64 48
```

A `.env` file is read literally: **nothing in it is a shell**. `APP_SECRET_KEY=$(openssl rand
-base64 48)` written into it is not a generated key — compose passes the *string*
`$(openssl rand -base64 48)`, verbatim, and `docker compose config` shows it. That particular string
is 26 characters, so the app refuses to start with a message that reads oddly given what you typed:

```
invalid server configuration: APP_SECRET_KEY must be at least 32 characters
(generate one with `openssl rand -base64 48`); there is no default
```

The refusal is luck, not a guard: the same mistake with a longer command —
`$(head -c 48 /dev/urandom | base64)`, 35 characters — is **accepted**, and the instance then signs
sessions and encrypts every integration credential with a string anybody can guess. Both measured
against `loadServerConfig`. Paste the value.

Now edit `.env`. **Four values** decide whether the instance starts and whether you can sign in:

```ini
# Session signing and encryption of integration secrets at rest. No default, ever.
# At least 32 characters — the output of the command above:
APP_SECRET_KEY=paste-the-generated-value-here

# The first administrator, created at boot while the instance has no users at all.
APP_BOOTSTRAP_ADMIN_EMAIL=you@example.com
APP_BOOTSTRAP_ADMIN_PASSWORD=       # at least 12 characters; change it after first sign-in (Settings → Password)

# The origin this instance is reached on. It is what webhook URLs are built from,
# so it has to be the URL a provider can actually POST to. Empty under compose means
# http://localhost:<APP_PORT>; set it for a real host name.
APP_BASE_URL=
```

`APP_SECRET_KEY` has no default and never will: a development default is a real secret in a public
repository the day somebody ships with it ([BD-002](decisions/business/BD-002-open-source-build-in-public.md)).
Keep it — **it encrypts the integration credentials in the database, so losing it means re-entering
every credential.** Every secret also accepts a `<NAME>_FILE` variant holding a path, which is what
to use with Docker secrets; the `_FILE` variant wins.

### `.env` is the app container's environment

`compose.yml` gives the `app` and `migrate` services `env_file: .env`, so **every line of `.env`
reaches the process** — the provider credentials, `APP_INTEGRATION_SECRET_ENV`,
`APP_INTEGRATION_HOSTS`, `APP_TRUST_PROXY`, `APP_METRICS_*`, the `APP_SSE_*` and `APP_DB_*` knobs,
and every `<NAME>_FILE` variant. The two `APP_INTEGRATION_*` lists are **empty in `.env.example` and
empty means closed**: leave them and §4's first integration is refused, by name. §4 says what to put
in each. Five values
stay on the service because compose computes them or the topology depends on them, and
`environment:` wins over `env_file:`, so setting any of these five in `.env` does nothing:

| Pinned | Why |
|---|---|
| `DATABASE_URL` | built from `POSTGRES_USER`/`PASSWORD`/`DB` and the `db` service's name |
| `HOST`, `PORT` | the container always listens on `0.0.0.0:8080`; the host-side knob is `APP_PORT` |
| `APP_KNOWLEDGE_MIRROR_ROOT`, `APP_WORKSPACE_EXPORT_DIR` | paths inside the container, on its volumes |

> **Earlier releases needed a `compose.override.yml`.** Until WP-50 the service carried a
> hand-written list of eighteen variables and everything else in `.env` was simply not there —
> it sat in compose's own environment, where it interpolates `${…}` in the file and stops. If you
> wrote the four-line override this guide used to teach, it is now redundant; it still works
> (`env_file` lists merge), and deleting it changes nothing.

Three consequences worth knowing:

- **`APP_VERSION`, `APP_COMMIT` and `APP_BUILT_AT` are commented out in `.env.example` on purpose.**
  The image bakes them, and an empty value in `.env` would override the image's — making a released
  build report `0.0.0-dev` at `GET /api/version`.
- **A missing `APP_SECRET_KEY` is now refused by the app, not by compose.** `docker compose up`
  starts, the container exits, and `docker compose logs app` says
  `invalid server configuration: APP_SECRET_KEY must be at least 32 characters …`. That is the
  trade for making `APP_SECRET_KEY_FILE` usable at all: compose's old `${APP_SECRET_KEY:?…}` failed
  on unset *or empty*, so an instance that kept its key in a file — which is what Docker secrets
  means — could not start.
- **The `launcher` container does not get `.env`**, and that is deliberate: it is the only container
  with a route to the Docker daemon, and it reads a short, fixed list (`DOCKER_HOST`, `LOG_LEVEL`,
  `APP_WORKSPACE_*`). Everything it needs is written on the service.

Then build the images and start:

```bash
node scripts/build-images.mjs             # or the four `docker build`/`docker compose build` lines in first-local-test.md § 4
docker compose up -d
```

**A bare `docker compose up -d --build` fails on a machine that has never built the images**
(WP-135, run with a tag nothing had built): the `app` and `launcher` images are built `FROM
platform-base:<tag>`, compose does not build that base, and BuildKit looks for it on Docker Hub —
*"failed to solve: pull access denied, repository does not exist"*. Nor does compose build
`platform-runtime` or `platform-egress`, which the launcher needs for the first agent run. Once the
base exists, `docker compose up -d --build` rebuilds `app` and `launcher` as before.

The first build takes a while (it compiles nothing, but it downloads a Node image, six CLIs and the
npm dependencies). Subsequent starts are seconds.

> **Why `--build`.** `compose.yml` names the images as `platform:${PLATFORM_TAG:-dev}` — with no
> registry — so `docker compose up` without `--build` looks for `platform` on Docker Hub and fails.
> To run the images published by CI instead, pull and retag them first:
>
> ```bash
> export PLATFORM_TAG=edge   # or a release: 1.2.3
> for image in platform platform-launcher platform-runtime platform-egress; do
>   docker pull "ghcr.io/gtfo-ai/${image}:${PLATFORM_TAG}"
>   docker tag "ghcr.io/gtfo-ai/${image}:${PLATFORM_TAG}" "${image}:${PLATFORM_TAG}"
> done
> docker compose up -d --no-build
> ```
>
> The published manifests carry a provenance attestation, and it needs no account to check:
> `gh attestation verify oci://ghcr.io/gtfo-ai/platform:edge --repo gtfo-ai/platform`. There is **no SBOM
> attestation** — BuildKit can only produce one for an image it pushes itself, and these are pushed
> by `docker push` after a plain build.

### Check that it came up

```bash
docker compose ps                       # db healthy, migrate exited 0, app/launcher running
curl -fsS localhost:8080/healthz        # {"status":"ok",...}
curl -fsS localhost:8080/readyz         # {"status":"ok","checks":{...}}
```

Then open <http://localhost:8080/> and sign in with the bootstrap administrator. The
[user guide](user-guide.md) starts there. To add the next person, make an invite link under
**Settings → People → Users → Invite people** and send it to them; they choose their own email and password
(user guide § 11, *Inviting people*). `APP_BASE_URL` must be the address people open, because the
link is built from it.

### A remote worker on a developer's machine (WP-283, WP-284, WP-287)

A worker runs agent runs on a developer's machine with the developer's own Claude subscription
(BD-032). It is one file, the worker compose file, which the core serves **publicly**, pinned to its
own image digests and with `APP_CORE_URL` already set to it (TD-031's 2026-11-05 amendment). The
Workers screen shows these two lines for your instance:

```bash
mkdir agentic-worker && cd agentic-worker && curl -fsSo compose.yaml https://agentic.example.com/api/worker/v1/compose.yml
docker compose up -d
```

and then the developer opens **http://127.0.0.1:7357** on that machine. Saved as `compose.yaml` in a
folder of its own, the file needs no `-f`. `up` pulls the run, egress and git-helper images first,
so a clean machine needs nothing else.

**The first run is a wizard on the worker's page** (WP-294, TD-031's 2026-11-05 first-run
amendment). The worker starts with no core URL, no Claude token and no credential, calls no core and
claims nothing until it has all three, and the page walks the developer through what is missing —
each step skipped when its value is already there, each moving on by itself:

1. **Connect to a platform.** Skipped when `APP_CORE_URL` is set (a core-served file always sets
   it). Otherwise the worker offers each platform answering on this machine
   (`http://host.docker.internal:8080` and `:5173`, plus `APP_WORKER_CORE_CANDIDATES`) and checks a
   typed address itself — `https:`, or `http:` to this machine only, no user name or password,
   `GET /api/version` and `GET /api/worker/v1/release` with no credential, no redirect followed, 5 s,
   64 KiB — and keeps it as `core-url` in the `worker-state` volume.
2. **Sign in to Claude.** Skipped when `CLAUDE_CODE_OAUTH_TOKEN` is set. Otherwise the worker runs
   Claude's own `claude setup-token` — the run image's CLI, which the `pull-runtime-image` one-shot
   copies into the `claude-cli` volume — under a pty, in a scrubbed environment and a temporary home;
   the page offers Claude's sign-in page and a field for the code Claude shows. The token is checked
   once with Claude and kept as `claude-token` (`0600`) in `worker-state`; *Paste a token instead*
   takes the output of `claude setup-token` run anywhere. Nothing of the CLI's screen is logged.
   While the worker drains for an update (`POST /internal/drain`) it starts no new sign-in (the page
   says *This worker is updating; it will be back in a minute*) — for at most 10 minutes after the
   updater last asked, so an update that gave up traps nobody; a sign-in already running finishes
   and a pasted token is still taken. Your own *Drain* from the page refuses no sign-in. A worker that restarted while you were signing in says so here: sign in again.
3. **Approve this machine.** The device code, large, with *Copy* and **Open the approval page**,
   which opens the core's `/workers/approve?code=…` — the code filled in, every warning and the
   explicit *Approve* unchanged. A new code appears by itself when one expires or is denied. The
   credential is kept in `worker-state`, recorded for that core's origin.

A value set in the environment wins over the page, which says so and refuses to change it there
(`409`). Once connected, the page's *This machine* section offers **Change platform** (deletes the
credential — and, under the default `APP_WORKER_UI_AUTH=none`, the stored Claude sign-in, so a
repointed worker never runs a new core with the old account) and **Sign out of Claude** (deletes
`claude-token`; Claude still lists the token until it is revoked in the Claude account) — both only
while nothing runs. If Claude refuses the token — at the check, or on a run's stream — the worker
stops claiming and the page returns to *Sign in to Claude*. If the core does not answer, the page
names the address and the class (*no answer*, *not the platform*, *certificate*) with *Try now*; if
the worker was revoked, *Connect again* starts a new device flow without a restart.

The worker holds no database, no `APP_SECRET_KEY` and no integration secret, and refuses to start
with either of the first two. Its launcher token is generated at first start. The Claude token
reaches each run's CLI and nothing else. `docker compose exec remote-worker curl -fsS
localhost:8080/readyz` reads `core_handshake: ok` once the core accepted it and `launcher: ok` once
its launcher answers (it is 503 until both; a launcher that does not answer is asked again with
backoff, and the worker's page says so — the page comes up whether or not the launcher does), and
`docker compose exec remote-worker curl -fsS -X POST localhost:8080/internal/drain` stops it
claiming. To log the machine out, revoke it on the Workers screen (or delete `credential` in
`worker-state`). A project whose git integration gives runs a static token or a deploy key runs on a
worker only with `remote_run_credential: allow` on that integration — the project's execution
setting says so when it does not.

**The worker's local page** (WP-292, WP-294). Once connected the page shows the worker's
connection, pause state and slots, each run's project, ticket, title, stage, agent, elapsed time,
tokens and cost (both only once the run reported them), the agent's latest steps and the worker's own
log — with **Pause/Resume**, **Drain** and **Cancel run**, each decided by the core (protocol 2's
`manual-pause` and `runs/:id/cancel`; one `human_actions` row each, `via: worker_ui`, the worker's
user).

- `compose.worker.yml` publishes it **on `127.0.0.1` only** — `127.0.0.1:${APP_WORKER_UI_PORT:-7357}:7357`
  — never on the machine's other addresses; `APP_WORKER_UI_PORT` picks the host port (the page checks
  that its `Host` names it: `localhost`, `127.0.0.1` or `[::1]` with that port, else `421`).
- `APP_WORKER_UI=disabled` starts no listener (the loopback publish then answers nothing).
- **`APP_WORKER_UI_AUTH`** (TD-031's 2026-11-05 no-bearer amendment): `none`, the default, needs no
  token — the worker logs `this worker's page: http://127.0.0.1:7357` at each start. **On a machine
  with more than one OS account, set `token`**: every call then carries a bearer from
  `worker-state/ui-token` (32 random bytes, `0600`; rotate it by deleting the file and restarting),
  the address with the token in its fragment is printed at every start
  (`docker compose logs remote-worker | grep token=`), and a call without it is `401`.
- In both modes there is no cookie and no CORS header, and a change (`POST`) is accepted only with
  this page's exact `Origin`, as `application/json`, and — when the browser sends it — with
  `Sec-Fetch-Site: same-origin` (`403` otherwise); no answer ever carries the Claude token, the code
  or the credential.
- **The residual under `none`**: another OS account on the same machine can reach the loopback port
  and send any `Host` and `Origin` it likes, so it can do what the page does — read the redacted view,
  pause, drain, cancel a run (recorded as the worker's user), sign Claude out, or repoint an idle
  worker (which drops the developer's Claude sign-in rather than carrying it). `token` is the answer
  for a shared machine.
- *Drain* holds the core's pause as a drain's: the worker finishes what runs, takes nothing new, **stays
  up idle**, and its next start clears that pause — only a drain's; a *Pause* survives a restart, and
  a *Drain* pressed while paused leaves the *Pause* as it is (TD-031's 2026-11-05 amendment). The
  audit row's `via` says who asked: `worker_ui`, `worker_ui_drain`, `worker_internal_drain` (the
  updater's or an operator's `POST /internal/drain`) or `worker_start`.
  Stopping the container is not a cancel: the core treats it as a lost worker.
- What the page shows is what the worker uploads (redacted the same way); it is not a confidentiality
  boundary against the machine's owner, who controls the Docker daemon (TD-031's worker-UI amendment).
- **Error reporting** (WP-295), a setting in the page's room: paste a Sentry DSN and *Save* (the
  worker checks it — `https://<key>@<host>/<project id>`, `http:` only to `localhost` — and keeps it
  as `sentry-dsn`, `0600`, in `worker-state`), *Send a test error*, or *Remove*. A change applies
  without a restart. `SENTRY_DSN` in the worker's environment (`.env` beside `compose.worker.yml`)
  **wins**: the page then says so and refuses *Save* and *Remove* (`409`). Each event is the
  worker's own `error`/`fatal` log line — the error's type, its message (at most 1 KiB) and its
  stack, tagged `role`, `worker_id`, `core_url`, `version`, `commit` and `run_id` — redacted by
  the Claude token, each live run's token and credential, the page's token and the `wkr_`
  credential, then the platform's patterns. No transcript, prompt, tool input, project name or
  ticket key is a field of an event; the residual is the core's: a library's error message that
  quotes untrusted text carries up to 1 KiB of it, redacted for secrets but not for meaning.
  The DSN names a host the developer chose: the worker sends its errors there and nowhere else.
- *What this machine takes* and *Take this one* (WP-293, protocol 3; S-26.4, protocol 4 — a
  core accepts `[5, 6]` since protocol 6 (the instance name, S-29.1), so a worker image older than
  protocol 5 must be updated first; its updater follows the core): the owner's
  **claim scope** (every project or named projects) is stored on the core in `workers.claim_project_ids`
  and its **claim policy** (*my tasks and unassigned ones* — the default for a new machine —, *only my
  tasks*, *everything*, *only what I pick*) in `workers.claim_policy` (migration 0108); both only narrow
  the claim. A worker approved before 0108 has no policy and keeps its meaning: *everything*, or *only
  what I pick* if its scope was the old pick-only `[]`. A pick claims one listed run, never jumps a
  project's routing and never takes a task another person owns; picking an unowned task makes the
  picker its owner — the administrator's levers stay the execution mode and *Revoke* (an administrator
  can read a machine's policy on the Workers screen and cannot change it). Each change and each pick is
  one `human_actions` row (`worker.claim_policy`/`worker.claim_scope`, `worker.take_offer`, and a pick
  that assigned `task.owner` with `via: pick`). If every worker of a `workers_only` instance takes only
  its owner's tasks or only what it picks, an unowned task waits for a person to pick it, up to
  `offer_timeout`; the server claimant, when there is one, still takes anything its execution mode
  allows. **Rollback:** a build before 0108 never reads `claim_policy`, so during a rollback every
  machine takes everything its scope allows (BACKLOG 1082).

**The worker updates itself** (WP-287, TD-032 decisions 3, 4 and 6). The `updater` service follows the
core: when it starts, then every minute (`APP_UPDATE_POLL_SECONDS`, default `60`), and at once when the
worker meets a `426`, it reads the core's `GET /api/worker/v1/release` — with the worker credential,
or with none while the worker has none yet (the credential comes at the device approval, after the
Claude sign-in; the verb is public), so a worker that is not set up yet still gets its core's build;
only its reports to the core wait until it is approved, and are sent then — a poll that fails (the core
does not answer or refuses the credential, a registry or Sigstore does not answer) waits twice as long
before the next, up to 5 minutes, and the first that works goes back to every minute — and, when the
four digests there differ from the ones it runs (a set that verified is not verified again while the
core keeps advertising it):

1. **verifies each digest's build attestation** — the provenance `image.yml` attests every published
   image with — **keylessly**, the way `gh attestation verify` does (Fulcio certificate, Rekor entry,
   the certificate's workflow, source repository and ref), against an identity configured **on the
   worker**, never served by the core: `APP_TRUSTED_IMAGE_REPOSITORY` (default
   `ghcr.io/gtfo-ai/platform`; the other three images are its `-launcher`, `-runtime` and `-egress`)
   and `APP_TRUSTED_BUILDER` (default `gtfo-ai/platform/.github/workflows/image.yml@refs/heads/main`).
   The four must be **one build** — one commit — or the set is refused. A digest that does not verify
   is refused, reported to the core and **never pulled**; a registry or Sigstore's trust root that does
   not answer is not a refusal, just asked again at the next poll. A fork sets both variables to its
   own. With either unset the worker refuses to update itself and says which;
2. **refuses a downgrade** to a build attested before the one it runs, unless the core no longer
   serves its protocol;
3. pulls the four images, **drains** the worker (`via: worker_internal_drain`) and waits until it holds
   no run and no Claude sign-in (or its check) is half done — however long the run in flight takes;
   a draining worker starts no new sign-in, so the wait ends;
4. starts a one-shot `update-apply` container **from the new image**, which writes the new build back
   into your install folder — mounted into the updater at `/var/lib/platform/host-bundle`, so a
   Windows folder works too (S-22.21) — your compose file rendered from the template **the new image
   carries** for the new digests, and the four `PLATFORM_*_IMAGE` lines in a marked block of the
   folder's `.env` (your own lines kept; the previous file kept as `.env.previous`, the previous
   compose file in the `updates` volume). It brings the worker up from that folder, so a
   `docker compose up -d` of your own there always runs what the updater last applied, and checks that `/readyz` reads `core_handshake: ok`
   (for a worker not approved yet, `needs_claude` or `logging_in` for 5 s: it waits for a person, as before)
   and `launcher: ok` within 120 s. If it does not, it puts the previous compose file and env file back, brings the old
   build up again and restarts the worker (a drain's hold ends with the process; your own *Pause*
   does not). It then reports the result and recreates the updater last.

The Workers screen shows each worker's last update — *Updated*, *Update rolled back* or *Update not
applied* — with the updater's own words in the row's details; `updates/state.json` in the worker's
`updates` volume names the step a crashed apply reached, and the next updater start rolls it back.
Values your first `up` took from the shell (the Claude token among them) are carried over from the
running containers through the apply's process environment, never written to a file — but only a value
the template has no default for: a setting with a default in the template follows the template; set it
in `.env` to keep your own. The updater is
**root-equivalent on the machine**, as the launcher is: it reaches Docker through its own socket proxy
(`updater-docker-proxy`), which filters by API path and not by project, so keeping to the worker's own
compose project is its code's property — every Compose call names the project. To update by hand
instead, remove the `updater` and `updater-docker-proxy` services, download the compose file again and
`docker compose up -d`. **Each worker's page says which platform it serves** (S-29.1): its tab reads
`<label> — worker`, its header shows the label, the platform's host and the page's port, and its tab icon
is drawn in the label's colour with the label's first letter or digit. The label is `APP_WORKER_LABEL`
when set (in the folder's `.env`; any text, cut to 80 characters), else the platform's own name as its core
says it on the handshake (the organisation's name — a rename shows at the next handshake), else the
platform's host (`agentic.fontai.org` → `fontai`). The name onboarding seeds, `Default organisation`, is
not a name — every platform starts with it and nothing in the product renames it yet (backlog 1645) — so
a platform still called that is labelled, and slugged below, by its host. A second worker on one machine — one per core, for a
person who works with two platforms — has its own project name, `APP_WORKER_CONTROL_VOLUME`,
`APP_WORKER_CACHE_VOLUME`, `APP_WORKER_RUN_NETWORK` and `APP_WORKER_UI_PORT`, all **in its folder's
`.env`**, never only on the shell: each has a default in the template, and a value given only on the
shell goes back to it at the next update, so a second worker would then share the first worker's control
volume, cache volume and run network. **The installers below write them for you** (S-29.2, TD-031's
2026-11-24 amendment): run the second platform's line beside the first and it installs a second,
independent worker in `~/agentic-worker-<platform>` — or `~/agentic-worker-<name>` with `--name` — and
re-running either line repairs its own worker. By hand, the same is: download `compose.yml` into its
own folder, write `COMPOSE_PROJECT_NAME` and the four settings above (and, if you like,
`APP_WORKER_LABEL`) into that folder's `.env`, and `docker compose up -d` there. Two workers on one
Claude token also each find its usage limit by spending a run until S-29.3.

#### One-command install (S-22.20)

The core also serves two installers, public like the compose file and rendered with this core's
`APP_BASE_URL` (TD-031's 2026-11-05 install-scripts amendment; `503 install_script_unavailable` when
that URL has a credential, a query or a character a shell cannot take inside single quotes):

```bash
curl -fsSL https://agentic.example.com/api/worker/v1/install.sh | sh                                   # macOS, Linux
powershell -ExecutionPolicy ByPass -c "irm https://agentic.example.com/api/worker/v1/install.ps1 | iex"  # Windows
```

To read one first: `curl -fsSLo install.sh https://agentic.example.com/api/worker/v1/install.sh && less
install.sh && sh install.sh`. Each checks `docker`, `docker info` and `docker compose version` and names
what to install (Docker Desktop, or Docker Engine on Linux) when one fails; finds this core's worker or
creates `~/agentic-worker` (`--dir`/`-Dir`; a second core's worker goes beside it, below), refusing a
folder it did not make and a project brought up from another folder; downloads `compose.yml` as
`compose.yaml` and writes `.agentic-worker-install` (the core it came from); runs `docker compose up
-d`; waits until `remote-worker` and `updater` run (and are `healthy` if they declare a healthcheck)
and its page (`http://127.0.0.1:7357` for the first worker) answers; and opens it. **What it
changes**: that folder and the compose project's containers, volumes and networks — no sudo, no
service, no PATH or profile edit. Options: `--name`/`-Name` (below), `--core` (another core),
`--no-open`, `--uninstall` (containers only) and `--uninstall --purge` (its volumes, the launcher's
repository cache volume and the folder too); `--uninstall --name <n>` removes that worker only.

**One worker per core on a machine, each in its own folder** (S-29.2, TD-031's 2026-11-24 amendment,
decision 9). Every run first looks for **this core's** worker — a folder whose `.agentic-worker-install`
names this core — in this order: `--dir`, `~/agentic-worker`, `~/agentic-worker-<--name>`, every
`~/agentic-worker-*` folder, and every folder an `updater` container (of any project, in any state)
mounts. The first one found is repaired, as before (a second one is named in a warning); `--dir`
naming another folder does not move it. None found is a **new** install: in `~/agentic-worker` when
that folder is absent (or empty) and Docker has no project `agentic-worker` — so a single worker is
exactly what it was (unless a named worker already binds 7357: then it takes the first free port, written into its `.env`) — and otherwise a **named** one: `--name <n>` (`-Name`; `a-z`, `0-9` and `-`, at
most 24, starting with a letter or digit, and not `dev`, which `pnpm worker:dev` uses), or else the
platform's own slug, which the core renders into the script it serves (its organisation's name,
`Autix s.r.o.` → `autix-s-r-o`, else its host, `agentic.fontai.org` → `fontai` — the host's too for
the seeded `Default organisation`; a rename reaches the next download). A named install gets the folder `~/agentic-worker-<n>` (or `--dir`), the project
`agentic-worker-<n>`, the volumes `agentic-worker-<n>-ctl` and `agentic-worker-<n>-repo-cache`, the run
network `agentic-worker-<n>-run-egress` and the first page port from 7357 that nothing listens on and
no container of any state binds (a stopped worker keeps its port) — each written into that folder's
`.env` outside the updater's block, with `COMPOSE_PROJECT_NAME`, so a `docker compose up -d` there by
hand is the same project; a value you set in the shell wins over the installer's. A `--name` you give
is also written as `APP_WORKER_LABEL`; the platform's slug never is, so a later rename still reaches
the page. A name whose folder another core's worker holds, or whose compose project already exists, is
refused (exit 3) with a sentence naming `--name`; so is a second worker when the core rendered no
slug. **No existing worker is renamed** — its volumes hold its approval and its sign-in: `--name` on
this core's worker writes only `APP_WORKER_LABEL` (which it shows from its next update). What it
cannot find: a worker installed with `--dir` outside the home folder and then `--uninstall`ed
(containers gone, folder kept); a run without `--dir` then makes a new one beside it.

**It never fights the updater.** It installs only a bundle that has the `updater` service, under no
profile, and runs Compose with the variables that would re-pin images or change what the updater
trusts (`PLATFORM_*_IMAGE`, `APP_TRUSTED_*`, `APP_CORE_URL`, `COMPOSE_*`) removed from its
environment. A re-run is a repair. When the core still serves the very images the worker runs —
read from the updater's managed block of `.env` (TD-032 decision 4), else from the file already
there — it replaces `compose.yaml` and runs `docker compose up -d --no-recreate`, which starts what
is stopped and creates what is missing (a removed `updater` included) and recreates nothing. When
they differ, the move is the updater's, after it verifies the build: with containers it only runs
`docker compose start`, and with none it refuses (exit 3) rather than install the core's images
unverified. **One exception:** a worker that is not set up yet — its page
(`http://127.0.0.1:7357/api/local/state`) reads `needs_platform`, `needs_claude` or `logging_in`, and
the updater never applied an update to its `.env` — runs nothing worth keeping, so the installer
installs the served build over it (`docker compose up -d`) and says so. A stopped worker's page
answers nothing, so the installer starts it first and reads the page again once it answers; a page
that refuses the read (`APP_WORKER_UI_AUTH=token`) keeps the rule above. A worker stuck before this
build runs an updater that needs the approval to follow its core, so this re-run is what moves it. It never
writes inside the updater's block of `.env` or touches a volume (except `--purge`), and it refuses
while an update is being applied.

**It keeps the settings you give it** (BACKLOG 1055). A variable the bundle declares with a default
(`${VAR:-default}`) and that is set in the installer's shell — `APP_WORKER_UI_PORT=7400 sh install.sh`,
or `$env:LOG_LEVEL = 'debug'` before the PowerShell one — is written into the folder's `.env` before
the first `docker compose up`, and the installer says in one line which it saved: the updater carries
into a new build only values the template has **no** default for, so one given on the shell alone would
go back to its default at the next update. A line of the same name already in `.env` is replaced where
it stands; the updater's managed block is copied as it is, and the write is refused (exit 3, run it
again) if `.env` changed or an update started applying meanwhile; a new `.env` that `install.sh` writes
is private (0600). On a re-run nothing is recreated, so a changed setting reaches a running worker at
its next update, and the installer says so and waits on the page port the running worker publishes. The list is
read off the bundle the installer downloaded, so it is exactly what that bundle declares — today
`APP_UPDATE_CHECK_SECONDS`, `APP_UPDATE_POLL_SECONDS`, `APP_WORKER_CACHE_VOLUME`,
`APP_WORKER_CONCURRENCY`, `APP_WORKER_CONTROL_VOLUME`, `APP_WORKER_RUN_NETWORK`, `APP_WORKER_UI`,
`APP_WORKER_UI_AUTH`, `APP_WORKER_UI_PORT`, `APP_WORKER_USAGE_PAUSE_DEFAULT`,
`APP_WORKSPACE_MIRROR_MEMORY_MB` and `LOG_LEVEL` — and never the images (`PLATFORM_*_IMAGE`,
`APP_WORKSPACE_GIT_IMAGE`), what the updater trusts (`APP_TRUSTED_*`), `APP_CORE_URL`,
`APP_WORKER_BUNDLE_DIR`, a secret-looking name (one containing `TOKEN`, `SECRET`, `PASSWORD`,
`PASSWD`, `KEY`, `DSN`, `CREDENTIAL` or `PRIVATE`), or a variable the bundle does not declare. A value
with a character other than letters, digits and `_ . : / @ % + , = -` is named and not saved: put it in
`.env` yourself. The token and the DSN have no default, so the updater carries them already.
`APP_WORKER_LABEL` (S-29.1) has an empty default, so it is not in that list: write it into the
folder's `.env` yourself, or give `--name` to a new install (S-29.2), which writes it (a name of
`a-z`, `0-9` and `-` only, so it needs no quoting).

**It refuses a worker that would share another worker's names** (BACKLOG 1056) — one made by hand, or
names set in the shell that another worker already has (a named install's own are its project's,
above). Before it writes
anything, it resolves `APP_WORKER_CONTROL_VOLUME`, `APP_WORKER_RUN_NETWORK` and
`APP_WORKER_CACHE_VOLUME` (the shell, else `.env`, else the bundle's default) and asks Docker for the
labels of what already has those names: a control volume or run network Compose created for another
project, or a repository cache another worker's launcher created (its `com.agentic.instance` label names
that launcher's control volume), refuses (exit 3) with one sentence naming the variable to set — set it
in the shell, and the installer saves it. What it cannot see: an object of that name with no such label
(created by hand), and a cache volume another worker is configured with but has not created yet
(before its first run). A hand-made second worker also needs its own `APP_WORKER_UI_PORT`; Compose's
port conflict says so (an installer's named worker gets a free one).

**Its install is its mark.** An installer knows its own folder by the `.agentic-worker-install` it
wrote, never by Compose's `working_dir` label, which names the updater's mount path
(`/var/lib/platform/host-bundle`) after the first update; the updater's mount names the host folder
outright, so a project whose updater mounts another folder of this machine is refused as someone
else's. A folder without the mark is a new install; a new install never joins a project already on the
machine — beside `agentic-worker` it is a named one (above), and a named one whose project exists is
refused. A named worker's project is the `COMPOSE_PROJECT_NAME` in its `.env`; a folder with none is
`agentic-worker` (every install made before S-29.2).

**Windows** runs the same bundle as Linux containers on Docker Desktop, and updates itself since
S-22.21: the updater reaches the folder through its fixed-path mount, whose `C:\` source Docker
resolves (TD-032's 2026-11-05 decision-4 amendment). One real update on a Windows machine is still to
be measured (V-DA1).

### If `/readyz` is 503

That is a real answer, not a glitch, and the body says which check failed:

```json
{"status":"down","checks":{"database":"ok","migrations":"down","queue":"ok","dispatch":"ok"}}
```

| Check | `down` means | What to do |
|---|---|---|
| `database` | the connection or the `platform_migrations` query failed | look at `docker compose logs db` |
| `migrations` | the schema is **behind** this build (migrate has not run) **or ahead of it by a migration that is not additive** (you rolled the image back across a `contract` migration) | run `docker compose run --rm migrate`; for "ahead", roll the image forward again — migrations are forward-only and an older build must not serve a schema it cannot read. A schema ahead only by additive migrations is not `down`: it is `schema: degraded` (200), § 5 |
| `queue` | pg-boss did not start | the logs name the failure |
| `dispatch` | this process cannot handle every event the build declares consumed, so it refuses to sweep the outbox | see below |

One check is never `down`: **`claimants`** is `degraded` (and `/readyz` still answers 200) only when
no claimant is composed in the process you asked or connected, and an agent run's offer has waited
five minutes — `details.claimants` says `unclaimed` and `oldest_unclaimed_offer` names the run — or
`unknown` (the read failed; the `database` check says why). The `claimants` line itself — `server`,
`workers: <n>` or `none` — is the answer to *who runs agent runs here*. See *The runner, and why it is
a container of its own*, above.

**`dispatch` is the one to know about.** `/readyz` is 503 on every worker role — `all`, `worker`,
`runner` and `indexer` — for as long as the process cannot compose a pipeline — it is honest rather
than broken, and it is the same condition under which the outbox sweep deliberately does not start
([TD-023](decisions/technical/TD-023-config-logging-metrics-otel.md)'s amendment). A stock instance
today **does** compose one, so the check passes. `ROLE=api` runs no dispatcher and omits the check
entirely rather than report it `ok`; since WP-72 it does report `queue`, for the enqueue-only client
it hands commands to the workers through. The API ready beside a worker that is 503 for this reason
is asserted with two processes in `test/e2e/topology/two-processes.e2e.test.ts`.

Two consequences for whatever sits in front of the instance:

- **`/healthz` is the liveness probe.** It never touches the database, so a database blip cannot turn
  into a restart loop. Use it for `restart` policies and for an orchestrator's liveness check.
- **Do not point a reverse proxy's or a load balancer's upstream health check at `/readyz`**, and do
  not give a compose service a `depends_on: service_healthy` condition against it. `ROLE=all` is the
  single-process default and serves the browser application as well as the workers, so a 503 there
  pulls the whole instance out of rotation. `compose.yml` deliberately gates nothing on it.

## 3. What the `app` container serves

One origin, which is the point — the API client and the SSE client both assume it:

| Path | What |
|---|---|
| `/` and every client route (`/projects/…`, `/runs/…`, `/inbox`, …) | the browser application's shell |
| `/assets/*` | its hashed, immutable assets |
| `/api/*` | the authenticated API |
| `/events` | the SSE stream |
| `/webhooks/:provider/:integration_id` | the **only unauthenticated** endpoint; the credential is the signature over the body |
| `/healthz`, `/readyz`, `/metrics`, `/api/version` | the operational surface, served by every `ROLE` |

Every response that carries part of the browser application also carries, and **a reverse proxy in
front must not strip, rewrite or duplicate them**:

```
content-security-policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self';
                         font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self';
                         form-action 'self'; frame-ancestors 'none'
x-frame-options: DENY
x-content-type-options: nosniff
vary: accept-encoding
```

The policy is a measurement of this exact bundle, not a template: it allows no inline script and no
inline style because the bundle has neither. A proxy that injects its own analytics snippet, or a
second CSP header, will break the application in the browser rather than degrade quietly — that is
the intended direction. `frame-ancestors 'none'` and `x-frame-options: DENY` say the same thing to
two generations of browser; keep both.

The app compresses the bundle itself (gzip, and Brotli when the client asks) and sends
`vary: accept-encoding`. If your proxy also compresses, turn one of them off; a doubly-encoded body
is the failure you get for leaving both on.

`APP_METRICS_USERNAME` / `APP_METRICS_PASSWORD` put HTTP basic auth on `/metrics`. They are empty in
`.env.example`, which means **`/metrics` is open** — set them, or keep the port off the public
network.

### Metrics worth an alert

`/metrics` is Prometheus text. Besides the Node process and HTTP metrics, these are the platform's
own, and each is exported **only** by a process that can measure it — a missing series means *this
process cannot answer*, never zero:

| Metric | What it says | Alert on |
|---|---|---|
| `event_dispatch_pending` | events committed and not yet dispatched (worker roles) | a value that keeps growing |
| `event_dispatch_dead_lettered` | events that spent `APP_DISPATCH_MAX_ATTEMPTS` and left the queue — **Settings → Stuck events** names each one, and Home's *Needs you* says how many to an admin (§9) | anything above 0 |
| `notifications_undelivered{planned="immediate"}` | chat notifications nobody received, past `pipeline.outbound`'s whole retry window (about 48 minutes), after every one of the job's three attempts tried to deliver and failed — on a project with the digest off, and for every organisation budget alarm, the recovery pass re-posts each one **once** more under the same idempotency key (WP-84) and nothing retries it after that; an organisation budget alarm whose chat configuration the platform refused (two accounts each naming a channel, Q103) is counted here too; a question or approval notification the platform **withheld** because the question was answered or the approval decided first is not (it was correctly not sent) | anything above 0: a revoked chat token or a refused organisation configuration shows up here, not as an absence of messages |
| `notifications_undelivered{planned="digest"}` | lines held for a digest that has not carried them a day later | anything above 0 |
| `platform_storage_bytes{component="database"}` | `pg_database_size` of the platform's database | growth; see §6 |
| `platform_storage_bytes{component="knowledge_mirrors"}` | the bare git mirrors under `APP_KNOWLEDGE_MIRROR_ROOT` (processes that have it) | the 50 GB mark, as for the database |
| `platform_storage_total_bytes{components="database+knowledge_mirrors"}` | the two lines above summed — exported only when both were measured | the disk you gave the instance |
| `knowledge_mirror_bytes{project_id="…"}` | one project's mirror — the axis you can act on | a project that outweighs the rest |
| `jobs_queued{queue="…"}` | pg-boss jobs ready to run and not yet claimed, per declared queue, `0` included; a timer not yet due is not counted (every role that holds a job client, WP-86). Since WP-276 `stage.execute` ends at the offer, so this is **not** an agent backlog | a queue above 0 for longer than its jobs take: no worker is taking it |
| `jobs_queued_oldest_age_seconds{queue="…"}` | how long the oldest of those has waited; no series for a queue with nothing waiting | a queue whose oldest job keeps ageing |
| `run_offers_open{project="…"}` | open run offers — agent runs waiting for a claimant — per project; no series for a project with none (WP-277) | above 0 for longer than a run takes to be claimed: no claimant is running agent runs |
| `run_offer_wait_seconds{project="…"}` | how long the project's oldest open offer has waited (WP-277) | above 300 — the same condition `/readyz` reports as `claimants: degraded` |
| `workers_connected`, `workers_paused` | remote workers connected to this core (an authenticated worker-protocol call in the last 60 s) and, of those, paused (WP-277, WP-281) | — |
| `webhook_deliveries_rate_limited_total{provider="…"}` | webhook deliveries answered `429` by their integration's rate limit, before any signature check (API roles, WP-87) | a rate that does not stop: somebody is flooding the endpoint, or a vendor's burst is larger than the bucket — its deliveries are being retried, not lost, until the vendor gives up |
| `command_idempotency_claims_unknown{action="…"}` | commands whose process died between claiming their `Idempotency-Key` and recording the outcome, past the in-flight window (`CLAIM_IN_FLIGHT_MS`, `apps/server/src/routes/idempotency.ts`); the key answers `409 idempotency_attempt_unknown` for good (API roles, WP-73) | anything above 0 asks a **human check** of the resource the action names — never a delete of the row, which would let a retry perform the command a second time |

`APP_TRUST_PROXY` decides which peers the app believes `X-Forwarded-For` and `X-Forwarded-Proto`
from. Since WP-280 it takes three forms: `false` (the default — no peer), a **comma-separated list of
addresses and CIDR ranges** (your proxy's address, or your CDN's published ranges — the safe way to
run behind one), or `true` (every peer). Set `true` **only** when a proxy you control terminates TLS
in front and the app's port is unreachable any other way; with it on and the app reachable directly,
a client can forge its own address. A bare number other than `1`/`0` is refused at start-up — Fastify
would read it as a hop count, which trusts whatever the nearest hops claim.

`APP_TRUSTED_CLIENT_IP_HEADER` names the header your CDN puts the real client address in
(`CF-Connecting-IP` behind Cloudflare). It is believed only from a peer `APP_TRUST_PROXY` trusts, and
the worker device flow's limits (at most 20 pending codes per client address, 200 per instance) key
on it — so behind a CDN, list the CDN's ranges in `APP_TRUST_PROXY` and name its header here, or
every developer behind the CDN shares one address's limit.

The core advertises its four images **by digest** to remote workers and names a run package's run and
egress images by them. Since WP-284 it resolves its own: the `sha-<7>` tags of the build it runs
(`APP_COMMIT`) in `APP_IMAGE_REPOSITORY` (default `ghcr.io/gtfo-ai`), asked anonymously of the registry.
`APP_WORKER_IMAGE_DIGESTS` — `platform=sha256:…,platform_launcher=sha256:…,platform_runtime=sha256:…,platform_egress=sha256:…`
— replaces that for a mirror or an air-gapped registry. While neither has an answer, a worker's
`handshake`, `claims`, `release` and `compose.yml` answer `503 digests_unresolved` naming the image (the
device flow still works). Every request to
`/api/worker/v1/`, the device flow's included, must carry `X-Worker-Protocol`; a worker the core does
not serve is answered `426 upgrade_required`.

Both `APP_TRUST_PROXY` and `APP_TRUSTED_CLIENT_IP_HEADER` are among the variables `compose.yml` does not pass through, so they need the override
from §2 to have any effect at all.

## 4. Integrations

An integration is created once for the organisation (a credential and a host), and then **bound** to
each project that uses it. Nothing here is edited on disk: the wizard in the browser does it, and
the [user guide](user-guide.md) walks through it. What the operator owns is the credential.

**A credential never crosses the API** — except a personal notification channel's, below.
`POST /api/integrations` takes, for each secret field, the
*name of an environment variable* that the server reads and seals itself
([TD-020](decisions/technical/TD-020-configuration-and-env-naming.md),
[BD-002](decisions/business/BD-002-open-source-build-in-public.md)). So the flow is:

1. put the credential in the `app` container's environment — a line in `.env`, or a `_FILE` secret
   (`.env` **is** that environment, §2);
2. add that variable's **name** to `APP_INTEGRATION_SECRET_ENV`, a comma-separated allow-list that is
   **empty by default**;
3. create the integration, naming the variable;
4. recreate the containers that read `.env` (`docker compose up -d`) whenever you add a credential
   or change an allow-list — both are read at start-up, and `docker compose restart` keeps the old
   environment (rotation, and the `_FILE` form that avoids this, are below). Measured on Compose
   5.5.1 (WP-132): `restart` kept the old value, and `up -d` recreated exactly the services whose
   environment changed — `app` and `runner`, the two that take `.env`. The runner matters for
   `APP_INTEGRATION_HOSTS` below: it makes a stage's provider calls, and its copy of the list is
   checked at every call.

The allow-list is not ceremony: without it a caller could name `APP_SECRET_KEY` and have the server
seal and store its own master key. A name that is not on the list is refused by name:
`secret_name_not_permitted … Add it to APP_INTEGRATION_SECRET_ENV (declared: none) and recreate the
processes that read it (under compose: `docker compose up -d`; `docker compose restart` keeps the old
environment)`.

**And declare the hosts, or nothing will work.** `APP_INTEGRATION_HOSTS` is the second half of the
same idea and is **also empty by default**: the admin who names a credential *field* never sees the
credential's *value*, so without this list they can point a provider at a host they control and have
the platform deliver the token there — and the audit records that as a successful provider call.
With the list empty, `POST /api/integrations` refuses every host and **no provider call leaves the
process**:

```
integration_host_not_permitted: this deployment does not permit calling "gitlab.example.com".
Add it to APP_INTEGRATION_HOSTS (declared: none) and recreate the processes that read it (under compose: `docker compose up -d`; `docker compose restart` keeps the old environment)
```

**What to put in it: the host of every integration you create, exactly as it appears in that
integration's `base_url` (or Jira's `site_url`), with no scheme, no port and no path.** Hosted
Sentry is `sentry.io`, GitLab.com is `gitlab.com`, a Jira site is `<your-site>.atlassian.net`, and a
self-managed instance is whatever host you type into the form. **A Jira integration with a `cloud_id`**
(an Atlassian service account) also calls `api.atlassian.com`, which its configuration does not
write as a URL — declare it beside the site; the create and every call are refused naming it until
you do. Matching is exact and
case-insensitive, on the **host** only: no wildcard below a name — `gitlab.example.com` does not
admit `api.gitlab.example.com`, and a Loki on `https://loki.example.test:3100` is declared as
`loki.example.test`. Write an internationalised host
in punycode. A single `*` declares the list open, which is a thing to type on purpose. What the list
does *not* check is where a declared host resolves: it is an allow-list of names, not of addresses.

**Personal notification channels are the one exception, and the list still applies**
([BD-036](decisions/business/BD-036-personal-notifications.md), BD-002's and TD-020's 2026-11-30
amendments). An administrator configures each channel — email over SMTP, a Telegram bot, Slack
direct messages — under *Settings → Notification channels* and **pastes** its credential (the SMTP
password, the bot token) once. It is sealed with `APP_SECRET_KEY` in that request, by the same
envelope, and is never readable again: the screen and `GET /api/org/notification-channels` say
*set* and when, nothing more. There is no environment variable and no `_FILE` form for it, and
`APP_INTEGRATION_SECRET_ENV` does not apply. **`APP_INTEGRATION_HOSTS` does, without exemption**:
declare the SMTP server's host, and `api.telegram.org` or `slack.com` for those channels, or the save
is refused `403 integration_host_not_permitted`. One channel per kind; removing one destroys its
credential and keeps its row for the audit; the same kind can then be set up again, as a new channel.
**Email (SMTP)** ships since S-31.2: `host`, `port`, `tls` (`starttls` or
`implicit` — there is no unencrypted mode, TLS 1.2 or later, the certificate always checked),
`username`, `from_address`, `from_name`, an optional `reply_to` (a *Reply-To* address every email of the
channel carries, for example a team inbox; the platform never reads replies) and the password (at least
8 characters). Its setup guide —
on the card, and in `packages/integrations/src/providers/smtp/setup-guide.md` — covers Gmail with an
app password, Amazon SES, Mailgun and Postmark. Email reaches a person only at an address they
**verified** (*Settings → Session → Verify your email*, a link Better Auth signs with
`APP_SECRET_KEY`, valid one hour, sent over this channel), so set the channel up before anybody
verifies; the bootstrap administrator's address counts as verified. Each person may ask for a link
once a minute and five times a day, and the whole organisation thirty times an hour. Better Auth's
own `POST /api/auth/send-verification-email` is not served, and its hook sends only when a signed-in person asks through *Verify your email*. **Send test** on the email card sends a
real message to the administrator's own verified address. Every send — the test, a verification
link — is one row of the audit (`integration_actions`, action `send_notification`), which names its
purpose and never the message.
**Slack direct messages** (`slack-dm`) ship since S-31.4. A `slack-dm` channel's host is fixed at `https://slack.com/api` (not settable), so
`slack.com` must be declared even if nothing else names it. Its save makes two `auth.test` calls
through the executor — the pasted token's and the organisation's Slack chat account's — and refuses
`409 slack_workspace_mismatch` when the two workspaces differ (a linked Slack member id names a person
only in its own workspace), or `409 slack_workspace_unverified` when either cannot be asked; a refused
save keeps no live channel and no credential. The Slack app needs its **Messages tab** on (read-only):
the shipped manifest has it since S-31.4, and an app created from an older one is edited and
**reinstalled** (`packages/integrations/src/providers/slack-dm/setup-guide.md`). No new scope:
`chat.postMessage` to a user id needs `chat:write` only, as Slack documents it — the live measurement
is open in `docs/TODO.md`. **Send test** on the Slack card sends the administrator a real direct message at their linked Slack account. At every send the channel asks Slack again which workspace each live Slack chat account is in, and sends nothing when its saved workspace is no longer that one, or when a chat account cannot be asked.

**Telegram ships** (S-31.3; its setup guide is on the card): declare `api.telegram.org`, create the
bot with BotFather, and paste its username and token. The platform reads the bot's messages by
**polling** Telegram (`getUpdates`), never through a webhook, so it needs no public URL — and it
polls only for the 30 minutes after a person presses *Connect Telegram*, from the process that serves
`/webhooks/*` (`ROLE=api` or `ROLE=all`), one process per channel at a time under a PostgreSQL
advisory lock held on one extra connection of its own (outside `APP_DB_POOL_MAX`). Do not give the
bot a webhook: Telegram refuses `getUpdates` while one is set, and the server logs a warning naming
it. Slack direct messages (S-31.4) arrive in the next version.

**Upgrading an instance that already has integrations**: add this variable before you restart, or
every provider call — including the pipeline's — is refused until you do. The refusal names the host,
so the log line tells you what to declare.

```ini
# .env
GITLAB_TOKEN=glpat-…                      # the tool-native name the CLI would use
APP_INTEGRATION_SECRET_ENV=GITLAB_TOKEN,JIRA_API_TOKEN,JIRA_WEBHOOK_SECRET
APP_INTEGRATION_HOSTS=gitlab.com,acme-example.atlassian.net
```

```bash
docker compose up -d                      # recreates app and runner, which both read .env
```

### Creating one: the Integrations screen, or the API

**Since WP-30 the browser can do this.** The Integrations screen's **New integration** opens a
four-step wizard (provider, configuration, credentials, test connection), and *Test connection* is in
every integration's `···` menu and on its own page. Since WP-100 the wizard offers the providers this
build ships and, for the one you choose, asks for a name, each field that provider **requires**
(GitLab's and Loki's `base_url`, Jira Cloud's `site_url` and `user_email`, Sentry's `organization`,
Slack's `channel` — labelled in words, *Site URL*, with the key in the field's hint) and, for each
credential field, the **name of the environment variable** the server should read it from — never
the value. The field list comes from the server
(`GET /api/integrations/providers`), read off each provider's own schema. (Until WP-30 no screen
called `POST /api/integrations` at all — PROGRESS backlog 55 — and until WP-100 the form sent an
empty configuration that every provider refused at the first test — backlog 328.)

**The create checks the configuration before it stores anything.** A document the provider's schema
refuses — a required field missing, a key the provider does not declare, a value of the wrong shape —
answers `400` with the code `invalid_integration_config` and names each key path; no row is written.
An integration created before WP-100 whose configuration would not load shows the refusal on its row
(and `/test` answers `409 invalid_integration_config`); **Edit configuration** repairs it, which is
`PATCH /api/integrations/<id>` with `config` (keys to set) and `remove` (keys to delete), checked the
same way as the create. Both forms offer the provider's **optional** fields too, each with a control
of its type — a true/false choice, a number, a comma-separated list, a list of values — and an
optional field left empty is not sent, so the provider's default applies (WP-114).

**Rotating a credential.** Make the new value readable under a name on `APP_INTEGRATION_SECRET_ENV`
— which form, and whether that needs the container recreated, is the next paragraph — and press
**Replace credentials** in the integration's `···` menu — `POST /api/integrations/<id>/secrets` with
`{"secret_refs": {"<field>": "<VARIABLE>"}}` and an `Idempotency-Key`. The server reads and seals the value exactly as the create
does, **deletes** the old sealed row, keeps the fields you did not name, and resets the health to
*unknown*; press **Test connection** afterwards. A retry under the same key re-seals nothing.

**For a credential you will rotate, use a `_FILE` companion** ([TD-020](decisions/technical/TD-020-configuration-and-env-naming.md)).
The two forms are read differently (`environmentSecretSource` in
`apps/server/src/queries/onboarding-queries.ts`): a **plain variable** is read from the process's
environment, which is fixed when the container is created, while for `<NAME>_FILE` the **path** is
fixed but the file is read again on every create and every re-seal, and wins over the plain variable.
So:

- with `<NAME>_FILE` (declare `<NAME>` on `APP_INTEGRATION_SECRET_ENV` once), rotation is: write the
  new value into the file and press **Replace credentials** naming `<NAME>` — no restart;
- with a plain variable, an edit to `.env` reaches nothing until the container serving the API is
  **recreated** — `docker compose up -d app`, not `docker compose restart app`, which keeps the
  environment the container was created with
  ([compose `restart`](https://docs.docker.com/reference/cli/docker/compose/restart/)). A re-seal
  pressed before that seals the **old** value again — the response does not tell you so — and a
  variable that is new to the process answers `400 missing_secret`. Adding a name to
  `APP_INTEGRATION_SECRET_ENV` needs the same recreate, whichever form you use.

How the file reaches the container (a bind mount, a Docker secret) is your compose override's, and
so is making sure the container sees the new contents before you re-seal; **Test connection**
afterwards is the check that it did. The two paths were read off the code, not measured against a
running instance.

**Retiring an integration.** **Retire** in the integration's `···` menu, confirmed in a dialog — `DELETE /api/integrations/<id>` — deletes the
integration's sealed credentials and keeps the row, marked retired, because the audit names it for
every call it made. It is refused while a project binds it (`409 integration_bound`, naming the
projects — unbind it first) and while a run credential it minted has not expired and was not
confirmed revoked (`409 integration_has_live_credential`; wait for the revoke or the expiry), and
while it is the organisation's chat account (`409 integration_is_organisation_default`; change
*Organisation settings* first). A
retired integration is never loaded and refuses every change; its name stays taken.

The API is still there, and it is what a script uses:

```bash
BASE=http://localhost:8080

# 1. sign in, keeping the session cookie
curl -sS -c cookies.txt -X POST "$BASE/api/auth/sign-in/email" \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"…"}'

# 2. create it. `secret_refs` maps a provider's credential *field* to the **name** of the
#    environment variable the server should read — never to a value.
curl -sS -b cookies.txt -X POST "$BASE/api/integrations" \
  -H 'content-type: application/json' \
  -H "Origin: $BASE" \
  -H 'x-requested-with: XMLHttpRequest' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"type":"git","provider":"gitlab","name":"GitLab",
       "config":{"base_url":"https://gitlab.example.com"},
       "secret_refs":{"token":"GITLAB_TOKEN"}}'
# → 201 {"id":"…","provider":"gitlab","name":"GitLab"}
```

The two extra headers are not optional and the API says so if you omit them: every mutating request
needs a trusted `Origin` **and** `x-requested-with`, which is the cross-site guard; omitting one
answers `403` with the code `cross_site_request` and a sentence naming the missing piece — for
example *"cross-site request refused for POST /api/integrations: Origin (absent) is not a trusted
origin"*. `Idempotency-Key`
is required on the three commands that *create* something, so a retry is not a second integration.

Then bind it to a project — in the wizard's step 1, or on the project's own settings page
(`/projects/<key>/settings`), which mirrors every wizard step (product/18). Both places also map a
ticket tracker's **lifecycle** (WP-182; the user guide's § 1, *The ticket lifecycle*): each slot is a
pick list of the statuses `GET /api/projects/<id>/ticket-statuses` reads from the tracker through
the binding (a maintainer's read, one provider call per load), and the save checks every name
against the same read — `422 lifecycle_status_unknown` naming the slot, or `503
lifecycle_statuses_unavailable` when the tracker cannot be read, with nothing written in either case.
The block's `assign_owner` switch (S-26.3, Jira Cloud only; **on by default** since TD-031's second
2026-11-26 amendment, off only when saved as `false`) writes an owner a person set on the platform — a
manual **Start**, *Take it*, *Assign…*, a pick on their worker's page — back to the ticket's assignee;
a worker's automatic pickup is never written back, so the tracker keeps the binding's account for it; it is the lifecycle form's third switch, **Assign the owner in
the tracker** (S-26.8a, a maintainer's, saved with the lifecycle), and the binding's account needs
*Assign Issues* (the Jira setup guide, step 2).

**A ticket a person finishes cancels its task** (S-28.14): the block's `on_ticket_closed` is `cancel`
by default — a live task whose ticket moves to a finished status (`lifecycle.closed`, or the
tracker's Done category) is cancelled automatically, never at QA or Ready for merge, never once its
merge request merged, and its merge request is never touched (the cancellation says so). `stop`
(escalate to *Needs you*, the behaviour before S-28.14) and `ignore` remain; a binding that saved
`stop` keeps it, and one that never chose follows the new default with no migration. After the
upgrade the recovery pass re-reads every live task's ticket once, so a task an earlier release
stopped for its finished ticket is cancelled without anybody clicking.

### The five providers that ship

Each has its own setup guide, written for the provider's own screens — scopes, tokens, webhook
configuration, and what the platform does and does not do with each. They are served in the product
at **Integrations → the provider → Setup guide**, and they are the same files here:

| Provider | Type | Inbound webhook | Guide |
|---|---|---|---|
| GitLab | git hosting | yes | [`packages/integrations/src/providers/gitlab/setup-guide.md`](../packages/integrations/src/providers/gitlab/setup-guide.md) |
| Jira Cloud | task management | yes | [`packages/integrations/src/providers/jira-cloud/setup-guide.md`](../packages/integrations/src/providers/jira-cloud/setup-guide.md) |
| Slack | chat | yes | [`packages/integrations/src/providers/slack/setup-guide.md`](../packages/integrations/src/providers/slack/setup-guide.md) |
| Sentry | error tracking | no | [`packages/integrations/src/providers/sentry/setup-guide.md`](../packages/integrations/src/providers/sentry/setup-guide.md) |
| Loki | logs | no | [`packages/integrations/src/providers/loki/setup-guide.md`](../packages/integrations/src/providers/loki/setup-guide.md) |

This guide does not repeat them.

**Manual CI jobs the platform starts (S-28.7).** A project may tell the platform to start some of
the CI jobs its pipeline holds until somebody starts them (*Rules & limits → Manual CI jobs*, the key
`pipeline.ci.manual_jobs`, project settings only). The platform starts such a job with the GitLab
integration's own token, through GitLab's *Run a job* API (`POST /projects/:id/jobs/:job_id/play`),
so that token's account needs the `api` scope — the integration already has it — **and the right to
run the job**: GitLab lets an account run a manual job only when it may merge to the job's branch
(the **Developer** role is enough for an unprotected `agentic/*` branch), and a job that deploys to a
protected environment only for an account on that environment's *Allowed to deploy* list. When
GitLab refuses (`403`), the task page says *Could not start codeception: the platform's GitLab
account may not run it. Start it in GitLab, or give the account permission.* and that job waits for
a person on that attempt. GitLab rate-limits manual job runs (`429` with `Retry-After`); the
platform retries the start as every provider call. A trigger job (one that starts another pipeline)
is never started by the platform. Every start is an `integration_actions` row with the action
`play_job`.

**The platform merges (S-28.15, TD-038).** A project whose administrator sets *Who merges* to *the
platform* (`policies.merge.by: platform`, project settings only — a repository file may only say
`person`) has the platform merge a task's merge request at Ready once every check holds at that
moment. The GitLab integration's account must then be in **Allowed to merge** on the target branch
(GitLab answers `401` otherwise, and a person merges); on a fast-forward or semi-linear project it
may ask GitLab to rebase the merge request, which needs push rights on the `agentic/*` branch
(`403` otherwise). Each merge is one `merge_merge_request` and each rebase one
`rebase_merge_request` row in `integration_actions`, and each attempt a row of `task_merges`
(migration 0119). The platform never approves, never sets auto-merge and never changes a project or
branch setting; the default is *a person*, so an upgrade changes nothing.

**Whose CI an agent's push runs (M32).** GitLab runs a merge request's pipeline as the identity that
pushed. For an agent's branch, that is the **run credential's** identity: the bot user of the project
access token the platform minted, or a static token's user. A job's `CI_JOB_TOKEN` gets *"the same access
level as the user that triggered the pipeline"*, and reaching another project also needs that project's
job token allowlist to admit the pulling project
([GitLab: CI/CD job token](https://docs.gitlab.com/ci/jobs/ci_job_token/)). Suppose a pipeline pulls a base
image, a package or a template from **another** project, and works in a person's pipeline because that person
is a member there. On an agent's push it then fails with `insufficient_scope` or `403`, because the agent's
identity is not a member of that project. The platform's CI gate reports the failure. Since S-32.1 it
escalates such a failure after one Developer attempt that changes nothing: the same jobs failing on the same
head park the task in *Needs human* at once, and the brief asks you to re-run the pipeline or push a fix before
you retry the CI gate (TD-040). The repository cannot
fix it, so check the other project's job token allowlist and give the pipeline's identity access in GitLab:

- **A project access token's bot cannot be given that access.** Its bot user is a member of its own project
  and *"cannot be … added directly to any other groups or projects"*
  ([GitLab: project access tokens](https://docs.gitlab.com/user/project/settings/project_access_tokens/)).
  This is the platform's minted run credential.
- **A service account can.** A **top-level group** service account *"can be invited to any group or project
  on the instance"*, and an instance one is added like a person. A *project* service account is confined to
  its own project. Service accounts exist on every tier, Free included since GitLab 18.11
  ([GitLab: service accounts API](https://docs.gitlab.com/api/service_accounts/)). Using one's token as the
  platform's static run credential (`run_credential: static`, section 10) is `[unverified]`; see
  `docs/TODO.md`.
- **Or let the pipeline authenticate itself.** A deploy token with `read_registry` reads the images of its
  project's registry. A group deploy token applies to every project of the group
  ([GitLab: deploy tokens](https://docs.gitlab.com/user/project/deploy_tokens/)). Store it as a masked CI/CD
  variable of the pulling project and log in with it before the pull. The pipeline then works the same
  whoever pushed.

### The webhook URL

For a provider with an inbound half, an integration's **Setup guide** tab (its page under
**Integrations**, or **Setup guide** in its `···` menu) shows the URL to paste into the provider, with a **Copy** button — the same value the API publishes as the
`webhook_url` field of `GET /api/integrations/:id/setup-guide`. It is built from `APP_BASE_URL`:

```
<APP_BASE_URL>/webhooks/<provider>/<integration_id>
# e.g. https://agentic.example.com/webhooks/gitlab/0193c0de-...-...
```

Two things it does **not** claim. It is not a promise that this instance is reachable from the
provider — that is `APP_BASE_URL`'s business and yours. And it is published only for a provider that
has an inbound half in this build: Sentry and Loki get none, because pointing a Sentry webhook here
would deliver to something that consumes nothing.

`/webhooks/*` is the one unauthenticated endpoint in the product. The credential is the signature
over the request body, so the body reaches the handler unparsed, and an unverified delivery is
refused and **stored nowhere** — a dedup key an unauthenticated caller can choose is a key it can
poison. A verified delivery is stored with its headers and payload **redacted** (GitLab's legacy
scheme sends the binding's own webhook secret in `X-Gitlab-Token`). Each integration has its own rate
limit on this endpoint (WP-87): past it a delivery is answered `429` with `Retry-After` **before**
its signature is checked, stored nowhere, and counted on `webhook_deliveries_rate_limited_total`. The
bucket is generous (a burst of 120, then 10 a second) and per `app` process.

**No public URL?** A task-management binding can **poll** instead (WP-87): set `poll_enabled: true`
(and, if 60 seconds is not right, `poll_interval_seconds`) in the binding's configuration — or, for
every project the account serves, on the integration itself, where **Edit configuration** offers both
as typed controls (WP-114). The
platform then asks the provider for the binding's pick-up rule on that interval, and each ticket it
finds is treated exactly as a webhook's match; each poll also re-reads the tickets of the binding's
running tasks, so an edit to a ticket the status mapping has moved off a **status** pick-up rule
still reaches its task (WP-110). A binding can have both — a ticket seen by the webhook and by a
poll is started once. What a poll does not carry (comments, the ticket linter's *created* event) is
listed in the Jira setup guide's step 5.

**A labelled ticket starts only from a starting status** (since S-28.4). Every task-management
binding — with or without a lifecycle block — starts work only from the statuses its lifecycle's
`start_from` lists, or, absent, the tracker's *To Do* category, and never from one its `closed` list
(absent: the *Done* category) names. **This changed the behaviour of existing bindings on upgrade**:
a ticket that still carries the pick-up label in an *In Progress* or *Done* status is no longer
started. Intake records each skip as `ticket.intake.skipped` with the reason `status_not_startable`
and the status. The Jira setup guide's step 5 has the JQL the poll now sends.

A **GitLab** binding can poll its merge requests the same way (WP-110): the same two keys in its
configuration, and a `project` to list. A poll turns each merge request into the events a webhook
would have sent — a new or reopened one, an update, a merge, a close — so review-only mode starts
and a task learns that its merge request merged. A merge seen by the webhook and by a poll is one
merge. Approvals, review comments, finished pipelines and default-branch moves are **not** in a
merge-request listing. A GitLab binding with **no webhook secret at all** — neither
`webhook_secret_token` nor `webhook_signing_token`, so no delivery can reach it — is **poll-only**, and
its polls make two more reads (WP-123): the head of the project's stored **Default branch** (WP-142 —
never GitLab's own default; changing the setting resets the comparison, so the next poll records no
move), so a task waiting at QA or Ready is re-checked for conflicts when it moves, and the comments on each merge request waiting at QA or Ready
(at most twenty per poll), so a reviewer's comment returns the task to Implementation. A binding
with a webhook secret makes neither read: its webhook carries both — and since WP-148 its push hook
is judged against the stored **Default branch** too, whatever GitLab's own default says. Saving a
project's bindings again keeps each unchanged binding's poll position (its cursors and the last head
read, WP-148); a binding to a different integration starts fresh. Approvals stay webhook-only
(they count toward review time and change nothing else); the GitLab setup guide's step 3a lists the
rest. One setting, `APP_POLL_SWEEP_INTERVAL_MS`, bounds how long a lost poll of either kind waits.
**A finished pipeline is not polled either, so the CI gate waits for it itself** (WP-136): on a
poll-only binding it asks GitLab for the merge request's head pipeline every 30 seconds for its first
five checks and every minute after, until `pipeline.limits.ci_timeout_minutes` (default 60, 10–1440,
settable in `.agentic/config.yml`) has passed since the task entered the gate. A pipeline that is
still **pending or running** at the timeout is waited for past it (BD-034): one read every five
minutes, up to 24 hours from the gate's entry, and only then is the task parked. A `manual`
pipeline, or no pipeline at all, parks the task *Needs human* at the timeout with a brief naming
that key. A binding with a webhook secret waits the same way and
up to the same timeout (since 2026-11-26: five checks 30 seconds apart parked every task whose
pipeline took longer than about two and a half minutes); the pipeline's own event settles the gate the
moment it arrives, and the gate's re-checks are the safety net for a webhook that was lost. A resume after a pause keeps the gate's clock; a hand-back at `ci_gate` restarts it.
A task the wait parked is **resumed by its pipeline** when the pipeline's result arrives later on a
binding with a webhook (BD-034's follow-ups): the gate is entered again and judges it — green moves on,
red goes to the CI-fix loop. A poll-only binding hears no late result, so that task waits for a person.
**What the platform retries before it asks a person** (BD-034). Every other gate that has no answer
yet waits by time, backing off from 30 seconds to 5 minutes: 60 minutes for the provider to compute
mergeability, 24 hours for a custom gate's declared event. A provider that does not answer a gate is
asked again for 24 hours. A run that could not start is retried 8 times over about 35 minutes. A run
that ended before the model took a single turn is re-planned 6 times over about 47 minutes. A run whose
`runner` was stopped is handed back 5 times, a usage limit is re-planned 3 times, and a lost worker's
run is re-planned 3 times. Only past those bounds is the task parked, and the brief says what was tried.
Since BD-034's follow-ups: a provider call a person waits on (marking a merge request ready, starting
its pipeline, posting a review or a lint, the dependency check, a resume's head check, the review-comment
window) is retried for about five hours, backing off to every 15 minutes — but a provider that
**refuses** it (a credential, a permission) parks the task after three tries, as before. A re-plan lost
to a process that stopped is re-planned by the recovery pass; a stage job that keeps failing because a
provider or the database does not answer is re-enqueued for about four hours; and a write that loses a
race with another writer is retried six times, backing off, before anyone is asked. The queue options
of an existing installation are moved by `migrate` (a *queue migration*, logged as `queue_migrations`).

## 5. Upgrade

Migrations are **forward-only** and applied under a PostgreSQL advisory lock, so the order is always
the same: stop serving on the old code, migrate, start the new code.

**Which image to upgrade to.** This project ships continuously
([TD-019](decisions/technical/TD-019-release-engineering.md)'s amendment of 2026-09-16): every push
to `main` is reviewed, verified and published to GHCR on `amd64` and `arm64` as `sha-<7>`, `edge`
and `latest`. So **pull `latest`, or pin a `sha-<7>` tag** — `latest` is the newest push to `main`
and `sha-<7>` is one exact commit, which is what to pin when you want the upgrade to be a decision
rather than a schedule. **Version tags** (`X.Y.Z`, and the moving `X.Y` and `X`) are cut by the same
workflow once the maintainers switch versioning on: each is a copy of one push's `sha-<7>` image at
the same digest, never a separate build, and its GitHub Release says whether the upgrade needs a
migration. Until the first `vX.Y.Z` release exists nothing published carries one — pin a `sha-<7>`.

```bash
cd agentic
git pull                                  # or: export PLATFORM_TAG=latest (or sha-<7>) and pull the images
docker compose build                      # skip when you pulled published images
docker compose stop app runner            # stop serving on the old code; db keeps running
docker compose run --rm migrate           # forward-only, advisory-locked, idempotent
docker compose up -d                      # recreates app, runner and launcher on the new image
curl -fsS localhost:8080/readyz
```

**Open browser tabs** keep the previous version's page until they are reloaded. Since WP-154 each
page carries the commit it was built from (`APP_COMMIT`, the same build argument `GET /api/version`
reports), and a tab whose server now reports a different commit shows *The platform was updated —
reload this page* rather than a schema error. An image built without `APP_COMMIT` (a checkout's
`docker compose build`) reports none, and its tabs then show the error as they always did.

The `stop` line is what makes the commands do what the sentence above says. Without it the old `app`
and `runner` keep serving while `migrate` runs, and a migration that builds an index (0071 does, with
a plain `create index`: each migration runs in one transaction, so it cannot be `concurrently`)
blocks writes to that table until the build finishes — a writer waits rather than fails, because no
`lock_timeout` or `statement_timeout` is set. WP-115 measured those builds at 38 ms and 71 ms on its
largest data sets (PROGRESS backlog 307 and 312); a larger installation waits longer. Stopping the
two processes that write turns that into a short outage you chose. **Stopping `runner` with an agent
run in progress is safe** (WP-144): on the stop it stops taking new work, interrupts each run it holds,
ends it `failed` with the reason `shutdown` and the cost it had measured (nothing measured is recorded
as nothing, never as $0), charges that once, and queues the same stage (or the same ask) to start again
30 s later — on whichever `runner` is up by then, here the one the block above starts. The task stays
at its stage and never waits for you. What is lost is the interrupted run's work that it had not pushed:
the new run starts from the task's branch. **Twice per stage**: the third time one stage entry is
interrupted this way the task goes to *Needs human* with a brief naming the stops, so a runner that
keeps being stopped under one stage is shown to a person rather than retried for ever. Measured: a live
session in a real run container (the launcher check, a CLI that never answers the interrupt) was
handed back in **5.7 s** including the launcher removing its container — the runner's 5 s grace for the
interrupted turn's result is most of it, and the budget is 10 s inside the 30 s shutdown deadline;
through two server processes on one database the whole stop returned in 16 ms with a CLI that answers
at once. Before WP-144 the same stop was still waiting **60 s** later (WP-133) and again more than 80 s
later when re-measured, until the deadline ended the process. A **`docker kill`, an OOM kill or a crash** is unchanged:
nothing ends the run in that process, its lease (five minutes) lapses, and the lease sweep ends it
`lease_expired` and moves the task to *Needs human* (WP-47).

**`app`, `runner` and `db` stop gracefully as well** (WP-133). Each has a `stop_grace_period` in
`compose.yml`: 45 s for `app` and `runner` (their own 30 s shutdown deadline plus a margin — if you
raise `APP_SHUTDOWN_TIMEOUT_MS`, raise both with it) and 30 s for `db`, whose fast shutdown was measured
at 0.2 s idle and 0.8 s with all of its shared buffers dirty. With nothing in flight each stopped in
0.2 s with exit code 0, so the graces cost a stop nothing; before them Docker Desktop gave each about
three seconds, which is too short for a draining server and is a crash for PostgreSQL if its
checkpoint is still being written.

**The launcher's stop waits up to a minute, and that is deliberate** (WP-132). On a stop the launcher
finishes what it is doing — creating a run's workspace, exporting one, removing one — before it exits,
so a run the runner was starting is finished and answered — or, when the runner has already stopped (a whole-stack `stop` or `down`, or the upgrade block above), removed rather than left on the Docker host. Compose stops the launcher before the socket proxy it depends on, so the drain still reaches the daemon; that order is read off `depends_on`, not measured. `compose.yml` gives the `launcher`
service `stop_grace_period: 60s` for it: a create measured 11.7–12.6 s from the signal to the answer, and a
launcher with nothing in flight stopped in 0.2 s, so the grace costs you nothing unless something is in
flight. Do not shorten it, and do not stop the launcher with `docker stop -t <n>` or `docker kill`: on
Docker Desktop 29.8.1 a service with no grace of its own was given about **three** seconds (measured,
not the documented ten), and a stop that cuts a create short leaves that run's container, network and
helper for the runner's recovery pass to remove later.

`docker compose up -d --build` builds, runs `migrate` and starts the new `app` in one step — `app`
waits for the `migrate` service to exit 0 (`condition: service_completed_successfully`) — but it was
not measured whether it stops the old `app` before `migrate` runs, so run the `stop` line first if
you use it.

**Take a dump first.** A migration is forward-only, so there is no down-step to run if one goes
wrong:

<!-- pre-upgrade-dump:start -->
```bash
docker compose exec -T db sh -c 'pg_dump -Z1 --username="$POSTGRES_USER" "$POSTGRES_DB"' > pre-upgrade-$(date +%F).sql.gz
```
<!-- pre-upgrade-dump:end -->

It is the same format `db-backup` writes — gzipped plain SQL, `pg_dump -Z1` — so § 6 *Restore*
restores it: copy it to `backup.sql.gz` and run that block. The command exits non-zero when
`pg_dump` fails, so check it before you go on.

**Upgrading past the build that introduced deadlines (WP-56).** Questions and plan or budget
approvals that were open before it have no deadline. The recovery pass (the
`APP_INTAKE_RECONCILE_INTERVAL_MS` timer) gives each its first one **counted from the pass, not from
when it was asked** — the project's `question_timeout`, `1 working day` by default, on the working
calendar — so nothing that was waiting on the day of the upgrade expires at once. A **take-over**
has nowhere to store such a deadline, so one held for more than five working days on the day of the
upgrade moves to needing a human on the first pass; the workpad keeps its branch and resume command.

**Upgrading past the build that limits each person's tasks (S-28.6).** Two admission rules change
at once, applied to the next task the platform starts (nothing already running is stopped):

- **A person now has at most 3 owned tasks in flight by default** — their tasks that are active, sent
  back, or waiting for an answer or an approval, across every project. Before, only the project's
  limit (5 in the pipeline by default) bounded them, so a person who owns many tickets will see
  some wait in *Queued* with *Waiting for a place: … owns 3 tasks in flight*. An unowned task is
  bound by the project's limits only. The organisation sets the default **and** the highest number a
  person may choose for themself with `pipeline.wip.max_tasks_per_owner` in the organisation's
  policies (`PATCH /api/org`, `{"pipeline": {"wip": {"max_tasks_per_owner": 5}}}`); a project may set
  a lower one in its own configuration; each person sets their own on the Workers screen's *Your
  limit* (an administrator for anyone, `PUT /api/org/users/:id/task-limit`), up to the
  organisation's value. With no organisation value a person may choose up to 200.
- **Paused tasks and tasks at *Needs you* no longer hold a place in a project's pipeline**
  (`max_tasks_in_pipeline`), so a project whose queue was held by stopped tasks starts queued ones
  after the upgrade, at the next event the scheduler hears.

Migration 0114 adds the nullable `users.max_tasks_in_flight`; it is additive.

**Upgrading past the build that recovers lost reminders (WP-108).** A question or approval open on
the day of the upgrade that was never reminded about — open before reminders existed, given its
first deadline by the pass above, or whose reminder timer was lost — is reminded **once** on the
first pass after its halfway point, as long as its deadline has not passed; one already past its
deadline is not reminded, it is escalated as before. So a project with old open questions may post
a burst of *"still unanswered"* reminders shortly after the upgrade.

**Upgrading past the build that polls merge requests (WP-110).** The smallest `APP_DB_POOL_MAX` rose
by one — **24** for `ROLE=all` (from 23) and **22** for `worker`, `runner` and `indexer` (from 21) —
because the merge-request poller is one more job worker. A process below its number refuses to start
and names it (the `ROLE` table in §1), and once `migrate` has applied 0068 the old image is no help, so check
the value **before** you upgrade: a stock `.env` (`25` since this build, `24` before) already meets it;
an installation that set `APP_DB_POOL_MAX` to exactly the old minimum must raise it by one. The same
holds for every later build that adds a job worker: the floor table above moves with the code, so read
it against your `.env` on each upgrade (PROGRESS backlog 371).

**Upgrading past the build whose stage job ends at the offer (WP-276).** The smallest `APP_DB_POOL_MAX`
rose by one again — **25** for `ROLE=all` and **23** for `worker`, `runner` and `indexer` — for the
server claimant's run (`APP_RUNNER_CONCURRENCY`, default 1, one connection each); a stock `.env` ships
`26`. An agent run now waits as an **offer** between the stage job and the claimant, so
`jobs_queued{queue="stage.execute"}` no longer means *agent stages are waiting*: read
`run_offers_open{project}` and `run_offer_wait_seconds{project}` for that, and `/readyz`'s `claimants`
line (`server`, `workers: <n>` or `none`; degraded only when an offer waited five minutes with no
claimant). A run still in flight when the old build stopped is ended by the lease sweep, which since
this build waits `APP_LEASE_SKEW_GRACE` (120 s) past the lease before it acts.

**Upgrading past the build that re-reads stored repository readings (WP-121).** Before it, the copy of
a project's `.agentic/prompts/` files the platform stores was redacted by the pattern rules only, so a
credential the platform holds — committed to a prompt file in a shape no rule knows — could still be in
it and reach every run of that project. Migration 0073 marks every such stored reading, and from then
on **no prompt text of a marked reading is given to any run or shown anywhere**. The process that runs
the knowledge index (`ROLE=all`, `worker` or `indexer`) re-reads every marked project **once, at
start**, eight at a time in the background — the same read an index run makes, through the knowledge
mirror — and replaces the reading with one redacted by every credential the platform holds. Expect
one `pattern-redacted repository readings read again` line per batch. A project whose repository
cannot be read then (no `APP_KNOWLEDGE_MIRROR_ROOT`, an unreachable remote) keeps **no** prompt text
until it can: a `warn` line names it, the project's settings page says why under *Project prompt
files*, and its stages run without their prompt files. Fix the cause and press **Re-read now** (or
`POST /api/projects/:project_id/config/refresh`); the next index run of the project does the same.
One cause is **not** the project's: an organisation chat account whose credentials no longer decrypt
(a changed `APP_SECRET_KEY`, a damaged `secrets` row) withholds the prompt files of **every** project.
Since WP-157 that is said once — on the account's row under **Integrations** and as one banner on
Home for a maintainer or admin. Re-seal its credentials there (or retire the account), then
re-read the projects.
The platform cannot un-leak a credential already committed to a project's history — rotate it.

**Upgrading past the build that renamed the poll sweep variable (WP-123).** `APP_TICKET_POLL_SWEEP_INTERVAL_MS`
is now **`APP_POLL_SWEEP_INTERVAL_MS`** — it has governed the merge-request poller's sweep as well as
the ticket poller's since WP-110, and the old name said tickets. The old name is **still read for one
release**: set alone it applies, and every start logs a `warn` naming the new one; set beside the new
name it is ignored (the new one wins) and the `warn` says so. Rename the line in your `.env` now — the
release after this one stops reading the old name, and a value under it then silently falls back to the
default of a minute. The same build adds migration 0074 (`bindings.mr_poll_default_head`, the
last-seen default-branch head of a poll-only GitLab binding); its first poll after the upgrade reads
the head and records no move.

**Upgrading past the build that gave each instance its own network (WP-126).** `compose.yml` used to
name its default network `agentic` outright, so every compose project started from the file on one
Docker host joined that one network, and the `db` name on it could answer with **another project's
database**. The network is now the project's own: **`agentic_default`** on a stock install (compose's
`<project>_default`; with `docker compose -p <name>` it is `<name>_default`). Make this one upgrade
with the **old** `compose.yml` still in place, and with no agent run in progress:

```bash
cd agentic
docker compose down                       # no -v: removes the containers and the `agentic` network, keeps every volume
git pull                                  # then the steps at the top of this section
docker compose run --rm migrate
docker compose up -d
```

**If you already pulled the new `compose.yml`**, the same order still works with one more line —
`docker compose down` with the new file removes the containers but no longer knows the old network:

```bash
docker compose down                       # the containers; `agentic` stays
docker network rm agentic
docker compose run --rm migrate
docker compose up -d
```

Do **not** run `run --rm migrate` (or `up -d`) first on Compose v5.5.1: it stops `db`, removes
`agentic` and then fails to start `db` with *"could not find a network matching network mode
agentic"*, so the migration never runs; `docker compose up -d --force-recreate` recovers that state,
after which `run --rm migrate` succeeds. Compose 2.38.2 instead recreates the containers on the new
network and leaves `agentic` behind for you to remove. Both measured on a minimal two-service project
making exactly this change, and the sequence above was clean on both versions. **Anything you attached to
`agentic` by name** — a reverse-proxy container, a `docker network connect agentic …`, another compose
file declaring `agentic` as an `external` network — must name `agentic_default` instead.
`agentic-run-egress` keeps its global name on purpose (the launcher is handed it by name), so two
instances on one host still share that one network; only their launchers and the run objects they
create join it.

**Upgrading past the build that removes orphaned run containers (WP-103).** Since that build the
runner's recovery pass removes a run container nobody holds — a create a killed launcher never
answered, a run whose process died — but it finds them by a label, `com.agentic.instance`, that
**older builds never wrote**, so an orphan left by an earlier build is never listed and stays on the
Docker host until you remove it. (Until WP-132 the platform's own short-lived helper containers —
`export-<run>`, `ctlempty-<run>`, `ctlrm-<run>` — did not write it either, so one left by a launcher
that died while it ran is in the same position.) The launcher's retention sweep uses the same label (WP-157): a
workspace **volume** made before WP-103 is no longer removed when its three days are up, and neither is a
`hold-<run>` volume made before WP-132 once its workspace is gone. Remove them by hand: list them with
`docker volume ls --filter label=com.agentic.role=workspace` (or `=retention_hold`) and an empty
`com.agentic.instance`. Once, after the upgrade, list every run container with that label
beside it:

```bash
docker ps -a --filter label=com.agentic.run \
  --format '{{.Label "com.agentic.run"}}  {{.Label "com.agentic.instance"}}  {{.Names}}  {{.Status}}'
```

A row whose **second column is empty** was made by a build before WP-103 — or, when its name starts
with `export-`, `ctlempty-` or `ctlrm-`, by a build before WP-132. The upgrade restarted the
runner, so no run of the old build is still being driven: each such run id is an orphan. Remove what
it left — its run container and egress sidecar, its network and the sidecar's configuration volume:

```bash
RUN=<run id from the first column>
docker rm -f $(docker ps -aq --filter "label=com.agentic.run=${RUN:?set RUN first}")
docker network rm "run-${RUN:?}"
docker volume rm "egress-${RUN:?}"
```

Measured against an orphan made by the build before WP-103 (a create its launcher never released,
then the launcher stopped): it was exactly two containers (`ws-<run>` and `egress-<run>`, both
running), one network (`run-<run>`), two volumes (`egress-<run>`, `ws-<run>`) and the run's
directory on the control volume, none of them carrying `com.agentic.instance`; the three commands
left only `ws-<run>`. Leave that one: it is the run's workspace, kept for its retention window like
every finished run's and removed by the launcher's retention sweep. The run's control directory
(its token and sockets) is removed by the same sweep once no container carries the run's label —
read off the code, not measured here. **If another instance shares this Docker host** and still runs
a build before WP-103, its live runs look the same in this list: remove only run ids that are not
live there.

### What a failed migration looks like

The `migrate` service writes one JSON object per line and exits non-zero:

```json
{"level":"error","msg":"invalid database configuration","error":"Error: invalid database configuration: DATABASE_URL is required (or set DATABASE_URL_FILE to a file holding it)"}
{"level":"error","msg":"migration failed","error":"getaddrinfo ENOTFOUND nosuchhost"}
```

The two lines are the two exit statuses, and they need different actions. Exit **2** —
`invalid database configuration` — means the configuration did not parse and **nothing was
attempted**. Exit **1** — `migration failed` — means it got as far as the database; the message is the
driver's or PostgreSQL's own. Each migration is applied in its own transaction, so the failed one left
nothing behind and everything before it is applied and recorded.

`app` will not start either way (compose holds it on `service_completed_successfully`), and if you
start it anyway `/readyz` reports `migrations: down`. Fix the cause and re-run
`docker compose run --rm migrate`. Re-running is safe — an applied migration is recorded and skipped,
which a healthy re-run says out loud:

```json
{"level":"info","msg":"migrations complete","applied":[],"already_applied":19,"pgboss_schema_version":40,"duration_ms":60}
```

**Rolling the image back without rolling back the database works only across additive
migrations** ([TD-032](decisions/technical/TD-032-automatic-updates-and-migration-classes.md)
decision 2). Every migration from 0092 on declares a class in its first line, and `migrate` records
it in `platform_migrations.class`: `additive` means the previous build's code still works on the
schema after it; `contract` means it may not. An older build that finds migrations it does not know
reads their recorded classes:

- **Every one `additive`** — it **starts**, logs a `schema_ahead_additive` warning naming them, and
  `/readyz` answers 200 with `"schema":"degraded"` in `checks` and `"schema":"ahead_additive"` in
  `details`. That is a code-only rollback, and it is safe to leave running until you roll forward.
  One exception: a build from before S-27.2 cannot parse a stored `ci.pipeline.held` event (a
  GitLab pipeline held at a manual job), so its dispatcher dead-letters that event and escalates the
  task it was for to *Needs you* (BACKLOG 1494) — roll forward, or retry those tasks after it.
- **Any one `contract`, or any one from before 0092** (its class is `null`, read as `contract`) — it
  **refuses to start**.

This holds only for builds that carry the amended guard: an image labelled
`org.platform.schema-guard=2` (`docker image inspect --format '{{json .Config.Labels}}' <image>`, or
the first line of `docker compose run --rm migrate apps/server/src/migrate.ts --plan`, which prints
the image's three labels — the arguments after the service name replace its command, so the script
is named again).
A build from before it refuses **every** unknown migration, additive or not. `migrate --plan` is
read-only — it applies nothing and takes no lock — and its second line lists the migrations it would
apply with their classes and says how the database reads to that build's guard (`known`,
`ahead_additive` or `ahead`), so you can read whether an upgrade is additive before you run it.

A refused build writes one line to stderr naming the migrations, with the class each was recorded
with, and exits — so there is no `/readyz` to read here, because the container is not up. `docker
compose ps` shows `app` as `Exited (1)` and `docker compose logs app` ends with the line below — one
line, wrapped here, naming whichever migrations the newer build had added:

```
this build does not know 1 migration(s) the database has applied: 0094_the_newer_build_added_this
(contract). The database is newer than the code and not every one of them is additive (TD-032):
roll forward to the build that applied them, or restore the pre-upgrade dump — migrations are
forward-only and serving traffic against a schema this build has never seen is how a rollback
corrupts data (docs/operator-guide.md § 5).
```

That refusal is deliberate, and it is the whole recovery procedure. Two ways out, and only two:

- **Roll the image forward** to the build that applied the migrations it names — set `PLATFORM_TAG`
  back to that version and `docker compose up -d`. Nothing is lost; the rollback simply did not
  happen.
- **Restore the dump you took before the upgrade**, which takes the database back to a schema the
  older image knows: set `PLATFORM_TAG` back to the version the dump was taken with, copy
  `pre-upgrade-<date>.sql.gz` to `backup.sql.gz`, and run § 6 *Restore*'s block (it checks the dump
  with `gzip -t`, stops the writers, recreates the database, loads it with `gunzip -c … | psql`,
  and ends with `docker compose up -d`, which recreates the containers on the tag you set). Everything written since that dump is gone, which
  is why the dump is taken *before* the upgrade and not after the trouble starts.

## 6. Backup

The database is the only thing that must be backed up. Everything else in the instance is either a
cache, a live credential, or already somewhere else.

### Scheduled dumps

`db-backup` is behind a compose **profile**, so it does not run unless you ask for it:

```bash
docker compose --profile backup up -d db-backup
```

It writes a compressed dump to the `backups` volume on `BACKUP_SCHEDULE` (`@daily` by default) and
keeps `BACKUP_KEEP_DAYS` / `_WEEKS` / `_MONTHS` generations. **Its PostgreSQL major must equal
`db`'s** — `pg_dump` refuses a server newer than itself, and a backup service that cannot back up
fails the same way every night into a log nobody reads. Both pins are in `compose.yml` and a test
refuses a bump that moves one without the other.

**A stop waits for a running dump.** `docker compose stop` (or `down`) during a dump lets it finish
and then exits 0, for up to the service's `stop_grace_period` of **120 s**; an idle `db-backup`
stops at once. A dump that outlasts the grace is killed (exit 137) and leaves a **truncated**
`last/app-<time>.sql.gz` beside the good dumps — `gzip -t` refuses it — while `daily/`, `weekly/`,
`monthly/` and every `*-latest` link still point at the previous complete dump. So copy from a
`*-latest` link, and if your database takes longer than two minutes to dump, raise the grace in
`compose.yml` (the measurement is in the comment there; PROGRESS WP-227). An explicit
`docker compose stop -t N` or `down -t N` replaces the grace with `N`. At host shutdown, systemd
stops the Docker daemon after its own `TimeoutStopSec` (90 s by default), which is shorter than
the grace — not measured here; raise that too if a dump must survive a reboot.

Copy the dumps off the host; a volume on the same machine is not a backup:

```bash
docker compose cp db-backup:/backups ./backups
```

### Restore

A `db-backup` dump is **gzipped plain SQL** (`.sql.gz`): the image's defaults are
`POSTGRES_EXTRA_OPTS=-Z1` and `BACKUP_SUFFIX=.sql.gz`, read off the pinned digest, and `compose.yml`
overrides neither. So it is restored with `gunzip` and `psql`, as the image's own README does
(<https://github.com/prodrigestivill/docker-postgres-backup-local#restore-examples>), never with
`pg_restore`, which refuses it (*"input file does not appear to be a valid tar archive"*, exit 1).

Put the dump you are restoring in the current directory as `backup.sql.gz`. To take the newest one
straight off the `backups` volume, copy a `*-latest` link with `-L` (without it `docker compose cp`
copies the link itself, not the dump):

```bash
docker compose cp -L db-backup:/backups/last/app-latest.sql.gz backup.sql.gz
```

Then run the whole block. Each line runs only if the one before it succeeded, so a paste stops at
the first failure:

<!-- restore-block:start -->
```bash
gzip -t backup.sql.gz &&
docker compose stop app runner launcher db-backup &&
docker compose exec -T db sh -c 'dropdb --username="$POSTGRES_USER" --maintenance-db=postgres --force "$POSTGRES_DB" && createdb --username="$POSTGRES_USER" --maintenance-db=postgres "$POSTGRES_DB"' &&
gunzip -c backup.sql.gz | docker compose exec -T db sh -c 'psql --username="$POSTGRES_USER" --dbname="$POSTGRES_DB" --quiet --output=/dev/null -v ON_ERROR_STOP=1 --single-transaction' &&
docker compose up -d &&
docker compose start db-backup
```
<!-- restore-block:end -->

What each line is for:

1. **`gzip -t` first, while the database is still whole.** A dump cut by a stop (above) is a
   truncated file under a real name; `gzip -t` refuses it (*"unexpected end of file"*) and nothing
   after it runs.
2. **Stop every writer and the backup service.** `app` and `runner` both write the database (since
   WP-53 the runner is a second writer — its jobs, its runs' transcripts and leases), the launcher
   serves the runner, and a `db-backup` left running could dump the half-restored database and make
   it the next `*-latest`. Naming `db-backup` is harmless on an instance that never started it.
3. **Drop and recreate the database** through the maintenance database. A plain dump carries no
   `DROP` statements, so restoring over the live tables collides with every object they hold.
   `--force` ends any session still connected.
4. **Load the dump** with `ON_ERROR_STOP` and `--single-transaction`: the first error stops `psql`
   and rolls the whole load back, so a failed restore leaves an empty database and stopped services
   — never a half-restored one serving traffic. Fix the cause and run the block again.
5. **Start the services again with `up -d`, not `start`.** `start` reuses the existing containers
   and never re-reads `PLATFORM_TAG` (measured: with the tag changed, `start` brought `app`,
   `migrate` and `launcher` back on the old image), and `app` depends on `migrate`, which runs
   again either way. So on a rollback (§ 5), a `start` would run the **newer** image's `migrate`
   and move the restored database forward again; `up -d` recreates every container whose tag
   changed and runs the older `migrate`. Set `PLATFORM_TAG` **before** you run the block.
   `start db-backup` brings the backup service back if you run it, and does nothing if you do not.

`node scripts/restore-check.mjs` runs exactly this block, read from this page between its markers,
against a dump the pinned `db-backup` image made **and** against one § 5's pre-upgrade line made
(read from its own markers), and compares every table's row count and the applied migrations with
each dump (PROGRESS WP-228); `.github/workflows/image.yml` runs it on every push and pull request
against the image it has just built (WP-237). The sentence was `stop app launcher` until
WP-135 (PROGRESS backlog 433), and the block ran `pg_restore` until WP-228 (backlog 633).

### What is deliberately **not** backed up

| Volume | What is in it | Why not |
|---|---|---|
| `knowledge` | one bare git mirror per project (`APP_KNOWLEDGE_MIRROR_ROOT`, TD-026) | a **cache** of the project's git repository; the platform re-clones it. The knowledge base itself lives in the project's repository — that is the whole of [BD-012](decisions/business/BD-012-knowledge-in-repo.md) |
| `agentic-ctl` | one directory per live run, holding that run's control socket and token | **live credentials** with the lifetime of a run. Backing them up copies secrets out of their scope, and restoring them restores nothing: the runs are gone |
| `exports` | take-over export tarballs | the **user's** artefacts, served to them at `GET /api/runs/<run>/export.tar` (the `app` container reads the volume through `APP_WORKSPACE_EXPORT_DIR`) and **removed after 14 days** by the launcher's retention sweep — the taken-over workspace's own window (WP-44, Q93). The branch is on the git host either way |
| `agentic-repo-cache` | the launcher's per-project bare mirrors | a cache, re-created on the next run |

### Disk: the database and the mirrors

Two things grow on the instance's disk and they grow for different reasons, so the storage gauge
reports them as **two lines under one total** (§3): the **database** grows with the platform's own
activity (transcripts, events), and the **knowledge mirrors** grow with the size of your projects'
repositories — one bare clone per project, appearing on that project's first index run (TD-026). A
single monorepo can outweigh a year of transcripts.

A mirror is a cache ([BD-012](decisions/business/BD-012-knowledge-in-repo.md)): deleting one costs
its project a full re-clone on its next index run and nothing else. `APP_KNOWLEDGE_MIRROR_MAX_BYTES`
puts a ceiling on their total; **unset, the default, there is none**. When set, after each index run
the mirror **used least recently** is removed until the total is under it — by last use, never by
age, because the oldest mirror is often the most active project's, and never one used within the
last hour. The run that crosses it logs `knowledge mirror evicted` per mirror, and
`knowledge mirrors are over APP_KNOWLEDGE_MIRROR_MAX_BYTES` when every remaining one is in use.
Choose the ceiling from `knowledge_mirror_bytes`, not from a guess.

And one thing to know at teardown time: `docker compose down -v` removes every volume compose
declares, `agentic-ctl` included (measured on a full instance: containers, volumes and networks all
gone). It does **not** remove `agentic-repo-cache`, because compose never declares it — the launcher
creates it itself (`#ensureVolume`), since it only ever mounts it into helper containers. That volume
appears the first time a run happens, so finish a teardown with
`docker volume rm agentic-repo-cache` and ignore a "no such volume" on an instance that never ran
one.

The two PostgreSQL images each declare `VOLUME /var/lib/postgresql`, and `compose.yml` covers that
path with a `tmpfs` in `db` and in `db-backup`, so neither creates an anonymous volume and `down -v`
leaves nothing behind even after a recreate (measured). `db`'s data is not there: it is in `db-data`,
mounted at `/var/lib/postgresql/data` with `PGDATA` inside it, which is unchanged. An instance
started before `db` had its `tmpfs` still has the one empty anonymous volume its first `db`
container got; compose keeps carrying it into every recreated container. To drop it once, list
`docker volume ls -qf dangling=true` first, then run `docker compose up -d --renew-anon-volumes db`.
That **recreates `db`**, so the stack loses its database for a few seconds: do it in a maintenance
window, or with `app` and `runner` stopped as the restore block above does. It never touches the
named `db-data`, which is where the data is. Then list the dangling volumes again and
`docker volume rm` only the one that newly appeared — the others may belong to other projects on the
same daemon. (Or remove that one volume after your next `down -v`.)

## 7. Security posture

The honest version, in one place.

**Who sees which project** (BD-035, TD-022's visibility amendment). The four roles decide what a person
may **do**; a second rule decides what they **see**. An organisation `admin` sees every project. Anybody
else sees the projects their workers that are not revoked take (`workers.claim_project_ids`; a machine of
every project means every project), their `project_members` rows, and the projects of their unfinished
owned tasks — or every project when they have no worker and no membership. The server enforces it: a
hidden project, and its tasks, runs, artifacts and shadow batches, answers `404` exactly as a missing id
does; every list and aggregate (projects, inbox, agents, statistics, the audit log's project rows, an
integration's `used_by` and refused deliveries) leaves it out; and the `org` event stream drops its frames
per connection, with the set re-read at every subscription change and at least once a minute. It is a
**focus filter, not a confidentiality boundary**: anybody at `member` or above can widen their own machine
on **Workers** (whose card lists every project they may run in) and see the project again. A `maintainer`
is narrowed like a `member` (Q136), and a newly approved machine starts at every project (Q135). The rule
is one function, `apps/server/src/auth/visibility.ts`, over one statement.

**The Docker socket is in exactly one container, and it is not the platform's.**
`docker-socket-proxy` is the only service with `/var/run/docker.sock` bound, read-only. It exposes a
filtered Engine API (`CONTAINERS`, `NETWORKS`, `VOLUMES`, `IMAGES`, `INFO`, `POST` on; `EXEC`,
`BUILD`, `SECRETS`, `SWARM` and the rest off) on an `internal: true` network that **only** `launcher`
joins. The `app` container — which serves the API, the SSE stream and the unauthenticated webhook
endpoint — has no socket, no `DOCKER_HOST` and no route to the proxy. That arrangement is what bounds
the blast radius of a remote code execution in the API process, and it is enforced in the code too: a
test refuses any Docker client constructed outside `apps/launcher`
([TD-021](decisions/technical/TD-021-workspace-isolation.md)'s amendment).

What `EXEC: 0` does and does not buy, measured: with `CONTAINERS` and `POST` on, the proxy still
admits `POST /containers/<id>/exec` (201 — an exec instance is *created*) while
`POST /exec/<id>/start` and `GET /exec/<id>/json` are 403. A compromised launcher can create an exec
it can never run or read.

**Everything runs as uid 1000.** `platform-base` and the three images built on it (`platform`,
`platform-launcher`, `platform-runtime`) declare `USER agentic`, uid **1000** — the upstream Node
image's own uid, renamed rather than replaced so the *number* stays single-valued.
`platform-egress` deliberately declares **no** `USER`: it has an `agentic` account at uid 1000 and
the uid is stated where the container is created, so an image that would otherwise start as
nobody-in-particular cannot look configured. A run container gets uid 1000, `cap-drop ALL`,
`no-new-privileges`, a read-only root filesystem, a `/tmp` tmpfs and memory/CPU/pid limits; the
egress sidecar gets uid 1000 and `cap_drop: ALL`.

**A run has no route to the network except through its own proxy.** The run container sits on a
per-run `internal: true` network; the egress sidecar is the only container bridging that to anything,
and it allows only the model host (`APP_MODEL_EGRESS_HOSTS`), the project's git host and — for a run
that may install from a lockfile (developer, reviewer, acceptance tester, discovery) — the package
registries you declare in `APP_RUN_REGISTRY_HOSTS`, which is empty and therefore closed by default.
A project's own configuration cannot add a host. *(Until WP-82 this said "the hosts the project's
configuration lists"; `.agentic/config.yml` has never had a key for one.)*

**No integration credential is inside a run container.** The SDK runs on the platform side and spawns
the CLI in the container over a per-run control socket; git gets a run-scoped token from a credential
helper that asks back across that socket — the `runner` answers it, for the run's own git host and
only while the run is live — and the token is never in the container's environment. The token is
readable by code in the run for the run's lifetime (BD-025 §3 permits it), is `read`-only for a
read-only stage, and is revoked when the run ends. Integration secrets are encrypted at rest with AES-256-GCM
under `APP_SECRET_KEY`, and the read API strips every provider-declared credential field from what it
publishes.

**Agents run their commands without asking** ([BD-025](decisions/business/BD-025-config-trust-and-command-policy.md)'s
2026-10-06 amendment). Nobody watches a run, so a command the policy would have asked about runs in
the sandbox above, and the run's transcript records each one as *unattended: ask allowed in the
sandbox*. Still refused: the block list, a command line the platform cannot parse, arguments that hand
a command another program, and the git boundary — a push anywhere but `origin agentic/<branch>`, a
remote other than `origin`, git configuration of a remote, credential, hook or SSH command, and the
credential helper itself. To refuse every unlisted command instead, set `commands.unattended: deny`
in the organisation settings (`PATCH /api/org`) or a project's. The git boundary reads command lines;
what bounds a run that spells git another way is that its credential is answered for the project's
git host only — **not** for the repository path on that host, so a static run token that can reach
other repositories there can reach them from a run (PROGRESS backlog 481). Prefer a minted token or a
deploy key, which the provider scopes to the project.

**All external text is untrusted.** Ticket bodies, merge-request comments, model output, log lines
and knowledge documents are rendered as text — the browser application has no
markdown-to-HTML step at all — and are put into a prompt only inside a delimited data block with a
per-prompt random nonce ([BD-022](decisions/business/BD-022-external-text-is-untrusted.md)).

**What is not done**, so you can decide whether it matters to you:

- The platform terminates plain HTTP. **TLS is yours** — put a reverse proxy in front, and read §3
  before you configure it.
- `/metrics` is unauthenticated unless you set the two variables in §3.
- Open registration is off (`APP_ALLOW_SIGNUP=false`) and should stay off on anything reachable from
  the internet; administrators add people with **one-time invite links** (Settings → People →
  Users → *Invite people*, TD-022's 2026-11-26 amendment). A link carries the role its account gets, works
  once, expires after 1 hour to 30 days (24 hours by default) and can be revoked until it is used.
  It is a bearer credential while it is pending: share it over a channel you would share a password
  on, and prefer the shortest validity that works. The token is in the URL's fragment, so it never
  reaches your proxy's access log; the database stores only its SHA-256. The email a person types
  there is not verified — the platform has no mailer — and is only their sign-in name.
- The redistribution terms of two bundled binaries — the `claude` executable and Atlassian's `acli` —
  are **unverified**. See [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md), which states it
  rather than assuming it, and gives the build argument that replaces `acli` with your own copy.

## 8. Provider mode: `api` or `local`

[BD-004](decisions/business/BD-004-claude-only-provider-modes.md) gives two ways to pay for the
model. The default is `api`: set `ANTHROPIC_API_KEY` in `.env`. The alternative is a Claude Code
subscription, and it is an **override file, not a profile**:

```bash
docker compose -f compose.yml -f compose.local.yml up -d
```

with `CLAUDE_CODE_OAUTH_TOKEN` set. The override changes the `app` **and `runner`** services that
already exist; `COMPOSE_PROFILES=local` would start a *second* app on the same port, because a
compose service without `profiles` always runs. Local mode changes only which credential the platform
authenticates with — it does **not** mount your Claude binary or config into a run, because a run
container is given no host mount at all.

Both modes run the **same** pinned `claude` binary, inside the per-run `platform-runtime` container;
what differs is the credential the run's environment carries. Measured against that image at WP-53:
with no credential the CLI answers *"Not logged in · Please run /login"*, and with
`CLAUDE_CODE_OAUTH_TOKEN` set it authenticates with it (a bogus one answers *"401 OAuth access token
is invalid"*, which is a different message from a bogus `ANTHROPIC_API_KEY`). A process in `local`
mode without the token composes no agent runner and names the missing credential in its start-up log
— which is the same shape every other absent collaborator gets, rather than a start-up failure that
would also stop the API.

**What a `local`-mode instance was measured to do, without a credential** (WP-133). No real token was
used; every reading below took an obviously fake `CLAUDE_CODE_OAUTH_TOKEN`.

- **It runs agents.** Until WP-133 it did not: the `runner` composed no agent runner and logged
  `CLAUDE_CODE_OAUTH_TOKEN` as missing *while its environment carried it*, because the composition
  dropped the value on the way to the check. Now `docker compose -f compose.yml -f compose.local.yml
  up -d` with the token and the launcher pair (`APP_LAUNCHER_URL`, `APP_LAUNCHER_TOKEN`) in `.env` gives
  an `app` and a `runner` that report healthy, a launcher listening on its control plane, and a runner
  whose log says *"this process runs agent stages"* and never *"composed without an agent runner"*
  (`node scripts/compose-stock-check.mjs`, its `local` leg). The `app` service still runs none, by
  design.
- **The token reaches a run by name, and nowhere else.** A run's environment is
  `CLAUDE_CODE_OAUTH_TOKEN` and nothing else (no `ANTHROPIC_API_KEY`), the name is handed to that
  run's redactor, and the value was found in no service's log line and no database row of that
  instance.
- **Nothing the run asked for was refused.** The pinned `claude` (2.1.267), run through the launcher
  in a real run container with the stock egress list (`APP_MODEL_EGRESS_HOSTS=api.anthropic.com` plus
  the run's git host): **every host the CLI asked for is on the run's list; none was refused**, and the
  API answered the fake token **401** twice (*"Failed to authenticate. API Error: 401
  Invalid bearer token"*) before the CLI gave up, 2.3 s after starting
  (`node scripts/launcher-control-plane-check.mjs`, the `backlog 137 (local)` records). The limit: the
  sidecar logs a refused host but not an allowed one, so this shows nothing was refused, not which
  allowed hosts were used (the 401 shows `api.anthropic.com` was). So the shipped list is enough to
  **authenticate**. What the CLI contacts *after* a successful
  authentication could not be measured without a real token. **WP-140's pre-flight measures it**: with
  `CLAUDE_CODE_OAUTH_TOKEN` exported in your shell, `DOCKER_HOST=unix:///var/run/docker.sock node
  scripts/launcher-control-plane-check.mjs --real-model` runs the pinned `claude` for **one** turn
  (*"Reply with the single word OK."*, no tools, two minutes) on the check's own throwaway fixture — no
  database, no GitLab, no Jira — and its sidecar alone logs at `LogLevel Connect`, so it lists the
  hosts it **allowed** as well as the ones it refused (with a fake token it saw `api.anthropic.com`
  alone). The turn counts toward your plan's usage limits; the cost it prints is what the CLI
  *reports*, not what you are billed. The flag without the variable, or the variable without the
  flag, is refused before anything starts, and the token's value is asserted absent from the check's
  own output, the runner's record and the launcher's and proxy's logs. If your first run fails, the sidecar's
  log names any host it refused (`Proxying refused on filtered domain "<host>"`), and
  `APP_MODEL_EGRESS_HOSTS` is where you would add it.
- **A wrong or expired token fails the run, named.** The run ends with *"the CLI gave up after
  retrying the model API 2 times (api_retry) and the model API answered HTTP 401, so the provider
  failed or refused the requests"* as its error (measured on the run's outcome; the task's path from
  there is the ordinary one for a failed run). Fix the token in `.env` and recreate
  (`docker compose -f compose.yml -f compose.local.yml up -d`).

**A subscription token is billed to the plan, not to an API balance.** Anthropic's documentation of
`claude setup-token`: *"This token authenticates with your Claude subscription and requires a Pro,
Max, Team, or Enterprise plan. It can only make model requests"* — and the token is valid for one year
([Claude Code authentication](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token)).
So the platform's runs spend the same usage limits your own Claude Code sessions do, and a run that
meets the plan's limit should fail with the status the API answered, named the same way — inferred
from the 401 case above, **not measured**. **What a run costs in `local` mode is the platform's
estimate, not the CLI's figure** (read off the code, WP-135): the runner labels every `local`-mode
run's cost an estimate (`is_estimate`, `packages/infrastructure/src/runner/claude-runner.ts`), and
the ledger then prices the run's **token usage** from the `price_list` table rather than taking the
reported total (`packages/domain/src/cost/ledger.ts`), keeping the CLI's figure beside it. So the
budgets count list-price dollars for tokens your plan does not bill per token, and a model with no
price row gets no ledger row. **Not measured**: what the CLI reports under a subscription token,
and whether the model ids it reports match the seeded price rows — no subscription run has been made
from this build. *(Until WP-135 this paragraph said the ledger records whatever the CLI reports.)* Leave
`ANTHROPIC_API_KEY` unset in `.env`: the CLI prefers an API key over `CLAUDE_CODE_OAUTH_TOKEN` when both
are present (same page, *Authentication precedence*), which is why `compose.local.yml` blanks it.

## 9. Day-to-day

```bash
docker compose logs -f app                 # structured JSON; LOG_FORMAT=pretty for a terminal
docker compose ps
docker compose restart app
docker compose down                        # stop, keep the data
docker compose down -v                     # …and delete it; then: docker volume rm agentic-repo-cache
```

`LOG_LEVEL` (`trace`…`silent`) and `LOG_FORMAT` (`json`, `pretty`) are read at start-up. Logs carry
`request_id`, `task_id`, `run_id` and `trace_id` where they apply. **Set `SENTRY_DSN` (or
`SENTRY_DSN_FILE`) to report errors** to a Sentry project — off when unset (WP-295). Its value is a
DSN, `https://<key>@<host>/<project id>` (`http:` only to `localhost`); anything else stops the
start with a message naming the variable, not the value. What is reported, and what never is:

- **Fed by the process's own `error` and `fatal` log lines only** — no auto-instrumentation, no
  HTTP, console or uncaught-exception hooks of the SDK (an uncaught error is logged, and that line is
  reported).
- **Each event carries** the error's type, its message (at most 1 KiB) and its stack frames (file,
  function, line and column only), and
  the tags `role`, `core_url` (`APP_BASE_URL`), `version`, `commit` and, when the line names one,
  `run_id`. Every other field — host name, contexts, breadcrumbs, request data, the line's other
  fields — is dropped.
- **Redacted before it is sent** — in `beforeSend` and again at the transport, which also holds the
  SDK's own internal errors: `APP_SECRET_KEY`, the whole `DATABASE_URL` and its password, the
  launcher token, every run credential the process minted, the
  model credentials, the metrics and bootstrap passwords (each of at least 8 characters), then the
  platform's credential patterns. An integration's own credentials are covered by the patterns
  only (backlog 1043). No transcript, prompt, tool input, project name or ticket key is a field of
  an event. The residual: a library's error message that quotes untrusted text carries up to
  1 KiB of it, redacted for secrets but not for meaning.

**OpenTelemetry export is not built**: no source reads `OTEL_EXPORTER_OTLP_ENDPOINT` (backlog 885).

`APP_WORKING_DAYS`, `APP_WORKING_HOURS` and `APP_HOLIDAYS`, read in `TZ`, are the **working calendar**
every deadline the platform holds a person to is counted on (WP-56): a blocking question expires after
the project's `pipeline.limits.question_timeout` (default `1 working day`, BD-006) and moves the task
to needing a human; a plan or budget approval never expires (BD-006's 2026-11-07 amendment, S-27.1),
and its at most five chat reminders are paced by the same timeout on the same calendar; and a taken-over task escalates after
**5 working days with no command from the person holding it** (product/19 §19; since WP-44 a command
they issue on the task restarts the count, while another user's command and a push to the branch do
not — the normaliser does not yet carry who pushed, though GitLab's hook names them). So a question asked at 16:00 on a
Friday with the defaults (Monday–Friday, 09:00–17:00) expires at 16:00 on Monday, not on Saturday.
They are read at start-up: an empty value is the default in `.env.example`, and a malformed one
refuses to start with the variable's name in the message. The platform never guesses public holidays
— list yours in `APP_HOLIDAYS`.

### Dead letters: an event the platform stopped retrying

An event whose handler fails `APP_DISPATCH_MAX_ATTEMPTS` times (10 by default, about twenty minutes
of retrying) is **dead-lettered**: it leaves the dispatch queue, the events behind it in its stream
move on, and — when it belongs to a task — that task is parked in *Needs human* with a brief naming
the event and the handler. `event_dispatch_dead_lettered` (§3) counts them. **Settings → Stuck
events** (admin only; `GET /api/org/dead-letters`; *Dead letters* before S-25.6) lists each one, and
an administrator's Home shows a *N events are stuck* row in *Needs you* while there are any: its position, event type, stream,
the handler that failed, how many times, the last error (redacted by the platform's patterns and cut
at 2 000 characters — the full text is in the log), and the task it escalated, if any. An event that
names no task has no brief anywhere else, so this list is where it shows up. The newest fifty come
first and **Show older** pages back to the oldest (WP-114).

Once the handler is fixed — usually a new build, sometimes a provider permission — press
**Try again** — the re-queue (`POST /api/org/dead-letters/:position/requeue`). It puts the **same** event back in the
queue: nothing is copied into the log, and every handler that already succeeded for it is skipped,
so what those did is not done twice. The press is recorded in the audit (`human_actions`, action
`org.dead_letter.requeue`, with the event's task when it has one). The task the dead letter escalated
stays in *Needs human*; look at it afterwards and hand it back or retry the stage as its brief says.
If the handler still fails, the event is dead-lettered again after the same number of attempts.

This replaces the hand-typed `update event_dispatch …` statement earlier builds documented, which
left no audit row.

### Failed jobs: a job the job queue stopped retrying

The job queue (pg-boss) retries a job whose handler throws up to its queue's retry limit and then
marks it **failed**. **Settings → Failed background jobs** (admin only; `GET /api/org/failed-jobs`,
WP-108; *Failed jobs* before S-25.6, and counted on an administrator's Home) lists them, newest first (**Show older** pages back to the oldest, WP-114): what the job was doing, in words (S-25.20), how many times it was tried, the retry limit, when it failed and
the failure's message (redacted by the platform's patterns and cut at 2 000 characters; the job's
payload is never shown — except that a job naming a task links that task, the one to act on). Beside each one is the platform's own census of that queue — whether it
ends its own failures or relies on the retries, what a failed job of it drops, and, since WP-124,
its **shape** (TD-004's M7 amendment), which is what the card's last sentence reads:

- **a recovery row** finds what the job left and tries once more, then makes it visible — a lost
  stage is re-enqueued once and then escalated (a stage whose job keeps failing because a provider or
  the database does not answer is re-enqueued up to eight times over about four hours, BD-034), a lost reminder is sent, an approved knowledge change
  whose apply failed is re-applied once and then reads **apply failed** on the project's proposal
  queue (a maintainer approves it again to retry), and a discovery run whose findings were never
  recorded is recorded once more and then its task is escalated;
- **bound and escalate**: the job's last try escalated the task it carried, with a brief on the task
  page — a review-comment window, a review or lint post, a spike report, a breakdown's child tickets,
  the dependency check, a resume's head check. A task that had already finished (a review-only or
  lint task is `done` by the time its post runs) cannot escalate, so its people get an escalation
  message instead — on a project with a chat binding (OPEN-QUESTIONS Q113);
- **listed only**: the next transition re-derives what the job was for (a ticket status, a workpad,
  a conflict warning), the queue's next scheduled run redoes it, or what it dropped was a
  notification or a metric (a day's digest, a chat edit). Nothing re-runs it.

`pipeline.outbound` carries all three, one per duty, and the card names them, because this list
never reads a job's payload. There is **no re-queue**: not every queue's handler is shown to re-check
its state when it fires again. pg-boss keeps a failed job for its retention window, days rather than
for ever, so the list is not an archive; the log has every failure.

## 10. Known limits of this build

Stated here so an operator meets them in a document rather than in production:

- **An agent run needs `APP_LAUNCHER_TOKEN`, and without it nothing runs one.** WP-53 built the
  transport (§1, "the runner"), so a stock instance *with* a token in `.env` runs agent stages in the
  `runner` container; one without a token queues them. Everything else — intake, the board, the
  knowledge base, the commands, the cost ledger, the audit — runs either way.
- **A stage that writes needs a git binding that can mint** (WP-76). The `runner` mints one
  short-lived GitLab project access token per run with a checkout, through the integration executor —
  `read` for a read-only stage, `read` + `write` for one that writes, revoked when the run ends, one
  audit row each — and hands it to the launcher on the create request. A run whose runner died, or
  whose revoke failed, has its token revoked by the recovery pass a few minutes later (one pass
  interval after the run ends — for a dead runner, after the lease sweep has ended it), **once**; if
  that attempt fails too, or GitLab answers that it has no such token, the error log says so and the
  token must be checked by hand in the project's access tokens (WP-77). So the GitLab integration
  needs **`mint_credentials: true`**, which needs a personal access token that may create project
  access tokens (GitLab Premium or Ultimate on GitLab.com; any self-managed tier) — the GitLab setup
  guide's step 5 — **or**, where GitLab cannot mint (GitLab.com Free), a **static run credential**
  (below). With neither, a stage that writes (implementation, conflict resolution, the librarian)
  fails at start **naming the binding and both settings**, and a read-only stage fetches
  anonymously, which works only for a repository GitLab serves without authentication: **a private
  repository needs a run credential, minted or static, for every stage.** The binding's own token is
  never handed to a run instead. A token whose revocation fails (the `runner` logs it by name) or
  whose `runner` died mid-run lives until GitLab expires it — up to two days, because GitLab grants
  whole days. A **shadow** task's runs get a `read` token, never a push one.
- **A static run credential** (WP-137; TD-028 decision 13, BD-025's amendment of 2026-10-03 — the
  founder's answer to Q98 (b)). Opt-in and named on the GitLab integration: `run_credential: static`
  plus a separate secret `run_token` — the personal access token of a **dedicated** user who is a
  member of **only** the bound project, with the **Developer** role, scopes `read_repository` +
  `write_repository` — its `run_token_username`, and `run_token_expires_at` (a date, at most 90 days
  ahead when written). It reaches a run exactly where a minted token does (the create request, the
  launcher's broker, the run's `cred.get`), joins the run's redactors, is never used for a platform
  API call, is never given to a **shadow** task, and the run records `credential_source: static`.
  The write refuses, by name: no `run_token`, a `run_token` equal to the API token, `static` beside
  `mint_credentials: true`, a missing or out-of-range expiry, and a **second project's binding**
  (`409`); the start refuses the equality again and a passed expiry. **Test connection** reads the
  user's role on the bound project with the API token, refuses one that cannot push or one above
  Developer, and says it
  cannot confirm the token belongs to that user. **What is lost, stated** (decision 13 item 5): no
  per-run revocation and no run-lifetime bound — the token lives to its declared expiry; code in the
  container can read it through the helper and the run's egress admits the git host, so it can be
  pushed **into the repository itself**, where it still works; its reach is the dedicated user's
  memberships and scopes, not the platform's; and a read-only stage holds a push-capable token. The
  platform's one added control: the dependency gate searches each merge request's added lines for
  the exact value, and a hit parks the task *Needs human* with *"rotate the run token"* — never
  printing it. The protected default branch remains the push control (Q40). The GitLab setup guide's
  step 5a is the procedure.
- **Which static run credential — the administrator chooses** (WP-141; TD-028 decision 13a, BD-025's
  amendment of 2026-10-04, the founder's *"let the admin decide"*). Three forms, side by side; each is
  opt-in on the GitLab integration and none is ever the binding's API token:

  | Form | Setting | Checked | What is lost |
  |---|---|---|---|
  | A dedicated user's token | `run_credential: static` (`run_token_owner: dedicated_user`, the default) | the user's role on the bound project, Developer and no more | decision 13 item 5, above; costs a gitlab.com seat |
  | **Your own repository-only token** | `run_credential: static`, `run_token_owner: operator` | the **scope proof** — one `GET /user` with the run token must be refused for its scope (`403` with `insufficient_scope`; any other 403 is refused), so it cannot call the API — and the **default branch protected with push "No one" and force push off** by every matching rule, wildcards included (the most permissive wins), read with the API token at **Test connection** and again before **every** run that gets the token; the scope is not re-read, so test again after every re-seal | all of the above, and **reach**: the token reaches **every repository the user can access**, not one project — a read-only stage holds read access to all of them and a writing stage push access to every unprotected branch of all of them; a second integration holding the same value is not detected; pipelines on pushed `agentic/*` branches and tags run under the user's identity, and a tag matching a protected-tag rule open to Maintainers gets protected CI/CD variables — protect release tags with *No one* too |
  | **A project SSH deploy key** (gitlab.com only) | `run_credential: deploy_key`, `run_ssh_private_key` (sealed) and `run_ssh_public_key` | an **unencrypted Ed25519** key whose public half is the declared one (derived, at the write and at each run); with the API token, that the bound project's deploy keys list it **with write access** and that the default branch is protected with push **No one** (no deploy key admitted); a self-managed `base_url` is refused by name (no SSH port on the egress sidecar) | no per-run revocation — removing the key from the project is the revocation; a read-only stage can sign pushes; the run's signing oracle can authenticate to any SSH server its egress admits (only `altssh.gitlab.com`), so its reach is every project the key is enabled on. The key **never enters the run's container**: the run shim's `/ctl/ssh-agent.sock` relays sign requests to the runner, and the run's git goes over SSH as `CONNECT altssh.gitlab.com:443` through the sidecar (WP-146, TD-028 decision 13b) |

  Your own token is accepted whatever your role — Maintainer and Owner included — because protection,
  membership and settings are API operations a repository-only token cannot perform; what it can do
  is git, which the protected default branch bounds. Loosen that protection and the next run is
  refused before its workspace exists, naming the branch and the setting. The scope proof is the
  platform's **only** use of a run token against the GitLab API (audited as `check_run_token_scope`,
  the value in no row).

  **On a remote worker** (BD-032, WP-282) a static token or a deploy key is used only when the git
  integration says `remote_run_credential: allow` — **`deny` is the default**, and with it the project's
  runs are never claimed by a worker (on a `workers_only` project they wait until the offer's timeout
  withdraws them and the task escalates; this build does not yet say on the execution settings screen
  that the opt-in is why). Set it with **Edit configuration** on the Integrations screen (admin; the audit row records
  the value), where the residual is written beside the switch: with `allow` a static token sits on the
  developer's machine for the run's life and is valid for up to 90 days on the project; a deploy key
  **never leaves the core** — the worker asks `ssh-sign` for every signature (at most 128 per run,
  counted in the database whichever API replica answers) — but the core then signs for that run, whose
  reach is every project the key is enabled on; neither is revoked per run. A minted credential needs no
  opt-in. This is Q124, built as its recommendation (a), still open with the owner.
- **Who a run's commits are by** (owner request, 2026-11-20). By default every commit a run makes —
  the agent's own and the export's `wip:` — is authored and committed as `agentic <agentic@localhost>`,
  which GitLab links to nobody. Set **both** `commit_author_name` and `commit_author_email` on the
  GitLab integration (**Edit configuration**, or `PATCH /api/integrations/:id`; account-level, not
  secrets) and every run of its projects commits as that identity instead. Use the **run token's
  user's commit email** — for a service account, the `…@noreply.gitlab.com` address on its profile —
  so GitLab links the commits to that account. One without the other is refused, naming the other; a
  name with `<`, `>`, a line break or a control character, and an email `z.email()` does not accept,
  are refused at the write. The identity reaches the run as git's `GIT_AUTHOR_*`/`GIT_COMMITTER_*`
  environment (the CLI's and the export helper's), which outranks the repository's own
  `.git/config`. A remote worker on worker protocol 4 (an image older than this build) is sent the run
  without it and commits as `agentic` until its updater follows the core.
- **`docker compose up` cannot pull the published images** without the retagging step in §2, because
  `compose.yml` names them without a registry.
- **`compose.yml` passes the `app` service a fixed list of variables**, so `.env` is not the app's
  environment until you add the override in §2. Every credential and every optional feature switch is
  behind that.
- **Creating an integration from a screen landed with WP-30** (§4): the wizard's integrations step and
  the project settings page both carry the create and test buttons over the endpoints §4 documents.
- **No SBOM attestation** is published (§2).
- **The business-interview step of onboarding is a form, not the Product Manager's conversation**
  (WP-64, Q102; see the user guide). Its answers become knowledge proposals, never commits.
- Every endpoint the browser application calls is served (the census in
  `apps/server/src/routes/client-census.test.ts` holds it, admitted gaps empty since WP-27, which added
  steer, take-over and hand-back). Since WP-85 a steer and a take-over's stop reach the run in the
  `runner` container through the database — accepted by `app`, then applied or refused by the runner
  (§1, *The topology*; TD-028 decision 9) — and since WP-101 so does a run cancel (decision 11).
- **Chat notifications ship since WP-32**: a project bound to a Slack integration with a channel gets a
  thread per task and the project's quiet hours and daily digest apply; an organisation-level budget
  posts to the organisation's own chat account's channel (WP-65), and since WP-93 the organisation's
  quiet hours, digest time and — with two chat accounts — the account that speaks for it are set on
  **Settings → Organisation settings** (`PATCH /api/org`, admin), beside the organisation's command,
  autonomy and parallel tasks maximums. **Since WP-43 the process that serves the API (`ROLE=all` or `ROLE=api`) holds the
  Slack Socket Mode connection** — a `ROLE=worker` process holds none and names the integration in
  its log — so an approval is posted with Approve / Request changes **while that process holds the
  connection** (since WP-72 it renews a liveness row the notification band reads; with no such
  process the approval arrives as text naming the task page), and a click from an account an
  admin has mapped on **Settings → Linked accounts** is decided like one on the task page (a
  plan needs a maintainer). `APP_INTEGRATION_HOSTS` must name `slack.com` for the connection to
  open. Since WP-88 a question is posted the same way, with a button per option, and a *reply* in
  its Slack thread answers it from a mapped account: the platform records which thread belongs to
  which task in its own database (`chat_threads`), so the reply reaches the task whichever process
  receives it.
