import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { createAdapters, MockAdapter } from "../src/adapters.js";
import { buildApp, type AppContext } from "../src/routes.js";

function mockOnlyAdapters() {
  return new Map([["mock", new MockAdapter()]]);
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

describe("AgentDesk API", () => {
  let ctx: AppContext;

  beforeEach(async () => {
    ctx = await buildApp({ adapters: mockOnlyAdapters(), maxConcurrency: 2, maxRetries: 2 });
  });

  afterEach(async () => {
    await ctx.app.close();
    ctx.store.close();
  });

  it("creates a task, runs it, generates a handoff and accepts approval", async () => {
    const create = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { title: "Fix checkout test", adapter: "mock", description: "fix the failing test" }
    });
    expect(create.statusCode).toBe(201);
    const task = create.json();

    const start = await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/start` });
    expect(start.statusCode).toBe(200);
    await ctx.scheduler.waitForIdle();

    const detail = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(detail.task.status).toBe("waiting_review");
    expect(detail.sessions).toHaveLength(1);
    expect(detail.sessions[0].status).toBe("completed");
    expect(detail.pendingReview).toBeTruthy();
    expect(detail.handoff.summary.goal).toBe("fix the failing test");
    expect(detail.handoff.summary.done.length).toBeGreaterThan(0);
    expect(detail.usage.length).toBe(1);

    const approve = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/review`,
      payload: { decision: "approve", comment: "looks good" }
    });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().task.status).toBe("done");
  });

  it("rejects a task and re-runs it automatically with the review comment", async () => {
    const task = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/tasks",
        payload: { title: "Needs rework", adapter: "mock" }
      })
    ).json();
    await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/start` });
    await ctx.scheduler.waitForIdle();

    const reject = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/review`,
      payload: { decision: "reject", comment: "add a test" }
    });
    expect(reject.statusCode).toBe(200);
    await ctx.scheduler.waitForIdle();

    const detail = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(detail.task.status).toBe("waiting_review");
    expect(detail.sessions.length).toBe(2);
    expect(detail.reviews.some((r: { status: string; comment: string }) => r.status === "rejected" && r.comment === "add a test")).toBe(true);
  });

  it("retries failures up to maxRetries and then marks the task failed", async () => {
    const task = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/tasks",
        payload: { title: "Always fails", adapter: "mock", description: "[fail] please" }
      })
    ).json();
    await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/start` });
    await ctx.scheduler.waitForIdle();

    const detail = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(detail.task.status).toBe("failed");
    expect(detail.task.retries).toBe(2);
    expect(detail.sessions).toHaveLength(3);
    expect(detail.pendingReview).toBeNull();
  });

  it("reports stats and usage summary", async () => {
    await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { title: "One", adapter: "mock" }
    });
    await ctx.app.inject({
      method: "POST",
      url: "/api/usage",
      payload: { model: "mock-model", inputTokens: 1000, outputTokens: 1000 }
    });
    const stats = (await ctx.app.inject({ method: "GET", url: "/api/stats" })).json();
    expect(stats.counts.queued).toBe(1);
    expect(stats.costUsd).toBe(0);
    const usage = (await ctx.app.inject({ method: "GET", url: "/api/usage/summary" })).json();
    expect(usage.totalInputTokens).toBe(1000);
  });

  it("creates and runs YAML workflows", async () => {
    const created = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/workflows",
        payload: { yaml: "name: smoke\nsteps:\n  - name: echo\n    run: echo hello\n" }
      })
    ).json();
    const run = (
      await ctx.app.inject({
        method: "POST",
        url: `/api/workflows/${created.id}/run`,
        payload: { cwd: process.cwd() }
      })
    ).json();
    expect(run.run.status).toBe("passed");
    expect(run.run.steps[0].stdout.trim()).toBe("hello");
  });

  it("validates unknown adapters and missing titles", async () => {
    const badTitle = await ctx.app.inject({ method: "POST", url: "/api/tasks", payload: {} });
    expect(badTitle.statusCode).toBe(400);
    const badAdapter = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { title: "x", adapter: "nope" }
    });
    expect(badAdapter.statusCode).toBe(400);
  });
});
