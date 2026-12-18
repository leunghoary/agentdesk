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

describe("team features: auth, members, audit, budgets, usage report", () => {
  it("rejects requests without a token and accepts the bootstrap admin token", async () => {
    const ctx = await buildApp({ adapters: mockOnlyAdapters(), auth: true });
    contexts.push(ctx);
    expect(ctx.bootstrapToken).toBeTruthy();

    const anonymous = await ctx.app.inject({ method: "GET", url: "/api/tasks" });
    expect(anonymous.statusCode).toBe(401);

    const health = await ctx.app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json().auth).toBe(true);

    const withToken = await ctx.app.inject({
      method: "GET",
      url: "/api/tasks",
      headers: { "x-agentdesk-token": ctx.bootstrapToken! }
    });
    expect(withToken.statusCode).toBe(200);
  });

  it("lets an admin invite members, records audit entries and blocks non-admin member management", async () => {
    const ctx = await buildApp({ adapters: mockOnlyAdapters(), auth: true });
    contexts.push(ctx);
    const admin = { "x-agentdesk-token": ctx.bootstrapToken! };

    const invited = await ctx.app.inject({
      method: "POST",
      url: "/api/members",
      headers: admin,
      payload: { name: "bob", role: "member" }
    });
    expect(invited.statusCode).toBe(201);
    const bob = invited.json();
    expect(bob.role).toBe("member");
    expect(bob.token).toBeTruthy();

    const bobHeaders = { "x-agentdesk-token": bob.token };
    const bobList = await ctx.app.inject({ method: "GET", url: "/api/tasks", headers: bobHeaders });
    expect(bobList.statusCode).toBe(200);

    const bobInvite = await ctx.app.inject({
      method: "POST",
      url: "/api/members",
      headers: bobHeaders,
      payload: { name: "eve" }
    });
    expect(bobInvite.statusCode).toBe(403);

    const task = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: admin,
        payload: { title: "audited task", adapter: "mock" }
      })
    ).json();
    await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/start`, headers: admin });
    await ctx.scheduler.waitForIdle();

    const audit = (await ctx.app.inject({ method: "GET", url: "/api/audit", headers: admin })).json();
    const actions = audit.entries.map((entry: { action: string }) => entry.action);
    expect(actions).toContain("member.create");
    expect(actions).toContain("task.create");
    expect(actions).toContain("task.start");
    expect(audit.entries[0].actor).toBeTruthy();

    await ctx.app.inject({
      method: "POST",
      url: `/api/members/${bob.id}/disable`,
      headers: admin,
      payload: {}
    });
    const afterDisable = await ctx.app.inject({
      method: "GET",
      url: "/api/tasks",
      headers: bobHeaders
    });
    expect(afterDisable.statusCode).toBe(401);
  });

  it("enforces a monthly budget per repo and reports usage by repo/day/model", async () => {
    const ctx = await buildApp({ adapters: mockOnlyAdapters() });
    contexts.push(ctx);

    // usage without a task (counts toward the global budget)
    await ctx.app.inject({
      method: "POST",
      url: "/api/usage",
      payload: { model: "gpt-6.2-sol", inputTokens: 1_000_000, outputTokens: 0 }
    });
    const spent = ctx.store.monthlySpend();
    expect(spent).toBeGreaterThan(0.5);

    const budget = await ctx.app.inject({
      method: "PUT",
      url: "/api/budgets",
      payload: { repo: "*", monthlyUsd: 0.5 }
    });
    expect(budget.statusCode).toBe(200);

    const blocked = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { title: "over budget", adapter: "mock" }
    });
    expect(blocked.statusCode).toBe(402);
    expect(blocked.json().error).toMatch(/budget exceeded/);

    await ctx.app.inject({ method: "PUT", url: "/api/budgets", payload: { repo: "*", monthlyUsd: 1000 } });
    const allowed = await ctx.app.inject({
      method: "POST",
      url: "/api/tasks",
      payload: { title: "within budget", adapter: "mock", repo: "/tmp/demo-repo" }
    });
    expect(allowed.statusCode).toBe(201);

    const report = (await ctx.app.inject({ method: "GET", url: "/api/usage/report?days=30" })).json();
    expect(report.byDay.length).toBeGreaterThan(0);
    expect(report.byModel[0].model).toBe("gpt-6.2-sol");
    expect(report.total.costUsd).toBeGreaterThan(0.5);

    const budgets = (await ctx.app.inject({ method: "GET", url: "/api/budgets" })).json();
    expect(budgets.budgets[0].spentUsd).toBeGreaterThan(0.5);
  });
});
