import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockAdapter } from "../src/adapters.js";
import { buildApp, type AppContext } from "../src/routes.js";

const contexts: AppContext[] = [];

afterEach(async () => {
  while (contexts.length) {
    const ctx = contexts.pop()!;
    await ctx.app.close();
    ctx.store.close();
  }
});

describe("git worktree isolation", () => {
  it("creates a dedicated worktree per task when repo is a git repository", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "agentdesk-repo-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@local"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    writeFileSync(path.join(repo, "README.md"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    const ctx = await buildApp({
      adapters: new Map([["mock", new MockAdapter()]]),
      maxConcurrency: 1,
      maxRetries: 0
    });
    contexts.push(ctx);

    const task = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/tasks",
        payload: { title: "Worktree task", adapter: "mock", repo }
      })
    ).json();
    await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/start` });
    await ctx.scheduler.waitForIdle();

    const worktree = path.join(repo, ".agentdesk", "worktrees", task.id);
    expect(existsSync(path.join(worktree, "README.md"))).toBe(true);
    const detail = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(detail.sessions[0].output).toContain(worktree);
  });
});
