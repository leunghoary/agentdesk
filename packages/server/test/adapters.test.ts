import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliAdapter, extractUsage, parseAgentJsonl } from "../src/adapters.js";
import type { Task } from "../src/types.js";

const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
});

function fakeTask(): Task {
  return {
    id: "task-1",
    title: "demo",
    description: null,
    repo: null,
    adapter: "codex",
    status: "queued",
    retries: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

describe("adapter usage extraction", () => {
  it("reads OpenAI-style usage from the last JSON line", () => {
    const output = [
      "starting",
      JSON.stringify({ usage: { prompt_tokens: 100, completion_tokens: 50 }, model: "gpt-x" }),
      "done"
    ].join("\n");
    expect(extractUsage(output)).toEqual({ model: "gpt-x", inputTokens: 100, outputTokens: 50 });
  });

  it("returns undefined when no usage is present", () => {
    expect(extractUsage("plain text output")).toBeUndefined();
  });
});

describe("codex JSONL stream", () => {
  const stream = [
    JSON.stringify({ type: "thread.started", thread_id: "t-1" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "error", message: "unrecognized config", severity: "warning" }
    }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "OK", phase: "final_answer" }
    }),
    JSON.stringify({
      type: "turn.completed",
      usage: { input_tokens: 12146, cached_input_tokens: 3712, output_tokens: 5 }
    })
  ].join("\n");

  it("extracts the agent message as text and token usage from events", () => {
    const parsed = parseAgentJsonl(stream);
    expect(parsed?.text).toBe("OK");
    expect(parsed?.usage).toEqual({ model: "codex", inputTokens: 12146, outputTokens: 5 });
  });

  it("returns null for plain text output", () => {
    expect(parseAgentJsonl("mock: completed.")).toBeNull();
  });

  it("uses JSONL mode by default for codex and keeps stderr warnings out of output", async () => {
    const script = [
      "console.error('2026-12-18T10:00:00Z  WARN codex_skills: noise');",
      "console.log(JSON.stringify({type:'thread.started'}));",
      "console.log(JSON.stringify({type:'item.completed', item:{type:'agent_message', text:'OK'}}));",
      "console.log(JSON.stringify({type:'turn.completed', usage:{input_tokens:100, output_tokens:5}}));"
    ].join("");
    setEnv("AGENTDESK_CODEX_CMD", process.execPath);
    setEnv("AGENTDESK_CODEX_ARGS", JSON.stringify(["-e", script]));
    setEnv("AGENTDESK_CODEX_MODEL", "codex");
    const adapter = new CliAdapter("codex", "codex");
    const result = await adapter.run({
      task: fakeTask(),
      prompt: "hi",
      cwd: mkdtempSync(path.join(tmpdir(), "agentdesk-adapter-"))
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("OK");
    expect(result.output).not.toContain("WARN");
    expect(result.usage).toEqual({ model: "codex", inputTokens: 100, outputTokens: 5 });
  });

  it("keeps stderr for failed runs so failures stay debuggable", async () => {
    const script = "console.error('fatal: something broke'); process.exit(2);";
    setEnv("AGENTDESK_CLAUDE_CMD", process.execPath);
    setEnv("AGENTDESK_CLAUDE_ARGS", JSON.stringify(["-e", script]));
    const adapter = new CliAdapter("claude", "claude");
    const result = await adapter.run({
      task: fakeTask(),
      prompt: "hi",
      cwd: mkdtempSync(path.join(tmpdir(), "agentdesk-adapter-"))
    });
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain("fatal: something broke");
  });
});
