import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Handoff, Task } from "./types.js";

export interface CreatePrOptions {
  /** Override the gh binary (defaults to AGENTDESK_GH_CMD or "gh"). */
  ghCommand?: string;
  handoff?: Handoff | null;
}

export interface CreatePrResult {
  ok: boolean;
  branch?: string;
  url?: string;
  error?: string;
}

function run(cmd: string, args: string[], cwd?: string): string {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
}

function errorText(error: unknown): string {
  const err = error as { stderr?: string | Buffer; message?: string };
  const stderr = err?.stderr ? String(err.stderr).trim() : "";
  return stderr || err?.message || String(error);
}

function describeSummary(task: Task, handoff?: Handoff | null): string {
  const lines = [`Task: ${task.title}`];
  if (task.description) lines.push("", task.description);
  const summary = handoff?.summary;
  if (summary) {
    if (summary.done.length) lines.push("", "Done:", ...summary.done.map((item) => `- ${item}`));
    if (summary.open.length) lines.push("", "Open:", ...summary.open.map((item) => `- ${item}`));
  }
  return lines.join("\n");
}

/**
 * Commits pending worktree changes on a branch, pushes it and opens a PR with the
 * GitHub CLI. Only ever called for approved (done) tasks.
 */
export function createPrForTask(
  task: Task,
  options: CreatePrOptions = {}
): CreatePrResult {
  if (!task.repo) return { ok: false, error: "task has no repo" };
  const worktree = path.join(task.repo, ".agentdesk", "worktrees", task.id);
  if (!existsSync(worktree)) {
    return { ok: false, error: "no worktree for this task (run it against a git repo first)" };
  }
  const branch = `agentdesk/${task.id.slice(0, 8)}`;

  try {
    const status = run("git", ["-C", worktree, "status", "--porcelain"]);
    if (status) {
      run("git", ["-C", worktree, "add", "-A"]);
      try {
        run("git", ["-C", worktree, "commit", "-m", task.title]);
      } catch {
        run("git", [
          "-C",
          worktree,
          "-c",
          "user.name=AgentDesk",
          "-c",
          "user.email=agentdesk@local",
          "commit",
          "-m",
          task.title
        ]);
      }
    }
    run("git", ["-C", worktree, "checkout", "-B", branch]);
    run("git", ["-C", worktree, "push", "-u", "origin", branch]);
  } catch (error) {
    return { ok: false, branch, error: `git failed: ${errorText(error)}` };
  }

  const gh = options.ghCommand ?? process.env.AGENTDESK_GH_CMD ?? "gh";
  const body = describeSummary(task, options.handoff);
  try {
    const out = run(
      gh,
      ["pr", "create", "--title", task.title, "--body", body, "--head", branch],
      worktree
    );
    const url = out.match(/https?:\/\/\S+/) ? out.match(/https?:\/\/\S+/)![0] : out;
    return { ok: true, branch, url };
  } catch (error) {
    return { ok: false, branch, error: `gh pr create failed: ${errorText(error)}` };
  }
}
