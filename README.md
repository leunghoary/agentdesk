# AgentDesk

Multi-agent coding workspace: a task board, session handoff notes, a review queue, cost tracking and YAML workflows for coding-agent CLIs (Claude Code, Codex, or any CLI you wrap).

AgentDesk does **not** try to be another coding agent. It is the operations layer around the agents your team already runs: who is working on what, what changed, what needs your sign-off, what it cost.

## Features (MVP)

- **Task board** — queued / running / waiting review / done / failed, with retries.
- **Handoff summaries** — when a session finishes, a structured note (goal, done, open, next, files) is generated and stored so the next session (or a teammate) can continue.
- **Review queue** — agents never merge on their own. A finished run becomes `waiting_review`; a human approves, or rejects with a comment and the task is re-queued automatically. The reviewer comment and the previous handoff summary (plus the last failed output on retries) are passed into the next prompt, so an agent that asked a follow-up question ("你在哪个城市？") can be answered with Reject & rerun ("我在上海").
- **Cost tracking** — token usage per task/session with configurable price table and estimated USD cost.
- **YAML workflows** — run a multi-step routine (e.g. tests then build) locally and store the results.
- **Worktree isolation** — when a task points at a git repo, each run gets its own `git worktree`, so parallel agents do not stomp on each other's files.
- **PR after approval** — once a task is approved, `agentdesk task pr <id>` commits the worktree, pushes a branch and opens a PR with the GitHub CLI.
- **Team mode (optional)** — member tokens with `AGENTDESK_AUTH=1`, an audit log, a monthly cost budget per repo and usage reports by day / repo / model.
- **Local-first** — SQLite database, no cloud dependency; the built web UI is served by the same server.

## Requirements

- Node.js **>= 22.5** (uses the built-in `node:sqlite`; no native build step)
- pnpm 11

## Quick start

```bash
pnpm install
pnpm -r build

# start API + web UI on http://127.0.0.1:4317
node packages/cli/dist/index.js start --port 4317 --db ./agentdesk.db
```

Open `http://127.0.0.1:4317` for the board. The default adapter is `mock`, which needs no external tool.

### CLI

```bash
export AGENTDESK_URL=http://127.0.0.1:4317

node packages/cli/dist/index.js task add "Fix flaky checkout test" --adapter mock --desc "Investigate and fix"
node packages/cli/dist/index.js task list
node packages/cli/dist/index.js task run <task-id>
node packages/cli/dist/index.js task show <task-id>
node packages/cli/dist/index.js task pr <task-id>      # after approval: push branch + open PR
node packages/cli/dist/index.js review list
node packages/cli/dist/index.js review approve <task-id>
node packages/cli/dist/index.js review reject <task-id> --comment "add a test"
node packages/cli/dist/index.js workflow add examples/workflow.yaml
node packages/cli/dist/index.js workflow run <workflow-id> --cwd .
node packages/cli/dist/index.js status
```

After building, you can also `pnpm link --global` inside `packages/cli` to get an `agentdesk` command.

### Dev mode

```bash
pnpm dev:server      # Fastify on :4317
pnpm dev:web         # Vite on :5173, proxies /api to :4317
```

## Adapters

| Name | How it runs |
| --- | --- |
| `mock` | Built-in fake agent for demos/tests (prompt containing `[fail]` simulates a crash). |
| `claude` | Spawns `claude` (or `AGENTDESK_CLAUDE_CMD`). |
| `codex` | Spawns `codex exec --json` (or `AGENTDESK_CODEX_CMD`) and parses the JSONL event stream. |

Environment variables:

- `AGENTDESK_CLAUDE_CMD`, `AGENTDESK_CLAUDE_ARGS` — command and JSON array of args; use `{prompt}` as a placeholder (e.g. `'["-p", "{prompt}"]'`). If no placeholder is present the prompt is sent on stdin.
- `AGENTDESK_CODEX_CMD`, `AGENTDESK_CODEX_ARGS` — same for Codex. Default args are `["exec", "--json", "{prompt}"]`; agent messages are extracted from `item.completed` events and token usage from `turn.completed` (`input_tokens`, `output_tokens`).
- `AGENTDESK_CODEX_MODEL` — model name used for Codex cost lookup (the CLI event stream does not report it; default `codex`).
- `AGENTDESK_ADAPTER_TIMEOUT_MS` — per-run timeout (default 600000).
- `AGENTDESK_DISABLE_CLI_ADAPTERS=1` — expose only `mock`.

Token usage is extracted best-effort from JSON lines printed by the CLI (`usage.input_tokens` / `prompt_tokens`, `usage.output_tokens` / `completion_tokens`). CLI stderr warnings are kept out of the session output on success; they are only appended when a run fails, and the handoff template filters out log noise such as timestamps, node warnings and `tokens used` counters.

## Handoff generation

By default handoffs use a deterministic template built from the session output. To use an LLM instead, point AgentDesk at any OpenAI-compatible endpoint:

```bash
export AGENTDESK_LLM_BASE_URL=https://api.example.com/v1
export AGENTDESK_LLM_API_KEY=sk-...
export AGENTDESK_LLM_MODEL=deepseek-v4.1-flash-1214
```

If the call fails, the template is used, so a handoff is always produced.

## Cost tracking

Prices live in `packages/server/src/usage.ts` (USD per 1M tokens). Override or add models with:

```bash
export AGENTDESK_PRICING_JSON='{"deepseek-v4.1-flash-1214":{"input":0.1,"output":0.3}}'
```

Numbers are local estimates, not billing records. Bulk token reporting is also available via `POST /api/usage`.

## Team mode

Single-machine mode needs no login. Turn on team mode to require member tokens:

```bash
AGENTDESK_AUTH=1 node packages/cli/dist/index.js start --port 4317 --db ./agentdesk.db
# prints: Auth enabled. Admin token: <token>   (or set AGENTDESK_ADMIN_TOKEN yourself)
```

```bash
export AGENTDESK_URL=http://127.0.0.1:4317
export AGENTDESK_TOKEN=<admin token from startup>

agentdesk member add "alice" --role member   # prints the new member's token (use as AGENTDESK_TOKEN)
agentdesk member list
agentdesk member disable <member-id>

agentdesk audit list --limit 50               # who did what: task.create/start/approve/reject, workflow.run, budget.set, task.pr ...
agentdesk budget set "*" 20                   # global monthly budget in USD
agentdesk budget set /path/to/repo 5          # per-repo monthly budget
agentdesk budget list
agentdesk usage report --days 30              # by day, by repo, by model
agentdesk task pr <task-id>                   # only after the task is approved (done)
```

- Budgets are checked when a task is created: once the current UTC month's spend reaches the budget, `POST /api/tasks` returns `402` with `monthlyUsd` and `spentUsd`.
- The audit log records task, review, workflow, member, budget and PR actions with the acting member name.
- The web UI accepts a token through `?token=<token>` or the "Save token" prompt shown after a `401` (stored in `localStorage`).

## API (summary)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | liveness |
| GET | `/api/stats` | task counts, pending reviews, token/cost totals |
| GET | `/api/adapters` | available adapters |
| POST/GET | `/api/tasks` | create / list tasks |
| GET | `/api/tasks/:id` | task + sessions + handoffs + reviews + usage |
| POST | `/api/tasks/:id/start` | enqueue a queued/failed task |
| POST | `/api/tasks/:id/review` | `{decision: "approve" \| "reject" \| "rerun", comment?}` |
| GET | `/api/reviews?status=pending` | review queue |
| POST | `/api/tasks/:id/pr` | commit worktree, push branch and open a PR (approved tasks only) |
| GET | `/api/usage/summary` | cost summary |
| GET | `/api/usage/report?days=30` | cost/token report by day, repo and model |
| GET/PUT | `/api/budgets` | list budgets with month-to-date spend / set `{repo, monthlyUsd}` (`"*"` = global) |
| GET/POST | `/api/members` | list members / invite a member `{name, role?}` (admin only) |
| POST | `/api/members/:id/disable` | disable a member (admin only) |
| GET | `/api/audit?limit=100` | audit log |
| POST | `/api/workflows` | create workflow from `{yaml}` |
| POST | `/api/workflows/:id/run` | run workflow (`{cwd?}`) |
| GET | `/api/workflows/:id/runs` | run history |

## Tests

```bash
pnpm -r test
```

Covers the task state machine, cost estimation, usage extraction, Codex JSONL parsing, handoff noise filtering, workflow parsing/execution, the full API flow (create → run → handoff → review → approve/reject; failure retries; stats; workflows), team auth/members/audit/budgets/report and PR creation against a real git remote.

## Known limitations / next steps

- Web UI is a polling dashboard (2s); team mode uses member tokens (no SSO, no passwords).
- Real CLI adapters assume non-interactive modes; verify per CLI version (`claude` was not installed on the dev machine, only `codex` was exercised end to end).
- Handoffs are template-based unless an LLM endpoint is configured.
- PR creation needs `git` with a pushable `origin` and the GitHub CLI (`gh`) logged in; `AGENTDESK_GH_CMD` overrides the `gh` binary.
- Budgets block new tasks (402) but do not stop an already running task.
- Next: hosted sync, SSO, failure-reason classification, billing.
