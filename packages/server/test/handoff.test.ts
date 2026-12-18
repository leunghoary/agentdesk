import { describe, expect, it } from "vitest";
import { buildTemplateSummary, cleanOutputLines } from "../src/handoff.js";
import type { Session, Task } from "../src/types.js";

describe("handoff summary", () => {
  const task: Task = {
    id: "t1",
    title: "Fix checkout test",
    description: "Investigate and fix the flaky checkout test",
    repo: null,
    adapter: "codex",
    status: "waiting_review",
    retries: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  it("drops CLI log noise before building the summary", () => {
    const session = {
      id: "s1",
      taskId: "t1",
      adapter: "codex",
      status: "completed",
      prompt: "fix",
      exitCode: 0,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      output: [
        "2026-12-18T10:51:19Z  WARN codex_skills::interface: ignoring icon path",
        "Reading additional input from stdin. Close stdin to start the turn.",
        "Implemented the retry guard in checkout.test.ts",
        "tokens used",
        "8,442",
        "(node:1234) ExperimentalWarning: SQLite is an experimental feature",
        "Ran pnpm -r test: 19 passed"
      ].join("\n")
    } as Session;
    const summary = buildTemplateSummary(task, session);
    expect(summary.done).toEqual([
      "Implemented the retry guard in checkout.test.ts",
      "Ran pnpm -r test: 19 passed"
    ]);
    expect(summary.done.join(" ")).not.toMatch(/WARN|tokens used|8,442|ExperimentalWarning/);
  });

  it("cleanOutputLines keeps real content", () => {
    expect(cleanOutputLines("step 1\n\nstep 2")).toEqual(["step 1", "step 2"]);
  });
});
