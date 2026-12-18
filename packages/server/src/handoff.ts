import type { HandoffSummary, Session, Task } from "./types.js";

const NOISE_PATTERNS: RegExp[] = [
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/, // timestamped CLI logs
  /^\(\w+:\d+\)/, // node warnings such as "(node:123) ExperimentalWarning"
  /ExperimentalWarning|--trace-warnings/,
  /^Reading additional input from stdin/i,
  /^tokens used$/i
];

/** Drops CLI log noise (warnings, timestamps, token counters) before templating a handoff. */
export function cleanOutputLines(output: string): string[] {
  const raw = output.split(/\r?\n/).map((line) => line.trim());
  const kept: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    if (!line) continue;
    if (NOISE_PATTERNS.some((pattern) => pattern.test(line))) continue;
    if (raw[i - 1] !== undefined && /^tokens used$/i.test(raw[i - 1].trim()) && /^\d[\d,]*$/.test(line)) {
      continue; // the number right after "tokens used"
    }
    kept.push(line);
  }
  return kept;
}

export function buildTemplateSummary(task: Task, session: Session): HandoffSummary {
  const lines = cleanOutputLines(session.output ?? "");
  const done = lines.slice(-5);
  return {
    goal: task.description?.trim() || task.title,
    done: done.length ? done : ["会话已结束，未捕获输出。"],
    open: ["确认输出是否覆盖任务目标，并检查测试结果。"],
    next: ["在评审队列中通过或打回；打回后携带本摘要重新运行。"],
    files: extractFileHints(session.output ?? "")
  };
}

export function extractFileHints(output: string): string[] {
  const matches = output.match(/[\w./-]+\.(?:ts|tsx|js|jsx|json|md|yml|yaml|css|html)/g) ?? [];
  return Array.from(new Set(matches)).slice(0, 10);
}

export interface HandoffResult {
  summary: HandoffSummary;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Generates a structured handoff. Uses an OpenAI-compatible endpoint when
 * AGENTDESK_LLM_BASE_URL is configured; otherwise falls back to a template.
 */
export async function generateHandoff(task: Task, session: Session): Promise<HandoffResult> {
  const template = buildTemplateSummary(task, session);
  const baseUrl = process.env.AGENTDESK_LLM_BASE_URL;
  if (!baseUrl) {
    return { summary: template, model: null, inputTokens: 0, outputTokens: 0 };
  }
  const model = process.env.AGENTDESK_LLM_MODEL ?? "deepseek-v4.1-flash-1214";
  const apiKey = process.env.AGENTDESK_LLM_API_KEY ?? "";
  const prompt = [
    "You write handoff notes for an AI coding agent session.",
    "Return strict JSON with keys: goal (string), done (string[]), open (string[]), next (string[]), files (string[]).",
    "Keep each list to at most 5 items and be concrete.",
    "",
    `Task: ${task.title}`,
    `Description: ${task.description ?? ""}`,
    "Session output (truncated):",
    (session.output ?? "").slice(-8000)
  ].join("\n");

  try {
    const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.2
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error(`LLM status ${response.status}`);
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = data.choices?.[0]?.message?.content ?? "";
    const json = content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1);
    const parsed = JSON.parse(json) as Partial<HandoffSummary>;
    const summary: HandoffSummary = {
      goal: typeof parsed.goal === "string" && parsed.goal ? parsed.goal : template.goal,
      done: Array.isArray(parsed.done) && parsed.done.length ? parsed.done.slice(0, 5) : template.done,
      open: Array.isArray(parsed.open) && parsed.open.length ? parsed.open.slice(0, 5) : template.open,
      next: Array.isArray(parsed.next) && parsed.next.length ? parsed.next.slice(0, 5) : template.next,
      files: Array.isArray(parsed.files) ? parsed.files.slice(0, 10) : template.files
    };
    return {
      summary,
      model,
      inputTokens: data.usage?.prompt_tokens ?? Math.ceil(prompt.length / 4),
      outputTokens: data.usage?.completion_tokens ?? Math.ceil(content.length / 4)
    };
  } catch {
    return { summary: template, model: null, inputTokens: 0, outputTokens: 0 };
  }
}
