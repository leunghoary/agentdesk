import { afterEach, describe, expect, it } from "vitest";
import { MockAdapter } from "../src/adapters.js";
import { buildApp, type AppContext } from "../src/routes.js";

const contexts: AppContext[] = [];

function mockOnlyAdapters() {
  return new Map([["mock", new MockAdapter()]]);
}

afterEach(async () => {
  while (contexts.length) {
    const ctx = contexts.pop()!;
    await ctx.app.close();
    ctx.store.close();
  }
});

describe("prompt composition for reruns", () => {
  it("carries the previous handoff and reviewer comment into a rejected rerun", async () => {
    const ctx = await buildApp({ adapters: mockOnlyAdapters(), maxConcurrency: 1 });
    contexts.push(ctx);

    const task = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/tasks",
        payload: { title: "帮我看下今天天气", adapter: "mock" }
      })
    ).json();
    await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/start` });
    await ctx.scheduler.waitForIdle();

    await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/review`,
      payload: { decision: "reject", comment: "我在上海" }
    });
    await ctx.scheduler.waitForIdle();

    const detail = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(detail.sessions).toHaveLength(2);
    const rerunPrompt: string = detail.sessions[1].prompt;
    expect(rerunPrompt).toContain("Complete the task: 帮我看下今天天气");
    expect(rerunPrompt).toContain("Previous session handoff:");
    expect(rerunPrompt).toContain("Reviewer feedback: 我在上海");
  });

  it("carries the failed output into a retry prompt", async () => {
    const ctx = await buildApp({
      adapters: mockOnlyAdapters(),
      maxConcurrency: 1,
      maxRetries: 1
    });
    contexts.push(ctx);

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
    expect(detail.sessions).toHaveLength(2);
    expect(detail.sessions[0].prompt).toBe("[fail] please");
    expect(detail.sessions[1].prompt).toContain("Previous attempt failed with output:");
    expect(detail.sessions[1].prompt).toContain("simulated failure");
  });
});
