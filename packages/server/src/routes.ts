import Fastify, { type FastifyInstance } from "fastify";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAdapters, type AgentAdapter } from "./adapters.js";
import { Store } from "./db.js";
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
}

export interface AppContext {
  app: FastifyInstance;
  store: Store;
  scheduler: Scheduler;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<AppContext> {
  const store = options.store ?? new Store(options.dbPath ?? ":memory:");
  const adapters = options.adapters ?? createAdapters();
  const scheduler = new Scheduler(store, adapters, {
    maxConcurrency: options.maxConcurrency,
    maxRetries: options.maxRetries
  });
  const app = Fastify({ logger: options.logger ?? false });

  app.setErrorHandler((error, _request, reply) => {
    const err = error as { statusCode?: number; message?: string };
    reply.status(err.statusCode ?? 400).send({ error: err.message ?? "request error" });
  });

  app.get("/api/health", async () => ({ ok: true, version: "0.1.0" }));

  app.get("/api/adapters", async () => ({ adapters: scheduler.adapterNames() }));

  app.get("/api/stats", async () => {
    const usage = store.usageSummary();
    return {
      counts: store.taskCounts(),
      pendingReviews: store.listReviews("pending").length,
      costUsd: usage.totalCostUsd,
      inputTokens: usage.totalInputTokens,
      outputTokens: usage.totalOutputTokens
    };
  });

  app.post("/api/tasks", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title) return reply.status(400).send({ error: "title is required" });
    const adapter = typeof body.adapter === "string" && body.adapter ? body.adapter : "mock";
    if (!adapters.has(adapter)) return reply.status(400).send({ error: `unknown adapter: ${adapter}` });
    const task = store.createTask({
      title,
      description: typeof body.description === "string" ? body.description : null,
      repo: typeof body.repo === "string" && body.repo ? body.repo : null,
      adapter
    });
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
      usage: store.listUsage(id)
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
      store.decideReview(review.id, "approved", typeof body.comment === "string" ? body.comment : null);
      assertTransition(task.status, "done");
      store.updateTask(id, { status: "done" });
      return { task: store.getTask(id), review: store.getReview(review.id) };
    }
    if (decision === "reject" || decision === "rerun") {
      store.decideReview(
        review.id,
        "rejected",
        typeof body.comment === "string" && body.comment ? body.comment : "rejected via review queue"
      );
      assertTransition(task.status, "queued");
      store.updateTask(id, { status: "queued" });
      scheduler.enqueue(id);
      return { task: store.getTask(id), review: store.getReview(review.id) };
    }
    return reply.status(400).send({ error: "decision must be approve, reject or rerun" });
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
    return reply.status(201).send(record);
  });

  app.get("/api/workflows", async () => ({ workflows: store.listWorkflows() }));

  app.post("/api/workflows", async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const source = typeof body.yaml === "string" ? body.yaml : "";
    if (!source.trim()) return reply.status(400).send({ error: "yaml is required" });
    const definition = parseWorkflow(source);
    const workflow = store.saveWorkflow({ name: definition.name, definition: source });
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

  return { app, store, scheduler };
}
