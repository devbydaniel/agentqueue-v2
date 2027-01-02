# AgentQueue v2

Centralized agent orchestrator for AI agent workloads. Receives triggers (cron schedules, Linear and GitHub webhooks, Telegram, Slack and Matrix messages, AG-UI clients), resolves a working directory, and runs a [pi](https://github.com/earendil-works/pi) SDK session against it.

Agents get a shell and run without asking for permission. Read [Security](#security) before you connect anything to it.

## Quick Start

You need Docker with Compose and an API key for a model provider. This example uses Anthropic; [pi supports many others](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/providers.md).

1. Create a folder with the Compose file and a first agent. An agent is a folder; its `AGENTS.md` holds the instructions.

   ```bash
   mkdir -p agentqueue/config agentqueue/agents/assistant
   cd agentqueue
   curl -fsSLO https://raw.githubusercontent.com/devbydaniel/agentqueue-v2/main/docker-compose.yml
   echo "You are my assistant. Keep answers short." > agents/assistant/AGENTS.md
   ```

2. Put the secrets into a file named `.env`:

   ```bash
   echo "AUTH_TOKEN=$(openssl rand -hex 32)" > .env
   echo "ANTHROPIC_API_KEY=sk-ant-..." >> .env
   ```

3. Start it:

   ```bash
   docker compose up -d --wait
   ```

4. Run the agent. The first call answers with a `runId`; use it in the second to read what the agent did.

   ```bash
   source .env
   curl -s -X POST http://localhost:3000/runs \
     -H "Authorization: Bearer $AUTH_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"cwd": "~/agents/assistant", "prompt": "Introduce yourself"}'

   curl -s http://localhost:3000/runs/<runId>/events \
     -H "Authorization: Bearer $AUTH_TOKEN"
   ```

5. Let it run on a schedule. Save this as `config/triggers.yaml`, then run `docker compose restart agentqueue`:

   ```yaml
   triggers:
     - name: morning-note
       schedule: "0 8 * * *"
       cwd: ~/agents/assistant
       prompt: "Write a short plan for today into notes/{{date}}.md"
   ```

   Schedules use UTC. For another time zone, add for example `TZ=Europe/Berlin` to `.env` and run `docker compose up -d`.

Chat, webhook and other triggers are described under [Trigger Config](#trigger-config).

### What is where

| On your machine | In the container | |
|---|---|---|
| `config/` | `~/.agentqueue` | `triggers.yaml`, read-only |
| `agents/` | `~/agents` | one folder per agent, with its `AGENTS.md` and its skills in `.agents/skills/` |
| volume `home` | `~` | pi's settings, logins and sessions, and whatever agents store in their home directory |
| volume `pgdata` | | the run history |

The container runs as user ID 1000. If yours is different (`id -u`), agents can't write to `agents/` on Linux until you run `sudo chown -R 1000:1000 agents`.

To choose the model or log in to a provider with a subscription, start pi in the container with `docker compose exec agentqueue pi`. `/login` signs you in, and in `/model`, `Ctrl+S` saves the selected model as the default for all runs.

### More tools for your agents

The image contains bash, git, curl, ripgrep and Node.js. For more, build your own image on top:

```dockerfile
FROM ghcr.io/devbydaniel/agentqueue-v2:latest
USER root
RUN apt-get update && apt-get install -y --no-install-recommends jq python3
USER node
```

Save it as `Dockerfile` next to the Compose file, replace the `image:` line of `agentqueue` with `build: .`, and run `docker compose up -d --build`.

### Update

```bash
docker compose pull
docker compose up -d
```

Database migrations run on start. Restarting ends the runs in progress.

## Security

An agent can do everything its user can: run any command, read and change every file it can reach, and use the network. Nobody confirms its commands. So two questions matter: who can start a run, and what can a run reach?

### Who can start a run

| Way in | Who gets through |
|---|---|
| `POST /runs`, flows | whoever has `AUTH_TOKEN` |
| AG-UI | whoever has the trigger's `token` |
| Telegram, Matrix | the `user_id` in the trigger |
| Slack | the `user_id`, or **everyone in the channel** if you only set `channel_id` |
| Linear | everyone who can assign or mention the agent in your workspace |
| GitHub | **everyone who can cause the event.** The signature only proves that GitHub sent it. In a public repository, anyone can open an issue, comment or submit a review |

Restrict GitHub triggers with a filter on the author, as in the [example](#github-triggers).

### What a run can reach

What an agent reads can steer it. A pull request, an issue, an email or a web page can contain instructions, and a model may follow them, even when you started the run yourself. No setting prevents this reliably, so limit what a run can reach:

- **Secrets:** the agent's shell sees all environment variables of the server, including `AUTH_TOKEN` and your API keys. Only add what agents need, and use tokens with few permissions, for example a GitHub token for single repositories.
- **Files:** mount only folders the agents may change. Don't mount your home directory or the Docker socket.
- **Separate what doesn't belong together:** all agents of one instance share the same user, files and secrets. For an agent that handles untrusted input, run a second instance with its own secrets.
- **Code you didn't write:** pi loads skills and extensions from the folder an agent works in. Set `"defaultProjectTrust": "never"` in `~/.pi/agent/settings.json` if agents work in other people's repositories.

The container keeps agents away from the rest of your machine. Without Docker, they run with all rights of the user who starts agentqueue.

### Network

The Compose file only opens the port on your own machine. If GitHub or Linear has to reach it, put a reverse proxy with https in front and forward only `/webhooks/`. Telegram, Matrix and cron need no open port.

## Architecture

NestJS modular backend backed by Postgres (via raw `pg`) and pg-boss for job queueing. Schema changes are managed with `dbmate` SQL migrations. Runs are enqueued asynchronously — `POST /runs` returns `202` immediately with a `runId`, and the run is processed by a background queue worker.

```text
┌─────────────┐  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐
│ Cron        │  │ Linear       │  │ GitHub       │  │ Chats        │
│ scheduler   │  │ webhooks     │  │ webhooks     │  │ and AG-UI    │
└──────┬──────┘  └──────┬───────┘  └──────┬───────┘  └──────┬───────┘
       │                │                 │                 │
       └────────────────┴─────────────────┴─────────────────┘
                                │
                     ┌──────────▼──────────┐
                     │ RunsService /       │
                     │ queue worker        │
                     └──────────┬──────────┘
                                │
                     ┌──────────▼──────────┐
                     │ pi session factory  │
                     │ + agent session     │
                     └──────────┬──────────┘
                                │
                ┌───────────────┼────────────────┬────────────────┐
                │               │                │                │
          ┌─────▼─────┐   ┌─────▼─────┐    ┌─────▼─────┐    ┌─────▼─────┐
          │ Logger    │   │ Langfuse  │    │ Run event │    │ Source     │
          │ callbacks │   │ callbacks │    │ storage   │    │ replies    │
          └───────────┘   └───────────┘    └───────────┘    └───────────┘
```

## Agent engine

Each run is a pi session created in-process (`src/runs/pi-session.factory.ts`) in the run's `cwd`. The factory only adds the AgentQueue run-ID prompt and env var and any per-run `append_system_prompt`; everything else comes from pi's own configuration:

- **Model, thinking level, project trust** — `~/.pi/agent/settings.json` (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `defaultProjectTrust`). Without a default model, pi picks one for the provider it has credentials for. Projects count as trusted, so their skills under `.agents/skills` load, unless `defaultProjectTrust` is `"never"`.
- **Credentials** — provider env vars (e.g. `ANTHROPIC_API_KEY`) or `~/.pi/agent/auth.json`.
- **Extensions** — user extensions in `~/.pi/agent/extensions/` load for every run (e.g. phoenix tracing, subagents).
- **Sessions** — stored as JSONL under `~/.pi/agent/sessions/`. Chat and Linear sources resume by pi session ID; an ID that no longer resolves starts a fresh session.

A run fails when the prompt throws, when it is aborted (timeout or `POST /runs/:id/abort`), or when its final assistant message ends with `stopReason: "error"` (provider errors don't throw).

## Development

Needs Node.js 22.19 or later, and Docker for the database.

```bash
# Install dependencies
npm install

# Copy env file and fill in values
cp .env.example .env

# Start dev Postgres (Docker required)
docker compose -f docker-compose.services.yml up -d

# Run database migrations
npm run db:migrate

# Development (with hot-reload)
npm run start:dev

# Health check
curl http://localhost:${PORT:-3000}/health
```

## Database Setup

AgentQueue uses Postgres for run persistence and job queueing.

```bash
# Start local Postgres
docker compose -f docker-compose.services.yml up -d

# Apply migrations
npm run db:migrate
```

Default local connection: `postgres://agentqueue:agentqueue@localhost:5433/agentqueue`

In production, set the `DATABASE_URL` environment variable.

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `PORT` | No | Server port (default: `3000`) |
| `AUTH_TOKEN` | **Yes** | Bearer token for authenticated endpoints |
| `BEFORE_HOOK_TIMEOUT` | No | Timeout (ms) for trigger `before` hooks (default: `30000`) |
| `GITHUB_WEBHOOK_SECRET` | No | HMAC secret for GitHub webhook signature verification |
| `LANGFUSE_SECRET_KEY` | No | Enables Langfuse tracing when set |
| `LANGFUSE_PUBLIC_KEY` | No | Langfuse public key |
| `LANGFUSE_BASE_URL` | No | Langfuse API URL |
| `DATABASE_URL` | No* | Postgres connection string (default: local dev; **required** in production) |
| `QUEUE_CONCURRENCY` | No | Max concurrent queue jobs per worker (default: `5`) |
| `QUEUE_RETRY_LIMIT` | No | Max retry attempts for failed queue jobs (default: `3`) |
| `RUN_TIMEOUT_MS` | No | Default per-run timeout in milliseconds (default: `1800000` / 30 min) |
| `LINEAR_SIGNING_SECRET` | No | Referenced via `${VAR}` in trigger config |
| `LINEAR_API_KEY` | No | Referenced via `${VAR}` in trigger config |
| `TAPROOT_SIGNING_SECRET` | No | Referenced via `${VAR}` as a Taproot trigger's `signing_secret` |
| `TELEGRAM_MAIN_BOT_TOKEN` | No | Example: referenced via `${VAR}` as a Telegram trigger's `bot_token` |

## API Endpoints

All endpoints except health and webhooks require `Authorization: Bearer <AUTH_TOKEN>`.

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | Public | Health check |
| `POST` | `/runs` | Bearer | Enqueue an async agent run (returns 202) |
| `GET` | `/runs` | Bearer | List runs with optional filters |
| `GET` | `/runs/:id` | Bearer | Get run details by ID |
| `GET` | `/runs/:id/events` | Bearer | List filtered events for a run |
| `POST` | `/runs/:id/abort` | Bearer | Abort a running or waiting run |
| `GET` | `/flows` | Bearer | List available flows |
| `POST` | `/flows/:name/start` | Bearer | Start a flow run |
| `GET` | `/flows/:name/runs` | Bearer | List runs for a flow |
| `GET` | `/flows/runs/:runId` | Bearer | Get flow run details |
| `POST` | `/flows/runs/:runId/abort` | Bearer | Abort a running flow |
| `POST` | `/webhooks/linear/:agentName` | Signature | Receive Linear Agent Interaction webhooks |
| `GET` | `/webhooks/linear/:agentName` | Public | Linear webhook URL verification |
| `POST` | `/webhooks/github` | Signature | Receive GitHub webhooks |
| `POST` | `/ag-ui/:name` | Trigger token | Run an agent for an AG-UI client, streamed as SSE |
| `GET` | `/ag-ui/:name/capabilities` | Trigger token | The agent's AG-UI capabilities |
| `GET` | `/ag-ui/:name/threads/:threadId/runs/:runId` | Trigger token | Attach to a run again |
| `POST` | `/ag-ui/:name/threads/:threadId/stop` | Trigger token | Stop a thread's runs |
| `POST` | `/webhooks/taproot/:name` | Signature | Receive Taproot chat webhooks (`message`, `stop`) |

Swagger docs are available at `/docs` when the server is running.

### POST /runs

> **Breaking change:** `POST /runs` is async-first. It returns `202 Accepted` immediately with `{ runId, status: 'waiting' }`. The run is processed in the background by the queue worker. To check the result, poll `GET /runs/:id`.

Enqueue an async agent run against a repository working directory.

Accepted request fields:

- `cwd` (required)
- `prompt` (required)
- `appendSystemPrompt` (optional)
- `timeoutMs` (optional)
- `parentRunId` (optional) — the runId of the parent run. When set, the new run is recorded with `source: 'spawned'` and is grouped under the parent's Langfuse session. Intended for agents enqueueing child runs from inside a queue session; the executing agent's own runId is available as `$AGENTQUEUE_RUN_ID` and is also stated in its system prompt.

> `POST /runs` does **not** accept `externalSessionId`. Session resumption IDs are internal integration fields populated by webhook-based sources such as Linear.

```bash
# Step 1: Enqueue the run
curl -s -X POST http://localhost:3000/runs \
  -H "Authorization: Bearer $AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cwd": "/absolute/path/to/my-repo", "prompt": "Fix the failing tests"}'
# => { "runId": "abc-123", "status": "waiting" }

# Step 2: Check status
curl -s http://localhost:3000/runs/abc-123 \
  -H "Authorization: Bearer $AUTH_TOKEN"
# => { "id": "abc-123", "status": "running", ... }
```

### GET /runs

List runs with optional filters:

```bash
# All runs
curl -s http://localhost:3000/runs \
  -H "Authorization: Bearer $AUTH_TOKEN"

# Filter by status and source
curl -s 'http://localhost:3000/runs?status=running&source=cron&limit=10' \
  -H "Authorization: Bearer $AUTH_TOKEN"
```

Query parameters: `status`, `source`, `cwd`, `trigger`, `parent`, `since`, `limit`, `offset`.

Use `?parent=<runId>` to list a run's spawned children (including flow-spawned children, which use `source=flow`).

### GET /runs/:id

Get full details for a specific run:

```bash
curl -s http://localhost:3000/runs/abc-123 \
  -H "Authorization: Bearer $AUTH_TOKEN"
```

### GET /runs/:id/events

Get the filtered event log for a run. Event types are `session_start` (session ID, model, tools), `message:<role>` for every completed message (`message:assistant`, `message:toolResult`, `message:user`, …), and pi's compaction and retry events under their own names. Streaming partials and per-turn duplicates are not stored.

```bash
curl -s 'http://localhost:3000/runs/abc-123/events?limit=50' \
  -H "Authorization: Bearer $AUTH_TOKEN"
```

### POST /runs/:id/abort

Abort a running or waiting run. Returns `409` if the run is already in a terminal state.

```bash
curl -s -X POST http://localhost:3000/runs/abc-123/abort \
  -H "Authorization: Bearer $AUTH_TOKEN"
# => { "aborted": true }
```

### Flow Endpoints

Flow APIs are authenticated and operate on named flow configs under
`~/.agentqueue/flows/<name>/config.yaml`.

```bash
# List available flows
curl -s http://localhost:3000/flows \
  -H "Authorization: Bearer $AUTH_TOKEN"

# Start a flow
curl -s -X POST http://localhost:3000/flows/factory/start \
  -H "Authorization: Bearer $AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"vars":{"task":"build the feature"}}'

# Inspect flow runs
curl -s http://localhost:3000/flows/factory/runs \
  -H "Authorization: Bearer $AUTH_TOKEN"

curl -s http://localhost:3000/flows/runs/<flow-run-id> \
  -H "Authorization: Bearer $AUTH_TOKEN"

# Abort a running flow
curl -s -X POST http://localhost:3000/flows/runs/<flow-run-id>/abort \
  -H "Authorization: Bearer $AUTH_TOKEN"
```

### POST /webhooks/github

Single endpoint for all GitHub webhooks. Configure your GitHub repo/org to send webhooks to this URL with a shared secret. The trigger config determines which events match and which working directory/agent handles them.

```bash
# GitHub sends this automatically — example for testing:
curl -X POST http://localhost:3000/webhooks/github \
  -H "x-github-event: pull_request_review" \
  -H "x-hub-signature-256: sha256=..." \
  -H "Content-Type: application/json" \
  -d '{"action": "submitted", "review": {...}, "repository": {...}}'
```

Response:

```json
{ "accepted": true, "triggered": 1 }
```

## Configuration

### Migrations

Schema changes use `dbmate` and plain SQL migration files under
`src/database/migrations`.

```bash
# Create a new migration
npm run db:new -- add_telegram_support

# Apply pending migrations
npm run db:migrate

# Roll back the latest migration
npm run db:rollback
```

### Trigger Config

Triggers are defined in `~/.agentqueue/triggers.yaml` and the files it includes. Supported types: cron, Telegram, Slack, Matrix, Linear, AG-UI, Taproot and GitHub.

#### Cron Triggers

Run an agent on a schedule:

```yaml
triggers:
  - name: daily-review
    schedule: "0 8 * * *"
    cwd: ~/dev/my-repo
    prompt: "Today is {{date}}. Run the morning review routine."
```

Template variables for cron: `{{triggerName}}`, `{{schedule}}`, `{{date}}`, `{{cwd}}`.

#### Splitting triggers into files

`triggers.yaml` can include more files with `include`, a list of paths or globs
relative to it (absolute paths work too):

```yaml
include:
  - triggers.d/*.md
  - triggers.d/*.yaml
triggers:
  - name: telegram-me
    # ...
```

An included `.yaml`/`.yml` file has its own `triggers:` list. A `.md` file is
one cron or GitHub trigger: its frontmatter holds the trigger's fields and its
body is the `prompt`, so a long prompt needs no YAML indentation:

```markdown
---
name: daily-review
schedule: "0 8 * * *"
cwd: ~/dev/my-repo
---
Run the morning review routine.
```

Only the first `---` pair delimits the frontmatter; later `---` lines belong to
the prompt. Included files can't include others. These problems are logged as
errors at startup without affecting other triggers: a file that can't be parsed
(skipped), a trigger whose name an earlier file already uses for the same type
(skipped; Linear triggers may share a name) and a pattern that matches no file.

#### Pausing a trigger

Any trigger type accepts `paused: true`. A paused trigger stays in the config
but is not registered: cron schedules don't fire, bots don't listen, and
webhooks for it are ignored. Remove the line (or set `paused: false`) and restart to resume.

```yaml
  - name: daily-review
    paused: true
    schedule: "0 8 * * *"
```

### Before hooks

Cron and GitHub triggers support an optional `before` field that runs a shell
command before the agent is invoked. The hook can **gate** the run (skip
entirely if it exits non-zero) and **enrich** the prompt (substitute its stdout
into `{{before_output}}`).

```yaml
triggers:
  - name: meeting-prep
    schedule: "*/30 8-17 * * 1-5"
    cwd: ~/dev/assistant
    before: "/home/you/scripts/check-calendar.sh"
    prompt: "Prepare for the upcoming meeting: {{before_output}}"
```

Contract:

| Exit code | Behavior |
|---|---|
| `0` | Proceed. `{{before_output}}` placeholders in `prompt` are replaced with the trimmed stdout. |
| Non-zero | Skip. The run is not started. |
| Timeout | Skip. The default timeout is `BEFORE_HOOK_TIMEOUT` (30s). |

The hook is executed via `sh -c <before>`, so it can be a script path or an
inline shell expression. It does **not** apply to Linear or Telegram triggers.

#### Telegram Triggers

Create a bot with [@BotFather](https://t.me/BotFather) and give AgentQueue its
token. AgentQueue fetches the messages from Telegram itself (long polling), so
it needs no public address. A bot can only be polled by one running instance.

Messages are routed by `bot_name` and the sender's `user_id`; messages from
anyone else are ignored.
Each accepted chat (and each topic in a threaded chat) keeps a persistent agent
session that never expires. Send `/reset` or press the "new session" button to
start a fresh one; queued runs are cancelled and a run still working is
stopped, so the reset reply is the last word (no error or late reply follows). A message sent while the chat's run is still working is
steered into that run (see [Steering](#steering)) and marked with 👀.

```yaml
triggers:
  - name: my-assistant
    type: telegram
    bot_name: main-bot
    bot_token: ${TELEGRAM_MAIN_BOT_TOKEN}
    user_id: "123456789"   # your numeric Telegram user ID
    cwd: ~/agents/assistant
    append_system_prompt: "Answer in English."   # optional
```

#### Matrix Triggers

Matrix triggers run a `/sync` long-poll loop per `bot_name` against a
homeserver, as a plain (unencrypted) bot account. The bot auto-joins rooms it
is invited to by an allowed `user_id`; messages from anyone else are ignored.

```yaml
triggers:
  - name: matrix-daniel
    type: matrix
    bot_name: assistant
    homeserver_url: http://synapse.matrix.svc.cluster.local:8008
    access_token: ${MATRIX_ASSISTANT_TOKEN}
    user_id: "@daniel:matrix.example.org"
    cwd: ~/dev/assistant
    # room_id: "!abc:matrix.example.org"   # optional: only this room
```

Sessions: one per thread. A message sent at the top level of a room starts a
new session; the bot replies in a thread under it, and follow-ups go in that
thread. A message sent into an existing thread (e.g. one a cron run posted)
starts a session there with the thread's root message as context, and an
explicitly quoted message is always included. Replies stream in by editing
one message in place and render as markdown (tables included). Images and
files are passed as local paths; voice messages are transcribed
(`MISTRAL_API_KEY`). A message sent into a thread whose run is still working
is steered into that run (see [Steering](#steering)) and marked with 👀; the
reply then continues in a new message below it.

Room commands: `!voice`, `!voice on`, `!voice off` toggle spoken replies for
the room (`OPENAI_API_KEY`). There is no reset command — a new top-level
message is a new session.

The bot cannot read end-to-end encrypted rooms. When an allowed user writes in
one, it posts a one-time notice explaining that (once per room and process).

The `/sync` position is stored in `matrix_sync_state`, so messages sent while
AgentQueue is down are answered after a restart. The very first sync, and the
history of a newly joined room, are not replayed.

#### Matrix Calls

With `call_room_id` set, the bot takes MatrixRTC calls (Element Call, as
embedded in Element X) from `user_id` in that room. It joins when the user
joins the call and leaves when the user hangs up:

```yaml
  - name: matrix-daniel
    type: matrix
    # ... as above, plus:
    call_room_id: "!call:matrix.example.org"   # unencrypted room
    livekit_url: wss://livekit.example.org     # as advertised to clients
    livekit_internal_url: ws://livekit.livekit.svc.cluster.local:7880  # optional
```

`livekit_url` must match the URL the LiveKit JWT service (lk-jwt-service,
proxied by the homeserver at `/_matrix/client/v1/rtc/livekit/get_token`) is
configured with; the bot connects to `livekit_internal_url` (default:
`livekit_url`). Each call is one session, in the thread of a `📞 Call` message
the bot posts when it joins, so the conversation can carry on by text there.
The bot greets, then treats a pause of 700 ms as the end of the user's turn: a
short tone confirms it, the turn is transcribed (`MISTRAL_API_KEY`) and posted
to the thread, and handed to the agent — steered into the running run, or as a
new run with a voice-specific system prompt. The reply is spoken sentence by
sentence as it streams (`OPENAI_API_KEY`). The user cannot interrupt it.

Calls in end-to-end encrypted rooms are refused with a notice. The bot's call
membership is removed by the homeserver within 18 s if AgentQueue dies (MSC4140
delayed events). Audio uses `@livekit/rtc-node`, whose native module is built
for glibc only; it is loaded when a call starts.

#### Steering

Runs of the same external session (a Matrix thread, a Telegram chat, a
Taproot chat, an AG-UI thread) never run in parallel. When a Matrix, Telegram,
Taproot or AG-UI message arrives while its session's run is working, it is not queued as a new run but
delivered into the running pi session with `steer()`: the agent sees it after
its current tool calls, before its next model request, and carries on with it.
A message that lands just as the agent finishes still gets a turn in the same
run. An aborted run takes no more messages. If no run is accepting input, the
message starts a new run as usual. Steering lives in memory, so it covers only
runs in the current process.

#### Linear Triggers

Receive webhooks from Linear's Agent Interaction API:

```yaml
triggers:
  - name: coding-agent
    type: linear
    cwd: ~/dev/my-repo
    signing_secret: ${LINEAR_SIGNING_SECRET}
    client_id: ${LINEAR_CLIENT_ID}
    client_secret: ${LINEAR_CLIENT_SECRET}
    append_system_prompt: "You are working in {{cwd}}."
```

The `${VAR}` syntax interpolates from environment variables. The webhook URL is `POST /webhooks/linear/<name>`.

Credentials are either the Linear OAuth app's `client_id` and `client_secret`, or a static `api_key`. With client credentials, AgentQueue requests app-actor tokens itself (enable *Client credentials* on the app in Linear), caches them per app, renews them two days before they expire, and requests a new one if Linear rejects the cached token. Linear expires every OAuth token, so a static `api_key` only suits personal API keys.

The run's shell gets the trigger's token as `LINEAR_API_KEY`, so the agent's `linear` CLI acts as the same Linear app. Subagent processes don't inherit it.

For Linear-triggered runs, AgentQueue stores the incoming Linear `agentSessionId` as an internal `externalSessionId` so follow-up webhook events can resume or abort the same underlying agent session. A stop signal aborts the session's queued runs, so they never start, then its running run, and answers with one `response`: "Agent stopped by user request." if it cancelled or stopped anything, otherwise "No active session found to stop.". The stopped runs post no `error`. Runs that fail or time out still post their `error`.

#### AG-UI Triggers

Offer an agent to any client that speaks [AG-UI](https://docs.ag-ui.com) 1.0,
such as Taproot or a CopilotKit app. Each thread is one pi session.

```yaml
triggers:
  - name: assistant
    type: ag-ui
    token: ${ASSISTANT_AG_UI_TOKEN}
    cwd: ~/agents/assistant
    append_system_prompt: |            # optional
      You are answering in thread {{threadId}}.
    # timeout_ms: 1800000              # optional
```

The client sends its `RunAgentInput` to `POST /ag-ui/<name>` with
`Authorization: Bearer <token>` and gets the run as an SSE stream: text as it
is written, tool calls with arguments and results (cut at 10,000 characters),
and the outcome. The token lets the client start runs with full shell access,
so a trigger whose token is empty or names an unset `${VAR}` is not registered.
Template variables: `{{threadId}}`, `{{agentName}}`, `{{cwd}}`.

- **Messages:** AG-UI sends the whole conversation with every run. The pi
  session remembers it, so only the user's new messages become the prompt. A
  thread without a session gets the earlier messages as a transcript.
- **Context:** `context` entries and system or developer messages go into the
  system prompt of each run, so the agent always has the current ones. A
  message steered into a running run doesn't update them.
- **Not used:** the client's `tools`, `state`, `forwardedProps` and `resume`.
  Images and files in messages are skipped.

AG-UI leaves some things open that a long-running agent needs. A client that
doesn't know these additions works without them. `GET /ag-ui/<name>/capabilities`
declares them as `custom.threadControl`:

| Capability | What it means |
|---|---|
| `steer` | A run may be started while another one works on the thread. Its message is [steered](#steering) in. Once the agent reads it, the older run ends with the outcome `cancelled` and the answer continues in the new one. |
| `stop` | `POST …/threads/<threadId>/stop` aborts the thread's running and queued runs. Their streams end with the outcome `cancelled`. |
| `reattach` | `GET …/threads/<threadId>/runs/<runId>` streams a run from its start and then live, up to 24 hours after it ended. Sending the same `runId` again does the same instead of starting a second run. |

Closing the connection does **not** stop the agent; use `stop`. Streams live in
memory: after a restart of agentqueue its runs are gone, and attaching to one
answers `404`.

#### Taproot Triggers

Answer chats in Taproot up to version 0.32. Later versions use an
[AG-UI trigger](#ag-ui-triggers) instead.

A chat is a block in Taproot's outline, and each chat is one pi session.

```yaml
triggers:
  - name: taproot
    type: taproot
    base_url: http://taproot.taproot.svc.cluster.local
    signing_secret: ${TAPROOT_SIGNING_SECRET}
    cwd: ~/agents/assistant
    append_system_prompt: |
      You are answering in Taproot chat {{chatId}} on page "{{pageTitle}}".
    # timeout_ms: 1800000   # optional
```

Template variables: `{{chatId}}`, `{{pageTitle}}`, `{{agentName}}` (the
trigger name), `{{cwd}}`.

Taproot posts to `POST /webhooks/taproot/<name>` with a `Taproot-Signature`
header, the hex HMAC-SHA256 of the raw body under `signing_secret`. The body
carries `webhookTimestamp` (ms), which must be within 5 minutes of now. The
endpoint starts runs with full shell access, so a trigger whose secret is empty
or names an unset `${VAR}` is not registered. Answers: `200 {"ok":true}` right
after dispatch, `401` for a missing or invalid signature or a stale timestamp,
`404` for an unknown trigger, `400` for a malformed body.

```jsonc
// a user message; ancestors only on the chat's first message, otherwise null
{ "action": "message", "chatId": "<chat block id>", "messageId": "…", "text": "…",
  "page": { "id": "…", "title": "2026-11-29" },
  "ancestors": ["Q1 hiring plan", "Senior backend role"],
  "webhookTimestamp": 1764400000000 }
// stop
{ "action": "stop", "chatId": "<chat block id>", "webhookTimestamp": 1764400000000 }
```

The chat block id is the run's external session, so a follow-up resumes the
same pi session, and a message sent while the chat's run is working is steered
into it (see [Steering](#steering)). On the first message the prompt starts
with the chat's place in the outline: the page title and the ancestor bullets,
outermost first. `stop` aborts the chat's queued runs (their rows are marked
`aborted` and their queue jobs cancelled, so they never start) and its running
run, if any, and answers with one `stopped`; the aborted runs report nothing
else.

The run reports back to `POST {base_url}/api/agent/chats/<chatId>/activities`:

| Body | When |
|---|---|
| `{ "type": "message", "text": "…" }` | every finished assistant message with text |
| `` { "type": "action", "text": "bash `ls`" } `` | a tool call starts |
| `{ "type": "done" }` | the run succeeded |
| `{ "type": "error", "text": "…" }` | the run failed, or could not be started, other than by a stop |
| `{ "type": "stopped" }` | after a `stop`, whether or not a run was active |

A non-2xx answer or a network error is logged and the activity dropped; it is
never retried and never fails the run.

#### GitHub Triggers

Receive GitHub webhooks with flexible event and payload filtering:

```yaml
triggers:
  - name: address-pr-review
    type: github
    events:
      - pull_request_review
    filters:
      - field: action
        equals: submitted
      - field: review.state
        in: ["changes_requested", "commented"]
      - field: repository.full_name
        equals: "myorg/my-repo"
      # Without this, anyone who can review a PR can start a run
      - field: review.author_association
        in: ["OWNER", "MEMBER", "COLLABORATOR"]
    cwd: "~/dev/{{repository.name}}"
    prompt: |
      Address review feedback on PR #{{pull_request.number}} in {{repository.full_name}}.
      Reviewer: {{review.user.login}}
      Review state: {{review.state}}
      Review body: {{review.body}}
      PR branch: {{pull_request.head.ref}}
      PR URL: {{pull_request.html_url}}

      Check out the branch, read the review comments, address each one, push fixes.
    append_system_prompt: |
      You are working on {{repository.full_name}}.
      Always use the pr-review-comments skill when addressing PR feedback.
```

All GitHub triggers share a single endpoint: `POST /webhooks/github`. When a webhook arrives, the service:

1. Verifies the `x-hub-signature-256` HMAC signature against `GITHUB_WEBHOOK_SECRET`
2. Extracts the event type from the `x-github-event` header
3. Matches all triggers where `events` includes the event type AND all `filters` pass
4. For each match, interpolates `cwd`, `prompt`, and system prompts using the webhook payload, then fires an agent run

**Filter operators** (all filters use AND logic):

| Operator | Description | Example |
|---|---|---|
| `equals` | Exact string match | `field: action`, `equals: submitted` |
| `contains` | Substring match (strings only) | `field: pull_request.title`, `contains: feat` |
| `in` | Value is one of a list | `field: review.state`, `in: ["changes_requested", "commented"]` |
| `pattern` | Regex match | `field: pull_request.head.ref`, `pattern: "^feat/"` |

**Template interpolation** uses `{{dotted.path}}` syntax to access any nested field in the GitHub webhook payload (e.g., `{{pull_request.head.ref}}`, `{{review.user.login}}`).

## Robustness

- **Per-run timeout:** Each run has a configurable timeout (default: 30 minutes via `RUN_TIMEOUT_MS`). Per-trigger overrides are supported via `timeout_ms` in `triggers.yaml`. When a run times out, it is marked `timed_out`; a run aborted on request (a Linear or Taproot stop, a reset, the abort endpoint, shutdown) is marked `aborted`. Timeouts are capped at 23 hours: pg-boss fails jobs that stay active past their expiry and allows at most 24 hours, so each job expires 15 minutes after its run's timeout and a long run is never failed by the queue.
- **Startup recovery:** On boot, any `runs` rows left in `running` status (from a previous crash) are automatically marked `interrupted`. They appear in the dashboard for manual review.
- **Graceful shutdown:** On `SIGTERM`, the queue worker aborts all in-flight sessions before the process exits.

## Callback Handlers

Every agent run streams events to registered callback handlers:

| Handler | Scope | Description |
|---|---|---|
| **Logger** | Global | Logs agent activity (tool calls, messages) via NestJS Logger |
| **Langfuse** | Global | Sends traces to Langfuse (enabled when `LANGFUSE_SECRET_KEY` is set) |
| **Run event** | Per-run | Persists filtered agent events for `GET /runs/:id/events` |
| **Linear** | Per-run | Posts agent responses and errors back to Linear for Linear webhook runs |
| **AG-UI** | Per-run | Streams the run to its AG-UI client |
| **Taproot** | Per-run | Posts assistant messages, tool status, completion and errors back to the Taproot chat |
| **Assistant message** | Per-run/internal | Captures the last assistant reply so Telegram runs can send it back to the chat |

## Project Structure

```text
src/
├── main.ts                           # Entry point, Swagger setup
├── app.module.ts                     # Root module
├── instrumentation.ts                # OpenTelemetry / Langfuse init
├── ag-ui/                            # AG-UI endpoint, event streams, pi-to-AG-UI translation
├── auth/                             # Bearer auth guard + @Public()
├── callbacks/                        # Event handlers (logger, Langfuse, Linear, Telegram helpers, run events)
├── config/                           # Env + trigger config
├── database/                         # Row types, raw pg wiring, SQL migrations
├── flows/                            # Multi-step flow orchestration
├── matrix/                           # Matrix client, /sync listener, ingest, streaming replies, calls
├── queue/                            # pg-boss integration
├── runs/                             # Run API, persistence, processor, queue worker
│   ├── runs.controller.ts
│   ├── runs.service.ts
│   ├── run.repository.ts
│   ├── run-processor.service.ts
│   ├── run-queue-worker.service.ts
│   ├── active-session-tracker.service.ts
│   ├── pi-session.factory.ts
│   ├── external-session.repository.ts
│   └── dto/
├── speech/                           # TTS (OpenAI), transcription (Voxtral), PCM/turn/sentence helpers
├── taproot/                          # Posting activities back to Taproot chats
├── telegram/                         # Telegram long polling + response delivery
├── triggers/                         # Cron scheduler
└── webhooks/                         # Linear, GitHub and Taproot webhook entrypoints/services
```

## Running Tests

```bash
# Unit tests (no Docker required)
npm test

# Integration tests (requires Docker for testcontainers)
npm run test:integration
```

## Scripts

```bash
npm run start:dev       # Development with hot-reload
npm run build           # Production build
npm run start:prod      # Run production build
npm run test            # Run unit tests
npm run test:integration# Integration tests
npm run test:coverage   # Tests with coverage
npm run lint            # ESLint
npm run lint:fix        # ESLint with auto-fix
npm run typecheck       # TypeScript type checking
npm run format          # Prettier formatting
npm run format:check    # Check formatting
npm run deps:check      # Dependency-cruiser architecture checks

# Local quality scripts
./scripts/check-duplication.sh
./scripts/check-file-size.sh

# Deployment (production — bare-metal, supervised by systemd)
./scripts/deploy.sh     # Pull, build, migrate, restart via systemctl, health check
#                       # Override service name: AGENTQUEUE_SERVICE=...
#                       # Override scope (--user / --system): AGENTQUEUE_SYSTEMCTL_SCOPE=...
systemctl --user status agentqueue   # Check status
systemctl --user stop agentqueue     # Stop
```

## Docker

To run the full stack from your checkout instead of the published image:

```bash
docker build -t ghcr.io/devbydaniel/agentqueue-v2:latest .
docker compose up -d
```

## CI Pipelines

| Workflow | Description |
|---|---|
| `lint-and-test.yml` | ESLint + Jest on every push/PR |
| `dead-code.yml` | Detect unused exports |
| `dependency-check.yml` | Circular dependency detection |
| `duplication-check.yml` | Code duplication analysis |
| `pr-title.yml` | Enforce conventional commit PR titles |
| `secret-scan.yml` | Scan for leaked secrets |
| `docker.yml` | Build the image and start it as in the quick start |
| `release-please.yml` | Keep a release PR up to date; merging it publishes the release and the image |

## License

[MIT](LICENSE)
