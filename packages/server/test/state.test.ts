import { describe, expect, it } from "vitest";
import { assertTransition, canTransition, shouldRetry } from "../src/state.js";

describe("task state machine", () => {
  it("allows the expected happy path", () => {
    expect(canTransition("queued", "running")).toBe(true);
    expect(canTransition("running", "waiting_review")).toBe(true);
    expect(canTransition("waiting_review", "done")).toBe(true);
  });

  it("allows reject -> queued and rerun", () => {
    expect(canTransition("waiting_review", "queued")).toBe(true);
  });

  it("rejects invalid transitions", () => {
    expect(canTransition("done", "running")).toBe(false);
    expect(() => assertTransition("done", "queued")).toThrow(/Invalid task transition/);
  });

  it("retries at most maxRetries times", () => {
    expect(shouldRetry(0, 2)).toBe(true);
    expect(shouldRetry(1, 2)).toBe(true);
    expect(shouldRetry(2, 2)).toBe(false);
  });
});
