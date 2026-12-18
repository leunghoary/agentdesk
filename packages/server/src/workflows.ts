import yaml from "js-yaml";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { WorkflowStepResult } from "./types.js";

const execAsync = promisify(exec);

export interface WorkflowStepDefinition {
  name: string;
  run: string;
  continueOnError?: boolean;
}

export interface WorkflowDefinition {
  name: string;
  steps: WorkflowStepDefinition[];
}

export function parseWorkflow(source: string): WorkflowDefinition {
  const doc = yaml.load(source) as unknown;
  if (!doc || typeof doc !== "object") throw new Error("Workflow YAML must be an object");
  const obj = doc as Record<string, unknown>;
  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : "workflow";
  const rawSteps = obj.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new Error("Workflow must define a non-empty steps array");
  }
  if (rawSteps.length > 30) throw new Error("Workflow supports at most 30 steps");
  const steps: WorkflowStepDefinition[] = rawSteps.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error(`Step ${index} must be an object`);
    const step = item as Record<string, unknown>;
    if (typeof step.run !== "string" || !step.run.trim()) {
      throw new Error(`Step ${index} requires a non-empty run command`);
    }
    return {
      name: typeof step.name === "string" && step.name ? step.name : `step-${index + 1}`,
      run: step.run,
      continueOnError: step.continue_on_error === true
    };
  });
  return { name, steps };
}

export async function runWorkflow(
  definition: WorkflowDefinition,
  cwd: string
): Promise<{ status: "passed" | "failed"; steps: WorkflowStepResult[] }> {
  const results: WorkflowStepResult[] = [];
  let failed = false;
  for (const step of definition.steps) {
    if (failed && !step.continueOnError) {
      results.push({
        name: step.name,
        command: step.run,
        exitCode: -1,
        stdout: "",
        stderr: "",
        durationMs: 0,
        status: "skipped"
      });
      continue;
    }
    const started = Date.now();
    const result = await executeStep(step.run, cwd);
    const stepResult: WorkflowStepResult = {
      name: step.name,
      command: step.run,
      exitCode: result.exitCode,
      stdout: result.stdout.slice(-20000),
      stderr: result.stderr.slice(-20000),
      durationMs: Date.now() - started,
      status: result.exitCode === 0 ? "passed" : "failed"
    };
    results.push(stepResult);
    if (result.exitCode !== 0 && !step.continueOnError) failed = true;
  }
  return { status: failed ? "failed" : "passed", steps: results };
}

async function executeStep(
  command: string,
  cwd: string
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd,
      timeout: 120_000,
      maxBuffer: 10 * 1024 * 1024,
      shell: process.env.SHELL || "/bin/sh"
    });
    return { exitCode: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    const err = error as { code?: number | string; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? (error instanceof Error ? error.message : error))
    };
  }
}
