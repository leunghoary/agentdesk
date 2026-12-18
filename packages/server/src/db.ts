import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type {
  AuditEntry,
  Budget,
  Handoff,
  HandoffSummary,
  Member,
  PullRequestRecord,
  Review,
  ReviewStatus,
  Session,
  Task,
  TaskStatus,
  UsageRecord,
  UsageReport,
  Workflow,
  WorkflowRun,
  WorkflowStepResult
} from "./types.js";
import { estimateCost } from "./usage.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  repo TEXT,
  adapter TEXT NOT NULL DEFAULT 'mock',
  status TEXT NOT NULL,
  retries INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  adapter TEXT NOT NULL,
  status TEXT NOT NULL,
  prompt TEXT,
  output TEXT,
  exit_code INTEGER,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  model TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  status TEXT NOT NULL,
  comment TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE TABLE IF NOT EXISTS usage (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  session_id TEXT,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  definition TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  status TEXT NOT NULL,
  steps TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  token TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS budgets (
  repo TEXT PRIMARY KEY,
  monthly_usd REAL NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_prs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  branch TEXT NOT NULL,
  url TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

function now(): string {
  return new Date().toISOString();
}

type Row = Record<string, unknown>;

export class Store {
  private db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ---------- tasks ----------
  createTask(input: {
    title: string;
    description?: string | null;
    repo?: string | null;
    adapter?: string;
  }): Task {
    const id = randomUUID();
    const ts = now();
    this.db
      .prepare(
        "INSERT INTO tasks (id, title, description, repo, adapter, status, retries, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)"
      )
      .run(
        id,
        input.title,
        input.description ?? null,
        input.repo ?? null,
        input.adapter ?? "mock",
        "queued",
        ts,
        ts
      );
    return this.getTask(id)!;
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Row | undefined;
    return row ? mapTask(row) : null;
  }

  listTasks(): Task[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC")
      .all() as Row[];
    return rows.map(mapTask);
  }

  updateTask(
    id: string,
    patch: Partial<Pick<Task, "status" | "retries" | "adapter" | "repo" | "description">>
  ): Task {
    const current = this.getTask(id);
    if (!current) throw new Error(`Task not found: ${id}`);
    const next = { ...current, ...patch };
    this.db
      .prepare(
        "UPDATE tasks SET status = ?, retries = ?, adapter = ?, repo = ?, description = ?, updated_at = ? WHERE id = ?"
      )
      .run(
        next.status,
        next.retries,
        next.adapter,
        next.repo ?? null,
        next.description ?? null,
        now(),
        id
      );
    return this.getTask(id)!;
  }

  taskCounts(): Record<TaskStatus, number> {
    const counts: Record<TaskStatus, number> = {
      queued: 0,
      running: 0,
      waiting_review: 0,
      done: 0,
      failed: 0
    };
    const rows = this.db
      .prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status")
      .all() as Row[];
    for (const row of rows) {
      const status = String(row.status) as TaskStatus;
      if (status in counts) counts[status] = Number(row.n);
    }
    return counts;
  }

  // ---------- sessions ----------
  createSession(input: { taskId: string; adapter: string; prompt: string }): Session {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO sessions (id, task_id, adapter, status, prompt, started_at) VALUES (?, ?, ?, 'running', ?, ?)"
      )
      .run(id, input.taskId, input.adapter, input.prompt, now());
    return this.getSession(id)!;
  }

  getSession(id: string): Session | null {
    const row = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Row | undefined;
    return row ? mapSession(row) : null;
  }

  listSessions(taskId: string): Session[] {
    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE task_id = ? ORDER BY started_at ASC")
      .all(taskId) as Row[];
    return rows.map(mapSession);
  }

  finishSession(
    id: string,
    patch: { status: "completed" | "failed"; output: string; exitCode: number | null }
  ): Session {
    this.db
      .prepare("UPDATE sessions SET status = ?, output = ?, exit_code = ?, ended_at = ? WHERE id = ?")
      .run(patch.status, patch.output, patch.exitCode, now(), id);
    return this.getSession(id)!;
  }

  // ---------- handoffs ----------
  createHandoff(input: {
    taskId: string;
    summary: HandoffSummary;
    model?: string | null;
    inputTokens?: number;
    outputTokens?: number;
  }): Handoff {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO handoffs (id, task_id, summary, model, input_tokens, output_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        id,
        input.taskId,
        JSON.stringify(input.summary),
        input.model ?? null,
        input.inputTokens ?? 0,
        input.outputTokens ?? 0,
        now()
      );
    return this.getHandoffById(id)!;
  }

  getHandoffById(id: string): Handoff | null {
    const row = this.db.prepare("SELECT * FROM handoffs WHERE id = ?").get(id) as Row | undefined;
    return row ? mapHandoff(row) : null;
  }

  latestHandoff(taskId: string): Handoff | null {
    const row = this.db
      .prepare("SELECT * FROM handoffs WHERE task_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(taskId) as Row | undefined;
    return row ? mapHandoff(row) : null;
  }

  listHandoffs(taskId: string): Handoff[] {
    const rows = this.db
      .prepare("SELECT * FROM handoffs WHERE task_id = ? ORDER BY created_at ASC")
      .all(taskId) as Row[];
    return rows.map(mapHandoff);
  }

  // ---------- reviews ----------
  createReview(taskId: string): Review {
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO reviews (id, task_id, status, created_at) VALUES (?, ?, 'pending', ?)")
      .run(id, taskId, now());
    return this.getReview(id)!;
  }

  getReview(id: string): Review | null {
    const row = this.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as Row | undefined;
    return row ? mapReview(row) : null;
  }

  pendingReviewForTask(taskId: string): Review | null {
    const row = this.db
      .prepare("SELECT * FROM reviews WHERE task_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1")
      .get(taskId) as Row | undefined;
    return row ? mapReview(row) : null;
  }

  listReviews(status?: ReviewStatus): Review[] {
    const rows = status
      ? (this.db
          .prepare("SELECT * FROM reviews WHERE status = ? ORDER BY created_at DESC")
          .all(status) as Row[])
      : (this.db.prepare("SELECT * FROM reviews ORDER BY created_at DESC").all() as Row[]);
    return rows.map(mapReview);
  }

  decideReview(id: string, status: ReviewStatus, comment?: string | null): Review {
    this.db
      .prepare("UPDATE reviews SET status = ?, comment = ?, decided_at = ? WHERE id = ?")
      .run(status, comment ?? null, now(), id);
    return this.getReview(id)!;
  }

  // ---------- usage ----------
  addUsage(input: {
    taskId?: string | null;
    sessionId?: string | null;
    model: string;
    inputTokens: number;
    outputTokens: number;
  }): UsageRecord {
    const id = randomUUID();
    const cost = estimateCost(input.model, input.inputTokens, input.outputTokens);
    this.db
      .prepare(
        "INSERT INTO usage (id, task_id, session_id, model, input_tokens, output_tokens, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        id,
        input.taskId ?? null,
        input.sessionId ?? null,
        input.model,
        input.inputTokens,
        input.outputTokens,
        cost,
        now()
      );
    return this.getUsage(id)!;
  }

  getUsage(id: string): UsageRecord | null {
    const row = this.db.prepare("SELECT * FROM usage WHERE id = ?").get(id) as Row | undefined;
    return row ? mapUsage(row) : null;
  }

  listUsage(taskId?: string): UsageRecord[] {
    const rows = taskId
      ? (this.db
          .prepare("SELECT * FROM usage WHERE task_id = ? ORDER BY created_at ASC")
          .all(taskId) as Row[])
      : (this.db.prepare("SELECT * FROM usage ORDER BY created_at ASC").all() as Row[]);
    return rows.map(mapUsage);
  }

  usageSummary(): {
    totalCostUsd: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    byModel: Array<{ model: string; costUsd: number; inputTokens: number; outputTokens: number }>;
  } {
    const rows = this.db
      .prepare(
        "SELECT model, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(cost_usd) AS cost FROM usage GROUP BY model ORDER BY cost DESC"
      )
      .all() as Row[];
    const byModel = rows.map((row) => ({
      model: String(row.model),
      costUsd: Number(row.cost ?? 0),
      inputTokens: Number(row.input_tokens ?? 0),
      outputTokens: Number(row.output_tokens ?? 0)
    }));
    return {
      totalCostUsd: byModel.reduce((sum, row) => sum + row.costUsd, 0),
      totalInputTokens: byModel.reduce((sum, row) => sum + row.inputTokens, 0),
      totalOutputTokens: byModel.reduce((sum, row) => sum + row.outputTokens, 0),
      byModel
    };
  }

  // ---------- workflows ----------
  saveWorkflow(input: { name: string; definition: string }): Workflow {
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO workflows (id, name, definition, created_at) VALUES (?, ?, ?, ?)")
      .run(id, input.name, input.definition, now());
    return this.getWorkflow(id)!;
  }

  getWorkflow(id: string): Workflow | null {
    const row = this.db.prepare("SELECT * FROM workflows WHERE id = ?").get(id) as Row | undefined;
    return row ? mapWorkflow(row) : null;
  }

  listWorkflows(): Workflow[] {
    const rows = this.db
      .prepare("SELECT * FROM workflows ORDER BY created_at DESC")
      .all() as Row[];
    return rows.map(mapWorkflow);
  }

  saveWorkflowRun(input: {
    workflowId: string;
    status: "passed" | "failed";
    steps: WorkflowStepResult[];
    startedAt: string;
  }): WorkflowRun {
    const id = randomUUID();
    const endedAt = now();
    this.db
      .prepare(
        "INSERT INTO workflow_runs (id, workflow_id, status, steps, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(id, input.workflowId, input.status, JSON.stringify(input.steps), input.startedAt, endedAt);
    return this.getWorkflowRun(id)!;
  }

  getWorkflowRun(id: string): WorkflowRun | null {
    const row = this.db.prepare("SELECT * FROM workflow_runs WHERE id = ?").get(id) as Row | undefined;
    return row ? mapWorkflowRun(row) : null;
  }

  listWorkflowRuns(workflowId: string): WorkflowRun[] {
    const rows = this.db
      .prepare("SELECT * FROM workflow_runs WHERE workflow_id = ? ORDER BY started_at DESC")
      .all(workflowId) as Row[];
    return rows.map(mapWorkflowRun);
  }

  // ---------- members ----------
  createMember(input: { name: string; role?: "admin" | "member"; token?: string }): Member {
    const id = randomUUID();
    const token = input.token ?? randomUUID();
    this.db
      .prepare(
        "INSERT INTO members (id, name, role, token, active, created_at) VALUES (?, ?, ?, ?, 1, ?)"
      )
      .run(id, input.name, input.role ?? "member", token, now());
    return this.getMember(id)!;
  }

  getMember(id: string): Member | null {
    const row = this.db.prepare("SELECT * FROM members WHERE id = ?").get(id) as Row | undefined;
    return row ? mapMember(row) : null;
  }

  listMembers(): Member[] {
    const rows = this.db.prepare("SELECT * FROM members ORDER BY created_at ASC").all() as Row[];
    return rows.map(mapMember);
  }

  findMemberByToken(token: string): Member | null {
    const row = this.db.prepare("SELECT * FROM members WHERE token = ?").get(token) as
      | Row
      | undefined;
    return row ? mapMember(row) : null;
  }

  setMemberActive(id: string, active: boolean): Member | null {
    this.db.prepare("UPDATE members SET active = ? WHERE id = ?").run(active ? 1 : 0, id);
    return this.getMember(id);
  }

  // ---------- audit ----------
  addAudit(input: { actor: string; action: string; target?: string | null; detail?: string | null }): AuditEntry {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO audit_log (id, actor, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(id, input.actor, input.action, input.target ?? null, input.detail ?? null, now());
    const row = this.db.prepare("SELECT * FROM audit_log WHERE id = ?").get(id) as Row;
    return mapAudit(row);
  }

  listAudit(limit = 100): AuditEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM audit_log ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(Math.max(1, Math.min(1000, Math.floor(limit)))) as Row[];
    return rows.map(mapAudit);
  }

  // ---------- budgets / usage reports ----------
  upsertBudget(repo: string, monthlyUsd: number): Budget {
    this.db
      .prepare(
        "INSERT INTO budgets (repo, monthly_usd, updated_at) VALUES (?, ?, ?) ON CONFLICT(repo) DO UPDATE SET monthly_usd = excluded.monthly_usd, updated_at = excluded.updated_at"
      )
      .run(repo, monthlyUsd, now());
    return this.getBudget(repo)!;
  }

  getBudget(repo: string): Budget | null {
    const row = this.db.prepare("SELECT * FROM budgets WHERE repo = ?").get(repo) as Row | undefined;
    return row ? mapBudget(row) : null;
  }

  listBudgets(): Budget[] {
    const rows = this.db.prepare("SELECT * FROM budgets ORDER BY repo ASC").all() as Row[];
    return rows.map(mapBudget);
  }

  /** Spend in the current UTC calendar month; pass a repo to scope it. */
  monthlySpend(repo?: string | null): number {
    const start = new Date();
    start.setUTCDate(1);
    start.setUTCHours(0, 0, 0, 0);
    const since = start.toISOString();
    if (repo) {
      const row = this.db
        .prepare(
          "SELECT COALESCE(SUM(u.cost_usd), 0) AS cost FROM usage u JOIN tasks t ON t.id = u.task_id WHERE u.created_at >= ? AND t.repo = ?"
        )
        .get(since, repo) as Row;
      return Number(row.cost ?? 0);
    }
    const row = this.db
      .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM usage WHERE created_at >= ?")
      .get(since) as Row;
    return Number(row.cost ?? 0);
  }

  usageReport(days = 30): UsageReport {
    const safeDays = Math.max(1, Math.min(365, Math.floor(days)));
    const since = new Date(Date.now() - safeDays * 86_400_000).toISOString();

    const byDay = (
      this.db
        .prepare(
          "SELECT substr(created_at, 1, 10) AS day, SUM(cost_usd) AS cost, SUM(input_tokens) AS inp, SUM(output_tokens) AS outp FROM usage WHERE created_at >= ? GROUP BY day ORDER BY day ASC"
        )
        .all(since) as Row[]
    ).map((row) => ({
      day: String(row.day),
      costUsd: Number(row.cost ?? 0),
      inputTokens: Number(row.inp ?? 0),
      outputTokens: Number(row.outp ?? 0)
    }));

    const byRepo = (
      this.db
        .prepare(
          "SELECT COALESCE(t.repo, '(none)') AS repo, SUM(u.cost_usd) AS cost, SUM(u.input_tokens) AS inp, SUM(u.output_tokens) AS outp FROM usage u LEFT JOIN tasks t ON t.id = u.task_id WHERE u.created_at >= ? GROUP BY repo ORDER BY cost DESC"
        )
        .all(since) as Row[]
    ).map((row) => ({
      repo: String(row.repo),
      costUsd: Number(row.cost ?? 0),
      inputTokens: Number(row.inp ?? 0),
      outputTokens: Number(row.outp ?? 0)
    }));

    const byModel = (
      this.db
        .prepare(
          "SELECT model, SUM(cost_usd) AS cost, SUM(input_tokens) AS inp, SUM(output_tokens) AS outp FROM usage WHERE created_at >= ? GROUP BY model ORDER BY cost DESC"
        )
        .all(since) as Row[]
    ).map((row) => ({
      model: String(row.model),
      costUsd: Number(row.cost ?? 0),
      inputTokens: Number(row.inp ?? 0),
      outputTokens: Number(row.outp ?? 0)
    }));

    return {
      since,
      total: {
        costUsd: byModel.reduce((sum, row) => sum + row.costUsd, 0),
        inputTokens: byModel.reduce((sum, row) => sum + row.inputTokens, 0),
        outputTokens: byModel.reduce((sum, row) => sum + row.outputTokens, 0)
      },
      byDay,
      byRepo,
      byModel
    };
  }

  // ---------- pull requests ----------
  saveTaskPr(input: { taskId: string; branch: string; url: string }): PullRequestRecord {
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO task_prs (id, task_id, branch, url, created_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run(id, input.taskId, input.branch, input.url, now());
    const row = this.db.prepare("SELECT * FROM task_prs WHERE id = ?").get(id) as Row;
    return mapTaskPr(row);
  }

  listTaskPrs(taskId: string): PullRequestRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM task_prs WHERE task_id = ? ORDER BY created_at ASC")
      .all(taskId) as Row[];
    return rows.map(mapTaskPr);
  }
}

function mapTask(row: Row): Task {
  return {
    id: String(row.id),
    title: String(row.title),
    description: (row.description as string | null) ?? null,
    repo: (row.repo as string | null) ?? null,
    adapter: String(row.adapter),
    status: row.status as TaskStatus,
    retries: Number(row.retries),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

function mapSession(row: Row): Session {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    adapter: String(row.adapter),
    status: row.status as Session["status"],
    prompt: (row.prompt as string | null) ?? null,
    output: (row.output as string | null) ?? null,
    exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
    startedAt: String(row.started_at),
    endedAt: (row.ended_at as string | null) ?? null
  };
}

function mapHandoff(row: Row): Handoff {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    summary: JSON.parse(String(row.summary)) as HandoffSummary,
    model: (row.model as string | null) ?? null,
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    createdAt: String(row.created_at)
  };
}

function mapReview(row: Row): Review {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    status: row.status as ReviewStatus,
    comment: (row.comment as string | null) ?? null,
    createdAt: String(row.created_at),
    decidedAt: (row.decided_at as string | null) ?? null
  };
}

function mapUsage(row: Row): UsageRecord {
  return {
    id: String(row.id),
    taskId: (row.task_id as string | null) ?? null,
    sessionId: (row.session_id as string | null) ?? null,
    model: String(row.model),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    costUsd: Number(row.cost_usd),
    createdAt: String(row.created_at)
  };
}

function mapWorkflow(row: Row): Workflow {
  return {
    id: String(row.id),
    name: String(row.name),
    definition: String(row.definition),
    createdAt: String(row.created_at)
  };
}

function mapWorkflowRun(row: Row): WorkflowRun {
  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    status: row.status as WorkflowRun["status"],
    steps: JSON.parse(String(row.steps)) as WorkflowStepResult[],
    startedAt: String(row.started_at),
    endedAt: (row.ended_at as string | null) ?? null
  };
}

function mapMember(row: Row): Member {
  return {
    id: String(row.id),
    name: String(row.name),
    role: row.role === "admin" ? "admin" : "member",
    token: String(row.token),
    active: Number(row.active) === 1,
    createdAt: String(row.created_at)
  };
}

function mapAudit(row: Row): AuditEntry {
  return {
    id: String(row.id),
    actor: String(row.actor),
    action: String(row.action),
    target: (row.target as string | null) ?? null,
    detail: (row.detail as string | null) ?? null,
    createdAt: String(row.created_at)
  };
}

function mapBudget(row: Row): Budget {
  return {
    repo: String(row.repo),
    monthlyUsd: Number(row.monthly_usd),
    updatedAt: String(row.updated_at)
  };
}

function mapTaskPr(row: Row): PullRequestRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    branch: String(row.branch),
    url: String(row.url),
    createdAt: String(row.created_at)
  };
}
