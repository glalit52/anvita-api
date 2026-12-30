import { describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { responseCostUsd, tokenCredits } from "../src/services/credits.js";

const close = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(1e-9);

describe("model cost at Anthropic list prices", () => {
  it("prices input, output and both cache kinds per model", () => {
    // Opus 5.5: $4 in, $20 out, $5 cache write, $0.20 cache read per 1M tokens.
    close(responseCostUsd("claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 0 }), 4);
    close(responseCostUsd("claude-opus-5-5", { input_tokens: 0, output_tokens: 1_000_000 }), 20);
    close(responseCostUsd("claude-opus-5-5", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 }), 5);
    close(responseCostUsd("claude-opus-5-5", { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000 }), 0.2);
    // A 1-hour cache write costs twice the input price.
    close(responseCostUsd("claude-sonnet-5-5", { input_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000 } }), 4);
    close(responseCostUsd("claude-sonnet-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 }), 12);
  });

  it("charges Haiku's long-prompt price once the prompt passes 100,000 tokens, cache included", () => {
    close(responseCostUsd("claude-haiku-5-5", { input_tokens: 100_000, output_tokens: 0 }), 0.01);
    close(responseCostUsd("claude-haiku-5-5", { input_tokens: 1_000, cache_read_input_tokens: 100_000, output_tokens: 1_000_000 }), (1_000 * 0.5 + 100_000 * 0.05) / 1e6 + 2.5);
  });

  it("bills every attempt in a refusal fallback at its own model's price", () => {
    const usage = {
      input_tokens: 1_000,
      output_tokens: 500,
      iterations: [
        { type: "message", model: "claude-opus-5-5", input_tokens: 10_000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        { type: "fallback_message", model: "claude-opus-4-8", input_tokens: 10_000, output_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      ],
    };
    close(responseCostUsd("claude-opus-4-8", usage), (10_000 * 4 + 200 * 20) / 1e6 + (10_000 * 5 + 1_000 * 25) / 1e6);
  });

  it("adds web searches, US-only inference and fast mode", () => {
    close(responseCostUsd("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } }), 0.03);
    close(responseCostUsd("claude-sonnet-5-5", { input_tokens: 1_000_000, output_tokens: 0, inference_geo: "us" }), 2.2);
    close(responseCostUsd("claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 0, speed: "fast" }), 8);
  });

  it("never prices an unknown model below the highest list price, and reads dated ids", () => {
    close(responseCostUsd("claude-opus-5-5-20261101", { input_tokens: 1_000_000 }), 4);
    expect(responseCostUsd("claude-something-new", { input_tokens: 1_000_000 })).toBeGreaterThanOrEqual(10);
  });
});

describe("credits", () => {
  it("are the cost in thousandths of a dollar times the markup, rounded up, at least 1", () => {
    const usage = { input_tokens: 10_000, output_tokens: 1_000, cache_read_input_tokens: 20_000 };
    const usd = responseCostUsd("claude-sonnet-5-5", usage); // $0.032
    expect(tokenCredits("claude-sonnet-5-5", usage)).toBe(Math.ceil(usd * 1000 * config.CREDIT_MARKUP));
    expect(tokenCredits("claude-haiku-5-5", { input_tokens: 10, output_tokens: 1 })).toBe(1);
    expect(config.CREDIT_MARKUP).toBeGreaterThanOrEqual(1);
  });
});
