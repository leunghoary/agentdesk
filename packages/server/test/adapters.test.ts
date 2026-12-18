import { describe, expect, it } from "vitest";
import { extractUsage } from "../src/adapters.js";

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
