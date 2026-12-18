import { spawn } from "node:child_process";
import type { Task } from "./types.js";

export interface AdapterUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export interface AdapterContext {
  task: Task;
  prompt: string;
  cwd: string;
  onOutput?: (chunk: string) => void;
}

export interface AdapterResult {
  exitCode: number;
  output: string;
  usage?: AdapterUsage;
}

export interface AgentAdapter {
  name: string;
  run(ctx: AdapterContext): Promise<AdapterResult>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class MockAdapter implements AgentAdapter {
  name = "mock";

  async run(ctx: AdapterContext): Promise<AdapterResult> {
    const lines = [
      `mock adapter started for task "${ctx.task.title}"`,
      `cwd: ${ctx.cwd}`,
      `prompt: ${ctx.prompt.slice(0, 200)}`
    ];
    const chunks: string[] = [];
    for (const line of lines) {
      chunks.push(line + "\n");
      ctx.onOutput?.(line + "\n");
      await sleep(5);
    }
    if (ctx.prompt.includes("[fail]")) {
      chunks.push("mock: simulated failure\n");
      ctx.onOutput?.("mock: simulated failure\n");
      await sleep(5);
      return {
        exitCode: 1,
        output: chunks.join(""),
        usage: { model: "mock-model", inputTokens: 400, outputTokens: 120 }
      };
    }
    chunks.push(`mock: completed. summary: handled "${ctx.task.title}".\n`);
    ctx.onOutput?.(`mock: completed. summary: handled "${ctx.task.title}".\n`);
    await sleep(5);
    return {
      exitCode: 0,
      output: chunks.join(""),
      usage: { model: "mock-model", inputTokens: 1200, outputTokens: 600 }
    };
  }
}

interface CliAdapterConfig {
  command: string;
  args: string[];
  timeoutMs: number;
}

function defaultCliConfig(kind: "claude" | "codex"): CliAdapterConfig {
  const prefix = kind === "claude" ? "AGENTDESK_CLAUDE" : "AGENTDESK_CODEX";
  const command = process.env[`${prefix}_CMD`] ?? (kind === "claude" ? "claude" : "codex");
  const argsRaw = process.env[`${prefix}_ARGS`];
  const args = argsRaw
    ? (JSON.parse(argsRaw) as string[])
    : kind === "claude"
      ? ["-p", "{prompt}"]
      : ["exec", "--json", "{prompt}"];
  const timeoutMs = Number(process.env.AGENTDESK_ADAPTER_TIMEOUT_MS ?? 10 * 60_000);
  return { command, args, timeoutMs };
}

/** Spawns a CLI; the prompt is injected via a {prompt} placeholder or stdin. */
export class CliAdapter implements AgentAdapter {
  private config: CliAdapterConfig;

  constructor(public readonly name: string, kind: "claude" | "codex") {
    this.config = defaultCliConfig(kind);
  }

  run(ctx: AdapterContext): Promise<AdapterResult> {
    return new Promise((resolve) => {
      const args = this.config.args.map((arg) =>
        arg === "{prompt}" ? ctx.prompt : arg.replace("{prompt}", ctx.prompt)
      );
      const usesPlaceholder = this.config.args.some((arg) => arg.includes("{prompt}"));
      let stdout = "";
      let stderr = "";
      let child;
      try {
        child = spawn(this.config.command, args, {
          cwd: ctx.cwd,
          env: process.env,
          stdio: ["pipe", "pipe", "pipe"]
        });
      } catch (error) {
        resolve({
          exitCode: 127,
          output: `failed to spawn ${this.config.command}: ${String(error)}`
        });
        return;
      }

      const timer = setTimeout(() => {
        trailing = "timeout";
        child.kill("SIGKILL");
      }, this.config.timeoutMs);

      let trailing = "";
      const append = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stdout += text;
        ctx.onOutput?.(text);
      };
      child.stdout.on("data", append);
      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        stderr += text;
        ctx.onOutput?.(text);
      });
      child.on("error", (error) => {
        trailing = `spawn error: ${error.message}`;
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const exitCode = code ?? 1;
        const parsed = parseAgentJsonl(stdout);
        let output = parsed ? parsed.text : stdout;
        if (exitCode !== 0) {
          // Keep stderr only for failures so warnings do not pollute handoff notes.
          if (trailing) output += `\n${trailing}`;
          if (stderr.trim()) output += (output ? "\n" : "") + stderr.trim();
        } else if (!output.trim() && stderr.trim()) {
          output = stderr.trim();
        }
        const usage = parsed?.usage ?? extractUsage(stdout) ?? extractUsage(output);
        resolve({ exitCode, output, usage });
      });

      if (!usesPlaceholder) {
        child.stdin.write(ctx.prompt);
      }
      child.stdin.end();
    });
  }
}

/**
 * Parses the JSONL event stream printed by `codex exec --json` (and similar CLIs):
 * collects agent messages as the readable output and token usage from the final event.
 */
export function parseAgentJsonl(output: string): { text: string; usage?: AdapterUsage } | null {
  let sawEvent = false;
  const texts: string[] = [];
  let usage: AdapterUsage | undefined;
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = typeof obj.type === "string" ? obj.type : "";
    if (type === "item.completed") {
      sawEvent = true;
      const item = obj.item as Record<string, unknown> | undefined;
      if (item && item.type === "agent_message" && typeof item.text === "string") {
        texts.push(item.text);
      } else if (
        item &&
        item.type === "error" &&
        item.severity === "error" &&
        typeof item.message === "string"
      ) {
        texts.push(item.message);
      }
    } else if (type === "turn.completed") {
      sawEvent = true;
      const raw = obj.usage as Record<string, unknown> | undefined;
      if (raw) {
        usage = {
          model: process.env.AGENTDESK_CODEX_MODEL ?? "codex",
          inputTokens: Number(raw.input_tokens ?? 0),
          outputTokens: Number(raw.output_tokens ?? 0)
        };
      }
    } else if (type === "thread.started" || type === "turn.started") {
      sawEvent = true;
    }
  }
  if (!sawEvent) return null;
  return { text: texts.join("\n"), usage };
}

/** Best-effort extraction of token usage from JSON lines printed by a CLI. */
export function extractUsage(output: string): AdapterUsage | undefined {
  const lines = output.split(/\r?\n/).filter((line) => line.trim().startsWith("{"));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i]) as Record<string, unknown>;
      const usage = (obj.usage ?? obj) as Record<string, unknown>;
      const input =
        usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens ?? usage.promptTokens;
      const outputTokens =
        usage.output_tokens ??
        usage.completion_tokens ??
        usage.outputTokens ??
        usage.completionTokens;
      if (typeof input === "number" && typeof outputTokens === "number") {
        const model =
          (typeof obj.model === "string" && obj.model) ||
          (typeof usage.model === "string" && usage.model) ||
          "unknown";
        return { model, inputTokens: input, outputTokens };
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return undefined;
}

export function createAdapters(): Map<string, AgentAdapter> {
  const adapters = new Map<string, AgentAdapter>();
  const mock = new MockAdapter();
  adapters.set(mock.name, mock);
  if (process.env.AGENTDESK_DISABLE_CLI_ADAPTERS !== "1") {
    adapters.set("claude", new CliAdapter("claude", "claude"));
    adapters.set("codex", new CliAdapter("codex", "codex"));
  }
  return adapters;
}
