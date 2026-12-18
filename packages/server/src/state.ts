import type { TaskStatus } from "./types.js";

const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  queued: ["running", "failed"],
  running: ["waiting_review", "failed", "queued"],
  waiting_review: ["done", "queued", "running"],
  failed: ["queued", "running"],
  done: []
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`Invalid task transition: ${from} -> ${to}`);
  }
}

/** Returns true when a failed run should be retried automatically. */
export function shouldRetry(retries: number, maxRetries = 2): boolean {
  return retries < maxRetries;
}
