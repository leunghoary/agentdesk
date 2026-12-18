export interface ModelPrice {
  /** USD per 1M input tokens */
  input: number;
  /** USD per 1M output tokens */
  output: number;
}

/**
 * Rough list prices in USD per 1M tokens. Used only for local estimates;
 * override with AGENTDESK_PRICING_JSON if you need exact contract prices.
 */
export const DEFAULT_PRICING: Record<string, ModelPrice> = {
  "deepseek-v4.1-flash-1214": { input: 0.1, output: 0.3 },
  "deepseek-v4-flash": { input: 0.14, output: 0.28 },
  "deepseek-v4-pro": { input: 0.55, output: 2.19 },
  "glm-5.3-flash": { input: 0.15, output: 0.6 },
  "glm-5.4": { input: 0.6, output: 2.2 },
  "gpt-6.2-sol": { input: 1.0, output: 4.0 },
  "gpt-6.2-astra": { input: 3.0, output: 12.0 },
  "claude-sonnet-5-5": { input: 3.0, output: 15.0 },
  "mock-model": { input: 0, output: 0 }
};

export function getPricingTable(): Record<string, ModelPrice> {
  const raw = process.env.AGENTDESK_PRICING_JSON;
  if (!raw) return DEFAULT_PRICING;
  try {
    const parsed = JSON.parse(raw) as Record<string, ModelPrice>;
    return { ...DEFAULT_PRICING, ...parsed };
  } catch {
    return DEFAULT_PRICING;
  }
}

export function estimateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  table: Record<string, ModelPrice> = getPricingTable()
): number {
  const price = table[model] ?? { input: 1.0, output: 3.0 };
  const cost =
    (Math.max(0, inputTokens) / 1_000_000) * price.input +
    (Math.max(0, outputTokens) / 1_000_000) * price.output;
  return Math.round(cost * 1e6) / 1e6;
}
