export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_review"
  | "done"
  | "failed";

export type ReviewStatus = "pending" | "approved" | "rejected";

export interface Task {
  id: string;
  title: string;
  description: string | null;
  repo: string | null;
  adapter: string;
  status: TaskStatus;
  retries: number;
  createdAt: string;
  updatedAt: string;
}

export interface Session {
  id: string;
  taskId: string;
  adapter: string;
  status: "running" | "completed" | "failed";
  prompt: string | null;
  output: string | null;
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
}

export interface Handoff {
  id: string;
  taskId: string;
  summary: HandoffSummary;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
}

export interface HandoffSummary {
  goal: string;
  done: string[];
  open: string[];
  next: string[];
  files: string[];
}

export interface Review {
  id: string;
  taskId: string;
  status: ReviewStatus;
  comment: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface UsageRecord {
  id: string;
  taskId: string | null;
  sessionId: string | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  createdAt: string;
}

export interface Workflow {
  id: string;
  name: string;
  definition: string;
  createdAt: string;
}

export interface WorkflowStepResult {
  name: string;
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  status: "passed" | "failed" | "skipped";
}

export interface WorkflowRun {
  id: string;
  workflowId: string;
  status: "passed" | "failed";
  steps: WorkflowStepResult[];
  startedAt: string;
  endedAt: string | null;
}

export interface Member {
  id: string;
  name: string;
  role: "admin" | "member";
  token: string;
  active: boolean;
  createdAt: string;
}

export interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  target: string | null;
  detail: string | null;
  createdAt: string;
}

export interface Budget {
  /** "*" means the global budget. */
  repo: string;
  monthlyUsd: number;
  updatedAt: string;
}

export interface PullRequestRecord {
  id: string;
  taskId: string;
  branch: string;
  url: string;
  createdAt: string;
}

export interface UsageBucket {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export interface UsageReport {
  since: string;
  total: UsageBucket;
  byDay: Array<UsageBucket & { day: string }>;
  byRepo: Array<UsageBucket & { repo: string }>;
  byModel: Array<UsageBucket & { model: string }>;
}
