import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { AgentAdapter } from "./adapters.js";
import type { Store } from "./db.js";
import { generateHandoff } from "./handoff.js";
import { assertTransition, shouldRetry } from "./state.js";
import type { HandoffSummary, Task } from "./types.js";

function formatHandoffSummary(summary: HandoffSummary): string {
  const lines: string[] = [];
  if (summary.done.length) lines.push(`Done: ${summary.done.join("; ")}`);
  if (summary.open.length) lines.push(`Open: ${summary.open.join("; ")}`);
  if (summary.next.length) lines.push(`Next: ${summary.next.join("; ")}`);
  if (summary.files.length) lines.push(`Files: ${summary.files.join(", ")}`);
  return lines.join("\n");
}

/**
 * Prompt for the next run of a task.
 * - A rerun after a rejection carries the previous handoff summary and the reviewer comment,
 *   so "reject & rerun" can actually answer follow-up questions (e.g. "我在上海").
 * - A retry after a failure carries the tail of the failed output.
 */
export function buildRunPrompt(store: Store, task: Task): string {
  const base = task.description?.trim() || `Complete the task: ${task.title}`;
  const parts = [base];

  const reviews = store.listReviews().filter((review) => review.taskId === task.id);
  const lastRejected = reviews.find((review) => review.status === "rejected");
  const handoff = store.latestHandoff(task.id);
  const sessions = store.listSessions(task.id);
  const lastSession = sessions[sessions.length - 1];

  if (lastRejected && handoff) {
    parts.push(`Previous session handoff:\n${formatHandoffSummary(handoff.summary)}`);
  }
  if (lastRejected?.comment) {
    parts.push(`Reviewer feedback: ${lastRejected.comment}`);
  }
  if (lastSession && lastSession.status === "failed" && lastSession.output) {
    parts.push(`Previous attempt failed with output:\n${lastSession.output.slice(-1500)}`);
  }
  return parts.join("\n\n");
}

export interface SchedulerOptions {
  maxConcurrency?: number;
  maxRetries?: number;
}

export class Scheduler {
  private queue: string[] = [];
  private active = 0;
  private idleWaiters: Array<() => void> = [];
  readonly maxConcurrency: number;
  readonly maxRetries: number;

  constructor(
    private readonly store: Store,
    private readonly adapters: Map<string, AgentAdapter>,
    options: SchedulerOptions = {}
  ) {
    this.maxConcurrency = options.maxConcurrency ?? 3;
    this.maxRetries = options.maxRetries ?? 2;
  }

  adapterNames(): string[] {
    return Array.from(this.adapters.keys());
  }

  enqueue(taskId: string): void {
    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status !== "queued") {
      throw new Error(`Task ${taskId} is ${task.status}; only queued tasks can be enqueued`);
    }
    if (this.queue.includes(taskId)) return;
    this.queue.push(taskId);
    queueMicrotask(() => this.pump());
  }

  private pump(): void {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const taskId = this.queue.shift()!;
      this.active += 1;
      void this.runTask(taskId).finally(() => {
        this.active -= 1;
        this.pump();
        if (this.active === 0 && this.queue.length === 0) {
          const waiters = this.idleWaiters.splice(0);
          for (const resolve of waiters) resolve();
        }
      });
    }
    if (this.active === 0 && this.queue.length === 0) {
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  waitForIdle(): Promise<void> {
    if (this.active === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private async runTask(taskId: string): Promise<void> {
    const task = this.store.getTask(taskId);
    if (!task) return;
    if (task.status !== "queued") return;
    assertTransition(task.status, "running");
    this.store.updateTask(taskId, { status: "running" });

    const adapter = this.adapters.get(task.adapter) ?? this.adapters.get("mock");
    if (!adapter) {
      this.store.updateTask(taskId, { status: "failed" });
      return;
    }

    const cwd = this.prepareWorkingDir(taskId, task.repo);
    const prompt = buildRunPrompt(this.store, task);
    const session = this.store.createSession({ taskId, adapter: adapter.name, prompt });
    let result;
    try {
      result = await adapter.run({ task, prompt, cwd });
    } catch (error) {
      result = {
        exitCode: 1,
        output: `adapter threw: ${error instanceof Error ? error.message : String(error)}`
      };
    }

    this.store.finishSession(session.id, {
      status: result.exitCode === 0 ? "completed" : "failed",
      output: result.output,
      exitCode: result.exitCode
    });
    if (result.usage) {
      this.store.addUsage({
        taskId,
        sessionId: session.id,
        model: result.usage.model,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens
      });
    }

    if (result.exitCode === 0) {
      this.store.updateTask(taskId, { status: "waiting_review" });
      this.store.createReview(taskId);
      try {
        const handoff = await generateHandoff(task, this.store.getSession(session.id)!);
        this.store.createHandoff({
          taskId,
          summary: handoff.summary,
          model: handoff.model,
          inputTokens: handoff.inputTokens,
          outputTokens: handoff.outputTokens
        });
        if (handoff.model) {
          this.store.addUsage({
            taskId,
            sessionId: session.id,
            model: handoff.model,
            inputTokens: handoff.inputTokens,
            outputTokens: handoff.outputTokens
          });
        }
      } catch {
        // handoff generation must never fail the run
      }
      return;
    }

    const latest = this.store.getTask(taskId)!;
    if (shouldRetry(latest.retries, this.maxRetries)) {
      this.store.updateTask(taskId, { status: "queued", retries: latest.retries + 1 });
      queueMicrotask(() => this.enqueue(taskId));
    } else {
      this.store.updateTask(taskId, { status: "failed" });
    }
  }

  private prepareWorkingDir(taskId: string, repo: string | null): string {
    if (!repo) return process.cwd();
    try {
      const isGit = execFileSync("git", ["-C", repo, "rev-parse", "--is-inside-work-tree"], {
        stdio: ["ignore", "pipe", "ignore"]
      })
        .toString()
        .trim();
      if (isGit !== "true") return repo;
      const root = path.join(repo, ".agentdesk", "worktrees");
      mkdirSync(root, { recursive: true });
      const worktree = path.join(root, taskId);
      if (!existsSync(worktree)) {
        execFileSync("git", ["-C", repo, "worktree", "add", "--detach", worktree, "HEAD"], {
          stdio: ["ignore", "pipe", "ignore"]
        });
      }
      return worktree;
    } catch {
      return repo && existsSync(repo) ? repo : process.cwd();
    }
  }
}
