import { describe, expect, it } from "vitest";
import { estimateCost } from "../src/usage.js";

describe("usage cost estimation", () => {
  it("computes cost from per-million pricing", () => {
    const table = { "test-model": { input: 1, output: 4 } };
    expect(estimateCost("test-model", 1_000_000, 1_000_000, table)).toBe(5);
    expect(estimateCost("test-model", 500_000, 250_000, table)).toBe(1.5);
  });

  it("falls back to a default price for unknown models", () => {
    expect(estimateCost("unknown-model", 1_000_000, 1_000_000, {})).toBe(4);
  });

  it("clamps negative token counts", () => {
    expect(estimateCost("test-model", -100, -100, { "test-model": { input: 1, output: 1 } })).toBe(0);
  });
});
