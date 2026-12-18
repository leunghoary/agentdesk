#!/usr/bin/env node
import { parseArgs } from "node:util";
import { buildApp } from "@agentdesk/server";

const BASE_URL = process.env.AGENTDESK_URL ?? "http://127.0.0.1:4317";

function help(): void {
  console.log(`agentdesk — multi-agent coding workspace

Usage:
  agentdesk start [--port 4317] [--db ./agentdesk.db]
  agentdesk status
  agentdesk task list
  agentdesk task add <title> [--repo <path>] [--adapter mock|claude|codex] [--desc <text>]
  agentdesk task run <task-id>
  agentdesk task show <task-id>
  agentdesk task pr <task-id>
  agentdesk review approve <task-id> [--comment <text>]
  agentdesk review reject <task-id> [--comment <text>]
  agentdesk review list
  agentdesk workflow list
  agentdesk workflow add <yaml-file>
  agentdesk workflow run <workflow-id> [--cwd <path>]
  agentdesk member list | add <name> [--role admin|member] | disable <member-id>
  agentdesk audit list [--limit 50]
  agentdesk budget list | set <repo|*> <monthlyUsd>
  agentdesk usage report [--days 30]

Environment:
  AGENTDESK_URL    server url (default http://127.0.0.1:4317)
  AGENTDESK_TOKEN  member token when the server runs with AGENTDESK_AUTH=1
`);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = process.env.AGENTDESK_TOKEN;
  const response = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(token ? { "x-agentdesk-token": token } : {}),
      ...(init?.headers ?? {})
    }
  });
  const text = await response.text();
  const data = text ? (JSON.parse(text) as T) : ({} as T);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${JSON.stringify(data)}`);
  }
  return data;
}

function printTable(rows: Array<Record<string, unknown>>): void {
  if (rows.length === 0) {
    console.log("(empty)");
    return;
  }
  const columns = Object.keys(rows[0]);
  const widths = columns.map((col) =>
    Math.max(col.length, ...rows.map((row) => String(row[col] ?? "").length))
  );
  const line = (values: string[]) => values.map((value, i) => value.padEnd(widths[i])).join("  ");
  console.log(line(columns));
  console.log(line(widths.map((width) => "-".repeat(width))));
  for (const row of rows) {
    console.log(line(columns.map((col) => String(row[col] ?? ""))));
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help") {
    help();
    return;
  }

  if (command === "start") {
    const { values } = parseArgs({
      args: rest,
      options: {
        port: { type: "string", default: "4317" },
        db: { type: "string", default: "./agentdesk.db" }
      }
    });
    const port = Number(values.port);
    const { app, bootstrapToken } = await buildApp({
      dbPath: values.db,
      serveWeb: true,
      logger: false
    });
    await app.listen({ port, host: "127.0.0.1" });
    console.log(`AgentDesk running at http://127.0.0.1:${port}`);
    if (bootstrapToken) {
      console.log(`Auth enabled. Admin token: ${bootstrapToken}`);
      console.log("Use it as AGENTDESK_TOKEN for the CLI, or open the web UI and paste it there.");
    }
    return;
  }

  if (command === "status") {
    const stats = await request<Record<string, unknown>>("/api/stats");
    console.log(JSON.stringify(stats, null, 2));
    return;
  }

  if (command === "task") {
    const [sub, ...args] = rest;
    if (sub === "list") {
      const { tasks } = await request<{ tasks: Array<Record<string, unknown>> }>("/api/tasks");
      printTable(
        tasks.map((task) => ({
          id: String(task.id).slice(0, 8),
          title: task.title,
          status: task.status,
          adapter: task.adapter,
          retries: task.retries,
          cost: task.costUsd
        }))
      );
      return;
    }
    if (sub === "add") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          repo: { type: "string" },
          adapter: { type: "string", default: "mock" },
          desc: { type: "string" }
        }
      });
      const title = positionals.join(" ").trim();
      if (!title) throw new Error("title is required");
      const task = await request<Record<string, unknown>>("/api/tasks", {
        method: "POST",
        body: JSON.stringify({
          title,
          repo: values.repo,
          adapter: values.adapter,
          description: values.desc
        })
      });
      console.log(`created task ${task.id} (${task.status})`);
      return;
    }
    if (sub === "run") {
      const id = args[0];
      if (!id) throw new Error("task id is required");
      await request(`/api/tasks/${id}/start`, { method: "POST", body: "{}" });
      console.log(`started task ${id}`);
      return;
    }
    if (sub === "show") {
      const id = args[0];
      if (!id) throw new Error("task id is required");
      const detail = await request<Record<string, unknown>>(`/api/tasks/${id}`);
      console.log(JSON.stringify(detail, null, 2));
      return;
    }
    if (sub === "pr") {
      const id = args[0];
      if (!id) throw new Error("task id is required");
      const result = await request<{ pr: Record<string, unknown> }>(`/api/tasks/${id}/pr`, {
        method: "POST",
        body: "{}"
      });
      console.log(`opened PR ${result.pr.url} (${result.pr.branch})`);
      return;
    }
    help();
    return;
  }

  if (command === "review") {
    const [sub, ...args] = rest;
    if (sub === "list") {
      const { reviews } = await request<{ reviews: Array<Record<string, unknown>> }>(
        "/api/reviews?status=pending"
      );
      printTable(
        reviews.map((review) => ({
          id: String(review.id).slice(0, 8),
          task: String(review.taskId).slice(0, 8),
          title: (review.task as Record<string, unknown> | undefined)?.title ?? "",
          status: review.status
        }))
      );
      return;
    }
    if (sub === "approve" || sub === "reject") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { comment: { type: "string" } }
      });
      const id = positionals[0];
      if (!id) throw new Error("task id is required");
      await request(`/api/tasks/${id}/review`, {
        method: "POST",
        body: JSON.stringify({ decision: sub, comment: values.comment })
      });
      console.log(`review ${sub} for task ${id}`);
      return;
    }
    help();
    return;
  }

  if (command === "workflow") {
    const [sub, ...args] = rest;
    if (sub === "list") {
      const { workflows } = await request<{ workflows: Array<Record<string, unknown>> }>(
        "/api/workflows"
      );
      printTable(workflows.map((w) => ({ id: String(w.id).slice(0, 8), name: w.name })));
      return;
    }
    if (sub === "add") {
      const { readFileSync } = await import("node:fs");
      const file = args[0];
      if (!file) throw new Error("yaml file path is required");
      const yaml = readFileSync(file, "utf8");
      const workflow = await request<Record<string, unknown>>("/api/workflows", {
        method: "POST",
        body: JSON.stringify({ yaml })
      });
      console.log(`created workflow ${workflow.id} (${workflow.name})`);
      return;
    }
    if (sub === "run") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { cwd: { type: "string" } }
      });
      const id = positionals[0];
      if (!id) throw new Error("workflow id is required");
      const result = await request<Record<string, unknown>>(`/api/workflows/${id}/run`, {
        method: "POST",
        body: JSON.stringify({ cwd: values.cwd })
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    help();
    return;
  }

  if (command === "member") {
    const [sub, ...args] = rest;
    if (sub === "list") {
      const { members } = await request<{ members: Array<Record<string, unknown>> }>(
        "/api/members"
      );
      printTable(
        members.map((member) => ({
          id: String(member.id).slice(0, 8),
          name: member.name,
          role: member.role,
          active: member.active,
          token: member.token
        }))
      );
      return;
    }
    if (sub === "add") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { role: { type: "string", default: "member" } }
      });
      const name = positionals.join(" ").trim();
      if (!name) throw new Error("member name is required");
      const member = await request<Record<string, unknown>>("/api/members", {
        method: "POST",
        body: JSON.stringify({ name, role: values.role })
      });
      console.log(`created member ${member.id} (${member.role})`);
      console.log(`token: ${member.token}`);
      return;
    }
    if (sub === "disable") {
      const id = args[0];
      if (!id) throw new Error("member id is required");
      await request(`/api/members/${id}/disable`, { method: "POST", body: "{}" });
      console.log(`disabled member ${id}`);
      return;
    }
    help();
    return;
  }

  if (command === "audit") {
    const [sub, ...args] = rest;
    if (sub === "list") {
      const { values } = parseArgs({ args, options: { limit: { type: "string", default: "50" } } });
      const { entries } = await request<{ entries: Array<Record<string, unknown>> }>(
        `/api/audit?limit=${encodeURIComponent(values.limit)}`
      );
      printTable(
        entries.map((entry) => ({
          time: String(entry.createdAt).slice(0, 19),
          actor: entry.actor,
          action: entry.action,
          target: String(entry.target ?? "").slice(0, 12),
          detail: String(entry.detail ?? "").slice(0, 40)
        }))
      );
      return;
    }
    help();
    return;
  }

  if (command === "budget") {
    const [sub, ...args] = rest;
    if (sub === "list") {
      const { budgets } = await request<{ budgets: Array<Record<string, unknown>> }>("/api/budgets");
      printTable(
        budgets.map((budget) => ({
          repo: budget.repo,
          monthlyUsd: budget.monthlyUsd,
          spentUsd: budget.spentUsd
        }))
      );
      return;
    }
    if (sub === "set") {
      const [repo, amount] = args;
      if (!repo || amount === undefined) throw new Error("usage: agentdesk budget set <repo|*> <monthlyUsd>");
      const result = await request<Record<string, unknown>>("/api/budgets", {
        method: "PUT",
        body: JSON.stringify({ repo, monthlyUsd: Number(amount) })
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    help();
    return;
  }

  if (command === "usage") {
    const [sub, ...args] = rest;
    if (sub === "report") {
      const { values } = parseArgs({ args, options: { days: { type: "string", default: "30" } } });
      const report = await request<Record<string, unknown>>(
        `/api/usage/report?days=${encodeURIComponent(values.days)}`
      );
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    help();
    return;
  }

  help();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
