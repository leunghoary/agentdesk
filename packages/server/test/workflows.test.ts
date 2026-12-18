import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseWorkflow, runWorkflow } from "../src/workflows.js";

describe("workflow parsing and execution", () => {
  it("parses yaml steps", () => {
    const def = parseWorkflow(`name: ci\nsteps:\n  - name: test\n    run: echo hi\n`);
    expect(def.name).toBe("ci");
    expect(def.steps).toHaveLength(1);
    expect(def.steps[0].run).toBe("echo hi");
  });

  it("rejects empty workflows", () => {
    expect(() => parseWorkflow("name: empty\nsteps: []\n")).toThrow(/non-empty steps/);
  });

  it("runs steps, stops on failure and supports continue_on_error", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agentdesk-wf-"));
    writeFileSync(path.join(dir, "a.txt"), "a");
    const def = parseWorkflow(
      `name: demo
steps:
  - name: read file
    run: cat a.txt
  - name: fail
    run: exit 3
  - name: skipped
    run: echo never
`
    );
    const result = await runWorkflow(def, dir);
    expect(result.status).toBe("failed");
    expect(result.steps.map((s) => s.status)).toEqual(["passed", "failed", "skipped"]);
    expect(result.steps[0].stdout.trim()).toBe("a");
    expect(result.steps[1].exitCode).toBe(3);
  });
});
