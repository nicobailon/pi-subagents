import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatTokenStat, formatToolUseStat, formatTurnWords, runFactParts } from "../../src/shared/run-facts.ts";

describe("run facts", () => {
	it("states turns, tools, tokens and duration in that order", () => {
		assert.deepEqual(
			runFactParts({ turns: 5, tools: 6, tokens: 18_300, durationMs: 13_700 }),
			["⟳ 5", "6 tool uses", "18k token", "13.7s"],
		);
	});

	it("leaves out facts a surface does not know, and counts of zero", () => {
		assert.deepEqual(runFactParts({ tools: 6, durationMs: 13_700 }), ["6 tool uses", "13.7s"]);
		assert.deepEqual(runFactParts({ turns: 3 }), ["⟳ 3"]);
		assert.deepEqual(runFactParts({ turns: 0, tools: 0, durationMs: 0 }), []);
		assert.deepEqual(runFactParts({}), []);
	});

	it("states a known window, and a known context limit, instead of a bare total", () => {
		assert.equal(formatTokenStat({ input: 0, output: 0, total: 1_100, window: 18_300 }), "18k window · 1.1k spent");
		assert.equal(formatTokenStat({ input: 0, output: 0, total: 30_000, window: 30_000, windowPeak: 84_000 }, 200_000), "ctx 84k/200k (42%)");
		assert.equal(formatTokenStat(0), undefined);
	});

	it("states one vocabulary, with a singular form", () => {
		assert.equal(formatToolUseStat(1), "1 tool use");
		assert.equal(formatTurnWords(1), "1 turn");
		assert.doesNotMatch(runFactParts({ tokens: { input: 1, output: 1, total: 18_300 } }).join(" "), /\btok\b/);
	});
});
