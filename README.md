# AgentDesk

Multi-agent coding workspace: a task board, session handoff notes, a review queue, cost tracking and YAML workflows for coding-agent CLIs (Claude Code, Codex, or any CLI you wrap).

AgentDesk does **not** try to be another coding agent. It is the operations layer around the agents your team already runs: who is working on what, what changed, what needs your sign-off, what it cost.

## Features (MVP)

- **Task board** — queued / running / waiting review / done / failed, with retries.
- **Handoff summaries** — when a session finishes, a structured note (goal, done, open, next, files) is generated and stored so the next session (or a teammate) can continue.
- **Review queue** — agents never merge on their own. A finished run becomes `waiting_review`; a human approves, or rejects and the task is re-queued automatically.
- **Cost tracking** — token usage per task/session with configurable price table and estimated USD cost.
- **YAML workflows** — run a multi-step routine (e.g. tests then build) locally and store the results.
- **Worktree isolation** — when a task points at a git repo, each run gets its own `git worktree`, so parallel agents do not stomp on each other's files.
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
| `codex` | Spawns `codex` (or `AGENTDESK_CODEX_CMD`). |

Environment variables:

- `AGENTDESK_CLAUDE_CMD`, `AGENTDESK_CLAUDE_ARGS` — command and JSON array of args; use `{prompt}` as a placeholder (e.g. `'["-p", "{prompt}"]'`). If no placeholder is present the prompt is sent on stdin.
- `AGENTDESK_CODEX_CMD`, `AGENTDESK_CODEX_ARGS` — same for Codex.
- `AGENTDESK_ADAPTER_TIMEOUT_MS` — per-run timeout (default 600000).
- `AGENTDESK_DISABLE_CLI_ADAPTERS=1` — expose only `mock`.

Token usage is extracted best-effort from JSON lines printed by the CLI (`usage.input_tokens` / `prompt_tokens`, `usage.output_tokens` / `completion_tokens`).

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
| GET | `/api/usage/summary` | cost summary |
| POST | `/api/workflows` | create workflow from `{yaml}` |
| POST | `/api/workflows/:id/run` | run workflow (`{cwd?}`) |
| GET | `/api/workflows/:id/runs` | run history |

## Tests

```bash
pnpm -r test
```

Covers the task state machine, cost estimation, usage extraction, workflow parsing/execution, and the full API flow (create → run → handoff → review → approve/reject; failure retries; stats; workflows).

## Known limitations / next steps

- Web UI is a polling dashboard (2s), no auth yet — keep it on localhost.
- Real CLI adapters assume non-interactive modes; verify per CLI version.
- Handoffs are template-based unless an LLM endpoint is configured.
- Next: team auth/SSO, hosted sync, per-repo cost budgets, PR creation, multi-user audit log.
