import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAdapters, type AgentAdapter } from "./adapters.js";
import { Store } from "./db.js";
import { createPrForTask } from "./pr.js";
import { Scheduler } from "./scheduler.js";
import { assertTransition } from "./state.js";
import { parseWorkflow, runWorkflow } from "./workflows.js";

export interface BuildAppOptions {
  store?: Store;
  dbPath?: string;
  maxConcurrency?: number;
  maxRetries?: number;
  adapters?: Map<string, AgentAdapter>;
  serveWeb?: boolean;
  logger?: boolean;
  /** Require a member token on /api/* (also enabled with AGENTDESK_AUTH=1). */
  auth?: boolean;
  /** Override the gh binary used when opening PRs (defaults to AGENTDESK_GH_CMD or "gh"). */
  ghCommand?: string;
}

export interface AppContext {
  app: FastifyInstance;
  store: Store;
  scheduler: Scheduler;
  /** Token created on first boot when auth is enabled and no member exists yet. */
  bootstrapToken?: string;
}

interface Actor {
  id: string;
  name: string;
  role: "admin" | "member";
}

function actorOf(request: FastifyRequest): Actor {
  return (
    (request as unknown as { actor?: Actor }).actor ?? { id: "local", name: "local", role: "admin" }
  );
}

function audit(
  store: Store,
  request: FastifyRequest,
  action: string,
  target?: string | null,
  detail?: string | null
): void {
  store.addAudit({ actor: actorOf(request).name, action, target: target ?? null, detail: detail ?? null });
}

function adminOnly(request: FastifyRequest, reply: FastifyReply): boolean {
  if (actorOf(request).role !== "admin") {
    reply.code(403).send({ error: "admin role required" });
    return false;
  }
  return true;
}

function budgetViolation(
  store: Store,
  repo: string | null
): { error: string; repo: string; monthlyUsd: number; spentUsd: number } | null {
  for (const budget of store.listBudgets()) {
    if (budget.repo !== "*" && budget.repo !== repo) continue;
    const spent = budget.repo === "*" ? store.monthlySpend() : store.monthlySpend(budget.repo);
    if (spent >= budget.monthlyUsd) {
      return {
        error: `monthly budget exceeded for ${budget.repo === "*" ? "all repos" : budget.repo}`,
        repo: budget.repo,
        monthlyUsd: budget.monthlyUsd,
        spentUsd: Math.round(spent * 1e6) / 1e6
      };
    }
  }
  return null;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<AppContext> {
  const store = options.store ?? new Store(options.dbPath ?? ":memory:");
  const adapters = options.adapters ?? createAdapters();
  const scheduler = new Scheduler(store, adapters, {
    maxConcurrency: options.maxConcurrency,
    maxRetries: options.maxRetries
  });
  const app = Fastify({ logger: options.logger ?? false });

  const authEnabled = options.auth ?? process.env.AGENTDESK_AUTH === "1";
  let bootstrapToken: string | undefined;
  if (authEnabled && store.listMembers().length === 0) {
    bootstrapToken = process.env.AGENTDESK_ADMIN_TOKEN || randomUUID();
    store.createMember({ name: "admin", role: "admin", token: bootstrapToken });
  }

  app.addHook("onRequest", async (request, reply) => {
    if (!authEnabled) {
      (request as unknown as { actor?: Actor }).actor = {
        id: "local",
        name: "local",
        role: "admin"
      };
      return;
    }
    if (!request.url.startsWith("/api/") || request.url.startsWith("/api/health")) return;
    const headerToken = request.headers["x-agentdesk-token"];
    const authHeader = request.headers["authorization"];
    const token =
      typeof headerToken === "string" && headerToken
        ? headerToken
        : typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")
          ? authHeader.slice(7).trim()
          : "";
    const member = token ? store.findMemberByToken(token) : null;
    if (!member || !member.active) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    (request as unknown as { actor?: Actor }).actor = {
      id: member.id,
      name: member.name,
      role: member.role
    };
  });

  app.setErrorHandler((error, _request, reply) => {
    const err = error as { statusCode?: number; message?: string };
    reply.status(err.statusCode ?? 400).send({ error: err.message ?? "request error" });
  });

  app.get("/api/health", async () => ({ ok: true, version: "0.1.0", auth: authEnabled }));

  app.get("/api/adapters", async () => ({ adapters: scheduler.adapterNames() }));

  app.get("/api/stats", async () => {
    const usage = store.usageSummary();
    return {
      counts: store.taskCounts(),
      pendingReviews: store.listReviews("pending").length,
      costUsd: usage.totalCostUsd,
      inputTokens: usage.totalInputTokens,
      outputTokens: usage.totalOutputTokens,
      monthlySpendUsd: store.monthlySpend()
    };
  });

  // ---------- members / auth ----------
  app.get("/api/members", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    return { members: store.listMembers() };
  });

  app.post("/api/members", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return reply.status(400).send({ error: "name is required" });
    const role = body.role === "admin" ? "admin" : "member";
    const member = store.createMember({ name, role });
    audit(store, request, "member.create", member.id, `${name} (${role})`);
    return reply.status(201).send(member);
  });

  app.post("/api/members/:id/disable", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const { id } = request.params as { id: string };
    const member = store.getMember(id);
    if (!member) return reply.status(404).send({ error: "member not found" });
    const updated = store.setMemberActive(id, false);
    audit(store, request, "member.disable", id, member.name);
    return updated;
  });

  // ---------- audit ----------
  app.get("/api/audit", async (request) => {
    const { limit } = request.query as { limit?: string };
    return { entries: store.listAudit(Number(limit ?? 100) || 100) };
  });

  // ---------- budgets & usage report ----------
  app.get("/api/budgets", async () => ({
    budgets: store.listBudgets().map((budget) => ({
      ...budget,
      spentUsd: budget.repo === "*" ? store.monthlySpend() : store.monthlySpend(budget.repo)
    }))
  }));

  app.put("/api/budgets", async (request, reply) => {
    if (!adminOnly(request, reply)) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const repo = typeof body.repo === "string" && body.repo.trim() ? body.repo.trim() : "*";
    const monthlyUsd = Number(body.monthlyUsd);
    if (!Number.isFinite(monthlyUsd) || monthlyUsd < 0) {
      return reply.status(400).send({ error: "monthlyUsd must be a non-negative number" });
    }
    const budget = store.upsertBudget(repo, monthlyUsd);
    audit(store, request, "budget.set", repo, String(monthlyUsd));
    return {
      budget,
      spentUsd: repo === "*" ? store.monthlySpend() : store.monthlySpend(repo)
    };
  });

  app.get("/api/usage/report", async (request) => {
    const { days } = request.query as { days?: string };
    return store.usageReport(Number(days ?? 30) || 30);
  });

  // ---------- tasks ----------
  app.post("/api/tasks", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) return reply.status(400).send({ error: "title is required" });
    const adapter = typeof body.adapter === "string" && body.adapter ? body.adapter : "mock";
    if (!adapters.has(adapter)) return reply.status(400).send({ error: `unknown adapter: ${adapter}` });
    const repo = typeof body.repo === "string" && body.repo ? body.repo : null;
    const violation = budgetViolation(store, repo);
    if (violation) return reply.status(402).send(violation);
    const task = store.createTask({
      title,
      description: typeof body.description === "string" ? body.description : null,
      repo,
      adapter
    });
    audit(store, request, "task.create", task.id, task.title);
    return reply.status(201).send(task);
  });

  app.get("/api/tasks", async () => {
    const tasks = store.listTasks().map((task) => ({
      ...task,
      pendingReview: store.pendingReviewForTask(task.id)?.id ?? null,
      handoff: store.latestHandoff(task.id)?.summary ?? null,
      costUsd: store.listUsage(task.id).reduce((sum, row) => sum + row.costUsd, 0)
    }));
    return { tasks };
  });

  app.get("/api/tasks/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = store.getTask(id);
    if (!task) return reply.status(404).send({ error: "task not found" });
    return {
      task,
      sessions: store.listSessions(id),
      handoffs: store.listHandoffs(id),
      handoff: store.latestHandoff(id),
      reviews: store.listReviews().filter((review) => review.taskId === id),
      pendingReview: store.pendingReviewForTask(id),
      usage: store.listUsage(id),
      prs: store.listTaskPrs(id)
    };
  });

  app.post("/api/tasks/:id/start", async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = store.getTask(id);
    if (!task) return reply.status(404).send({ error: "task not found" });
    if (task.status === "failed") {
      assertTransition(task.status, "queued");
      store.updateTask(id, { status: "queued" });
    } else if (task.status !== "queued") {
      return reply.status(409).send({ error: `task is ${task.status}` });
    }
    scheduler.enqueue(id);
    audit(store, request, "task.start", id, task.title);
    return { task: store.getTask(id) };
  });

  app.post("/api/tasks/:id/review", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const decision = String(body.decision ?? "");
    const task = store.getTask(id);
    if (!task) return reply.status(404).send({ error: "task not found" });
    const review = store.pendingReviewForTask(id);
    if (!review) return reply.status(409).send({ error: "no pending review for task" });

    if (decision === "approve") {
      const comment = typeof body.comment === "string" ? body.comment : null;
      store.decideReview(review.id, "approved", comment);
      assertTransition(task.status, "done");
      store.updateTask(id, { status: "done" });
      audit(store, request, "task.approve", id, comment);
      return { task: store.getTask(id), review: store.getReview(review.id) };
    }
    if (decision === "reject" || decision === "rerun") {
      const comment =
        typeof body.comment === "string" && body.comment ? body.comment : "rejected via review queue";
      store.decideReview(review.id, "rejected", comment);
      assertTransition(task.status, "queued");
      store.updateTask(id, { status: "queued" });
      scheduler.enqueue(id);
      audit(store, request, "task.reject", id, comment);
      return { task: store.getTask(id), review: store.getReview(review.id) };
    }
    return reply.status(400).send({ error: "decision must be approve, reject or rerun" });
  });

  app.post("/api/tasks/:id/pr", async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = store.getTask(id);
    if (!task) return reply.status(404).send({ error: "task not found" });
    if (task.status !== "done") {
      return reply
        .status(409)
        .send({ error: `task is ${task.status}; approve it before opening a PR` });
    }
    const result = createPrForTask(task, {
      ghCommand: options.ghCommand,
      handoff: store.latestHandoff(id)
    });
    if (!result.ok) {
      return reply.status(422).send({ error: result.error ?? "failed to create PR", branch: result.branch });
    }
    const pr = store.saveTaskPr({ taskId: id, branch: result.branch!, url: result.url! });
    audit(store, request, "task.pr", id, pr.url);
    return reply.status(201).send({ pr });
  });

  app.get("/api/reviews", async (request) => {
    const { status } = request.query as { status?: string };
    const statuses = ["pending", "approved", "rejected"] as const;
    const filter = statuses.find((value) => value === status);
    const reviews = store.listReviews(filter).map((review) => ({
      ...review,
      task: store.getTask(review.taskId)
    }));
    return { reviews };
  });

  app.get("/api/usage/summary", async () => store.usageSummary());

  app.post("/api/usage", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const model = typeof body.model === "string" ? body.model : "";
    if (!model) return reply.status(400).send({ error: "model is required" });
    const record = store.addUsage({
      taskId: typeof body.taskId === "string" ? body.taskId : null,
      sessionId: typeof body.sessionId === "string" ? body.sessionId : null,
      model,
      inputTokens: Number(body.inputTokens ?? 0),
      outputTokens: Number(body.outputTokens ?? 0)
    });
    audit(store, request, "usage.add", record.id, model);
    return reply.status(201).send(record);
  });

  app.get("/api/workflows", async () => ({ workflows: store.listWorkflows() }));

  app.post("/api/workflows", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const source = typeof body.yaml === "string" ? body.yaml : "";
    if (!source.trim()) return reply.status(400).send({ error: "yaml is required" });
    const definition = parseWorkflow(source);
    const workflow = store.saveWorkflow({ name: definition.name, definition: source });
    audit(store, request, "workflow.create", workflow.id, workflow.name);
    return reply.status(201).send(workflow);
  });

  app.post("/api/workflows/:id/run", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const workflow = store.getWorkflow(id);
    if (!workflow) return reply.status(404).send({ error: "workflow not found" });
    const definition = parseWorkflow(workflow.definition);
    const cwd = typeof body.cwd === "string" && body.cwd ? body.cwd : process.cwd();
    const startedAt = new Date().toISOString();
    const result = await runWorkflow(definition, cwd);
    const run = store.saveWorkflowRun({
      workflowId: id,
      status: result.status,
      steps: result.steps,
      startedAt
    });
    audit(store, request, "workflow.run", id, run.status);
    return { run };
  });

  app.get("/api/workflows/:id/runs", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!store.getWorkflow(id)) return reply.status(404).send({ error: "workflow not found" });
    return { runs: store.listWorkflowRuns(id) };
  });

  if (options.serveWeb) {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const webDist = path.resolve(here, "../../web/dist");
    if (existsSync(path.join(webDist, "index.html"))) {
      const fastifyStatic = (await import("@fastify/static")).default;
      await app.register(fastifyStatic, { root: webDist });
      app.setNotFoundHandler((request, reply) => {
        if (request.url.startsWith("/api/")) {
          return reply.status(404).send({ error: "not found" });
        }
        return reply.sendFile("index.html");
      });
    }
  }

  return { app, store, scheduler, bootstrapToken };
}
