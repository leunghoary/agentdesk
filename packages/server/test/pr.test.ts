import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockAdapter } from "../src/adapters.js";
import { buildApp, type AppContext } from "../src/routes.js";

const contexts: AppContext[] = [];
const savedGh = process.env.AGENTDESK_GH_CMD;

afterEach(async () => {
  while (contexts.length) {
    const ctx = contexts.pop()!;
    await ctx.app.close();
    ctx.store.close();
  }
  if (savedGh === undefined) delete process.env.AGENTDESK_GH_CMD;
  else process.env.AGENTDESK_GH_CMD = savedGh;
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

describe("PR creation after approval", () => {
  it("refuses PRs before approval, then pushes a branch and opens the PR", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "agentdesk-pr-"));
    const remote = path.join(root, "remote.git");
    const repo = path.join(root, "repo");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    execFileSync("git", ["init", "-q", repo]);
    git(repo, ["config", "user.email", "test@local"]);
    git(repo, ["config", "user.name", "Test"]);
    writeFileSync(path.join(repo, "README.md"), "hello\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "init"]);
    git(repo, ["remote", "add", "origin", remote]);
    git(repo, ["push", "-q", "-u", "origin", "HEAD:main"]);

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
        payload: { title: "Add feature", adapter: "mock", repo }
      })
    ).json();
    await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/start` });
    await ctx.scheduler.waitForIdle();

    const worktree = path.join(repo, ".agentdesk", "worktrees", task.id);
    writeFileSync(path.join(worktree, "feature.txt"), "new feature\n");

    const early = await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/pr` });
    expect(early.statusCode).toBe(409);

    const approve = await ctx.app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/review`,
      payload: { decision: "approve" }
    });
    expect(approve.statusCode).toBe(200);

    const gh = path.join(root, "gh");
    writeFileSync(gh, '#!/bin/sh\necho "https://github.com/acme/repo/pull/7"\n');
    chmodSync(gh, 0o755);
    process.env.AGENTDESK_GH_CMD = gh;

    const created = await ctx.app.inject({ method: "POST", url: `/api/tasks/${task.id}/pr` });
    expect(created.statusCode).toBe(201);
    const pr = created.json().pr;
    expect(pr.url).toBe("https://github.com/acme/repo/pull/7");
    expect(pr.branch).toBe(`agentdesk/${task.id.slice(0, 8)}`);

    const branches = git(remote, ["branch", "--list"]);
    expect(branches).toContain(pr.branch);

    const detail = (await ctx.app.inject({ method: "GET", url: `/api/tasks/${task.id}` })).json();
    expect(detail.prs).toHaveLength(1);
  });
});
