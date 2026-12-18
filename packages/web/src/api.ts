export interface Task {
  id: string;
  title: string;
  description: string | null;
  repo: string | null;
  adapter: string;
  status: "queued" | "running" | "waiting_review" | "done" | "failed";
  retries: number;
  costUsd?: number;
  pendingReview?: string | null;
  handoff?: {
    goal: string;
    done: string[];
    open: string[];
    next: string[];
    files: string[];
  } | null;
}

export interface Stats {
  counts: Record<string, number>;
  pendingReviews: number;
  costUsd: number;
  monthlySpendUsd?: number;
}

function tokenHeader(): Record<string, string> {
  try {
    const token = localStorage.getItem("agentdesk_token");
    return token ? { "x-agentdesk-token": token } : {};
  } catch {
    return {};
  }
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", ...tokenHeader(), ...(init?.headers ?? {}) }
  });
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as T;
}

export const fetchTasks = () => api<{ tasks: Task[] }>("/api/tasks");
export const fetchStats = () => api<Stats>("/api/stats");
export const createTask = (title: string, adapter: string) =>
  api<Task>("/api/tasks", { method: "POST", body: JSON.stringify({ title, adapter }) });
export const startTask = (id: string) =>
  api(`/api/tasks/${id}/start`, { method: "POST", body: "{}" });
export const reviewTask = (id: string, decision: "approve" | "reject", comment = "") =>
  api(`/api/tasks/${id}/review`, {
    method: "POST",
    body: JSON.stringify({ decision, comment })
  });
export const createWorkflow = (yaml: string) =>
  api<{ id: string; name: string }>("/api/workflows", {
    method: "POST",
    body: JSON.stringify({ yaml })
  });
export const runWorkflow = (id: string) =>
  api<{ run: { status: string; steps: Array<{ name: string; status: string; exitCode: number }> } }>(
    `/api/workflows/${id}/run`,
    { method: "POST", body: "{}" }
  );
