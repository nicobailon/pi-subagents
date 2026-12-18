import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import type { ModelUsageAttribution, Usage } from "../../src/shared/types.ts";
import {
	attributeChildrenUsage,
	captureChildModelUsageBaseline,
	collectChildModelUsage,
	collectModelUsageFromEntries,
	emptyUsage,
	fallbackModelAttribution,
	parseModelReference,
	recordSubagentUsage,
	residualForAttributions,
	selectAttributionsForTotal,
	subagentUsageMarker,
} from "../../src/runs/shared/usage-attribution.ts";

function usage(input: number, output: number, cacheRead: number, cacheWrite: number, cost: number, turns = 1): Usage {
	return { input, output, cacheRead, cacheWrite, cost, turns };
}

function piUsage(
	input: number,
	output: number,
	cacheRead: number,
	cacheWrite: number,
	cost: number,
	extra: Partial<PiUsage> & { cost?: Partial<PiUsage["cost"]> } = {},
): PiUsage {
	const { cost: costExtra, ...rest } = extra;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost, ...costExtra },
		...rest,
	};
}

function assistantEntry(provider: string, model: string, messageUsage: PiUsage, timestamp = 1): SessionEntry {
	return {
		type: "message",
		id: `entry-${timestamp}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: {
			role: "assistant",
			content: [],
			api: "test",
			provider,
			model,
			usage: messageUsage,
			stopReason: "stop",
			timestamp,
		},
	} as unknown as SessionEntry;
}

function usageEntry(provider: string, model: string, entryUsage: PiUsage): SessionEntry {
	return {
		type: "usage",
		id: `usage-${provider}-${model}`,
		parentId: null,
		timestamp: new Date().toISOString(),
		kind: "subagent",
		provider,
		model,
		usage: entryUsage,
	} as SessionEntry;
}

function toolResultEntry(toolUsage: PiUsage): SessionEntry {
	return {
		type: "message",
		id: "tool-result",
		parentId: null,
		timestamp: new Date().toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "subagent",
			content: [],
			isError: false,
			timestamp: Date.now(),
			usage: toolUsage,
		},
	} as unknown as SessionEntry;
}

function makeHarness() {
	const entries: SessionEntry[] = [];
	const appended: Array<{ kind: string; provider: string; model: string; usage: PiUsage; note?: string }> = [];
	const pi = {
		appendUsage(record: { kind: string; provider: string; model: string; usage: PiUsage; note?: string }) {
			appended.push(record);
			entries.push({
				type: "usage",
				id: `appended-${appended.length}`,
				parentId: null,
				timestamp: new Date().toISOString(),
				kind: record.kind,
				provider: record.provider,
				model: record.model,
				usage: record.usage,
				...(record.note ? { note: record.note } : {}),
			} as SessionEntry);
		},
		appendEntry<T>(customType: string, data?: T) {
			entries.push({
				type: "custom",
				id: `custom-${entries.length}`,
				parentId: null,
				timestamp: new Date().toISOString(),
				customType,
				...(data !== undefined ? { data } : {}),
			} as SessionEntry);
		},
	};
	const sessionManager = { getEntries: () => entries };
	return { entries, appended, pi, sessionManager };
}

function attribution(provider: string, model: string, value: PiUsage, origin?: "assistant" | "usage"): ModelUsageAttribution {
	return { provider, model, usage: value, ...(origin ? { origin } : {}) };
}

function appendedSum(appended: ReadonlyArray<{ usage: PiUsage }>): Usage {
	return appended.reduce((total, entry) => ({
		input: total.input + entry.usage.input,
		output: total.output + entry.usage.output,
		cacheRead: total.cacheRead + entry.usage.cacheRead,
		cacheWrite: total.cacheWrite + entry.usage.cacheWrite,
		cost: total.cost + entry.usage.cost.total,
		turns: total.turns,
	}), emptyUsage());
}

function assistantMessage(provider: string, model: string, messageUsage: PiUsage, timestamp = 1) {
	return {
		role: "assistant",
		content: [],
		api: "test",
		provider,
		model,
		usage: messageUsage,
		stopReason: "stop",
		timestamp,
	};
}

describe("collectChildModelUsage", () => {
	it("falls back to assistant messages when the session has no entry reader", () => {
		const messageUsage = piUsage(100, 50, 25, 5, 0.01);
		const baseline = captureChildModelUsageBaseline({ messages: [] });
		const result = collectChildModelUsage({ messages: [assistantMessage("anthropic", "claude-sonnet-4-5", messageUsage)] }, baseline);
		assert.deepEqual(result, { modelUsage: [attribution("anthropic", "claude-sonnet-4-5", messageUsage, "assistant")] });
	});

	it("uses exact session entries, including usage-origin entries, when the reader provides them", () => {
		const assistantUsage = piUsage(100, 50, 0, 0, 0.01);
		const nestedUsage = piUsage(20, 10, 0, 0, 0.002);
		const entries = [
			assistantEntry("anthropic", "child-model", assistantUsage),
			usageEntry("openai", "nested-model", nestedUsage),
		];
		const baseline = captureChildModelUsageBaseline({ messages: [], readSessionEntries: () => [] });
		const result = collectChildModelUsage({ messages: [], readSessionEntries: () => entries }, baseline);
		assert.deepEqual(result, {
			modelUsage: [
				attribution("anthropic", "child-model", assistantUsage, "assistant"),
				attribution("openai", "nested-model", nestedUsage, "usage"),
			],
		});
	});

	it("falls back to messages when the reader returns no entries", () => {
		const messageUsage = piUsage(7, 3, 0, 0, 0.001);
		const baseline = captureChildModelUsageBaseline({ messages: [], readSessionEntries: () => [] });
		const result = collectChildModelUsage({
			messages: [assistantMessage("anthropic", "child-model", messageUsage)],
			readSessionEntries: () => [],
		}, baseline);
		assert.deepEqual(result, { modelUsage: [attribution("anthropic", "child-model", messageUsage, "assistant")] });
	});

	it("reports an entry-reader failure at the baseline and still attributes messages", () => {
		const messageUsage = piUsage(7, 3, 0, 0, 0.001);
		const baseline = captureChildModelUsageBaseline({
			messages: [],
			readSessionEntries: () => { throw new Error("boom"); },
		});
		assert.match(baseline.entryReadError ?? "", /boom/);
		const result = collectChildModelUsage({
			messages: [assistantMessage("anthropic", "child-model", messageUsage)],
			readSessionEntries: () => [],
		}, baseline);
		assert.deepEqual(result.modelUsage, [attribution("anthropic", "child-model", messageUsage, "assistant")]);
		assert.match(result.error ?? "", /boom/);
	});

	it("reports an entry-reader failure during collection and still attributes messages", () => {
		const messageUsage = piUsage(7, 3, 0, 0, 0.001);
		let reads = 0;
		const readSessionEntries = () => {
			reads++;
			if (reads === 1) return [];
			throw new Error("boom");
		};
		const baseline = captureChildModelUsageBaseline({ messages: [], readSessionEntries });
		const result = collectChildModelUsage({
			messages: [assistantMessage("anthropic", "child-model", messageUsage)],
			readSessionEntries,
		}, baseline);
		assert.deepEqual(result.modelUsage, [attribution("anthropic", "child-model", messageUsage, "assistant")]);
		assert.match(result.error ?? "", /boom/);
	});
});

describe("recordSubagentUsage with an unreadable session", () => {
	const total = usage(100, 50, 0, 0, 0.01);
	const attributions = [attribution("anthropic", "child-model", piUsage(100, 50, 0, 0, 0.01), "assistant")];

	it("leaves a fresh child total in residual without appending or writing accounting state", () => {
		const harness = makeHarness();
		const sessionManager = { getEntries: () => { throw new Error("boom"); } };
		const result = recordSubagentUsage({
			pi: harness.pi,
			sessionManager,
			marker: "pi-subagents:usage:run-unreadable:child-1",
			total,
			attributions,
		});
		assert.deepEqual(result, { residual: total, appended: [], alreadyAccounted: false });
		assert.equal(harness.appended.length, 0);
		assert.equal(harness.entries.length, 0);
	});

	it("still deduplicates through memory state after a successful record", () => {
		const harness = makeHarness();
		const marker = "pi-subagents:usage:run-memory:child-1";
		const first = recordSubagentUsage({
			pi: harness.pi,
			sessionManager: harness.sessionManager,
			marker,
			total,
			attributions,
		});
		assert.equal(first.alreadyAccounted, false);
		assert.equal(harness.appended.length, 1);

		const replay = recordSubagentUsage({
			pi: harness.pi,
			sessionManager: { getEntries: () => { throw new Error("boom"); } },
			marker,
			total,
			attributions,
		});
		assert.deepEqual(replay, { residual: emptyUsage(), appended: [], alreadyAccounted: true });
		assert.equal(harness.appended.length, 1);
	});
});

describe("model-attributed subagent usage", () => {
	it("keeps the full Pi usage shape for a single-model child", () => {
		const full = piUsage(100, 50, 25, 5, 0.01, {
			cacheWrite1h: 2,
			reasoning: 10,
			imageOutput: 3,
			cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0.004, total: 0.01, totalFromProvider: true },
		});
		const collected = collectModelUsageFromEntries([assistantEntry("anthropic", "claude-sonnet-4-5", full)]);
		assert.deepEqual(collected, [attribution("anthropic", "claude-sonnet-4-5", full, "assistant")]);

		const harness = makeHarness();
		const total = usage(100, 50, 25, 5, 0.01);
		const residual = attributeChildrenUsage({
			children: [{ usage: total, modelUsage: collected }],
			parentRunId: "run-single",
			pi: harness.pi,
			sessionManager: harness.sessionManager,
		});
		assert.deepEqual(residual, { ...emptyUsage(), turns: 1 });
		assert.equal(harness.appended.length, 1);
		assert.deepEqual(harness.appended[0], {
			kind: "subagent",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: full,
			note: harness.appended[0]!.note,
		});
		assert.match(harness.appended[0]!.note ?? "", new RegExp(subagentUsageMarker("run-single", 0).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	});

	it("attributes a multi-model child to each real model", () => {
		const first = piUsage(10, 5, 1, 0, 0.001);
		const second = piUsage(20, 7, 2, 1, 0.002);
		const collected = collectModelUsageFromEntries([
			assistantEntry("openai", "gpt-5-mini", first, 1),
			assistantEntry("anthropic", "claude-haiku", second, 2),
		]);
		assert.deepEqual(collected, [
			attribution("openai", "gpt-5-mini", first, "assistant"),
			attribution("anthropic", "claude-haiku", second, "assistant"),
		]);

		const harness = makeHarness();
		const residual = attributeChildrenUsage({
			children: [{ usage: usage(30, 12, 3, 1, 0.003, 2), modelUsage: collected }],
			parentRunId: "run-multi",
			pi: harness.pi,
			sessionManager: harness.sessionManager,
		});
		assert.deepEqual(residual, { ...emptyUsage(), turns: 2 });
		assert.deepEqual(harness.appended.map(({ provider, model }) => ({ provider, model })), [
			{ provider: "openai", model: "gpt-5-mini" },
			{ provider: "anthropic", model: "claude-haiku" },
		]);
	});

	it("does not re-attribute nested subagent usage that is outside the child total", () => {
		const own = piUsage(100, 50, 0, 0, 0.01);
		const nested = piUsage(20, 10, 0, 0, 0.002);
		const entries = [
			assistantEntry("anthropic", "child-model", own),
			toolResultEntry(nested),
			usageEntry("openai", "nested-model", nested),
		];
		const collected = collectModelUsageFromEntries(entries);
		assert.deepEqual(collected, [
			attribution("anthropic", "child-model", own, "assistant"),
			attribution("openai", "nested-model", nested, "usage"),
		]);
		const childTotal = usage(100, 50, 0, 0, 0.01);
		assert.deepEqual(selectAttributionsForTotal(childTotal, collected), [attribution("anthropic", "child-model", own, "assistant")]);
		assert.deepEqual(residualForAttributions(childTotal, collected), { ...emptyUsage(), turns: 1 });

		// When a caller's total does include the nested spend, the same entries are
		// attributed to the nested model instead of being lost or assigned to the child.
		const combinedTotal = usage(120, 60, 0, 0, 0.012);
		assert.deepEqual(selectAttributionsForTotal(combinedTotal, collected), collected);
		assert.deepEqual(residualForAttributions(combinedTotal, collected), { ...emptyUsage(), turns: 1 });
	});

	it("leaves an unknown model in residual", () => {
		const harness = makeHarness();
		const total = usage(7, 3, 0, 0, 0.001);
		const residual = attributeChildrenUsage({
			children: [{ usage: total }],
			parentRunId: "run-unknown",
			pi: harness.pi,
			sessionManager: harness.sessionManager,
		});
		assert.deepEqual(residual, total);
		assert.equal(harness.appended.length, 0);
	});

	it("uses a reliable explicit model for an external child without session data", () => {
		const total = usage(7, 3, 0, 0, 0.001);
		const fallback = fallbackModelAttribution("anthropic/claude-opus-4-5:high", total);
		assert.deepEqual(fallback, [attribution("anthropic", "claude-opus-4-5", {
			input: 7,
			output: 3,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
		}, "assistant")]);
		assert.deepEqual(parseModelReference("anthropic/claude-opus-4-5:high"), { provider: "anthropic", model: "claude-opus-4-5" });
		assert.equal(parseModelReference("claude-opus-4-5"), undefined);

		const totalUsage = usage(7, 3, 0, 0, 0.001);
		const nativeHarness = makeHarness();
		assert.deepEqual(attributeChildrenUsage({
			children: [{ usage: totalUsage, model: "anthropic/claude-opus-4-5" }],
			parentRunId: "run-native-no-session",
			pi: nativeHarness.pi,
			sessionManager: nativeHarness.sessionManager,
		}), totalUsage);
		assert.equal(nativeHarness.appended.length, 0);

		const externalHarness = makeHarness();
		assert.deepEqual(attributeChildrenUsage({
			children: [{ usage: totalUsage, model: "anthropic/claude-opus-4-5", allowModelFallback: true }],
			parentRunId: "run-external",
			pi: externalHarness.pi,
			sessionManager: externalHarness.sessionManager,
		}), { ...emptyUsage(), turns: 1 });
		assert.deepEqual(externalHarness.appended.map(({ provider, model }) => ({ provider, model })), [{ provider: "anthropic", model: "claude-opus-4-5" }]);
	});

	it("preserves parallel and chain totals: appended models plus residual equals the old aggregate", () => {
		const harness = makeHarness();
		const first = piUsage(100, 50, 2, 1, 0.01);
		const second = piUsage(40, 20, 1, 0, 0.004);
		const children = [
			{ usage: usage(100, 50, 2, 1, 0.01), modelUsage: [attribution("p", "a", first, "assistant")], runId: "child-a" },
			{ usage: usage(40, 20, 1, 0, 0.004), modelUsage: [attribution("p", "b", second, "assistant")], runId: "child-b" },
			{ usage: usage(9, 4, 0, 0, 0.002), runId: "child-unknown" },
		];
		const residual = attributeChildrenUsage({ children, parentRunId: "run-parallel", pi: harness.pi, sessionManager: harness.sessionManager });
		const oldTotal = children.reduce((sum, child) => ({
			input: sum.input + child.usage.input,
			output: sum.output + child.usage.output,
			cacheRead: sum.cacheRead + child.usage.cacheRead,
			cacheWrite: sum.cacheWrite + child.usage.cacheWrite,
			cost: sum.cost + child.usage.cost,
			turns: sum.turns + child.usage.turns,
		}), emptyUsage());
		const appended = appendedSum(harness.appended);
		assert.deepEqual(appended, usage(140, 70, 3, 1, 0.014, 0));
		assert.deepEqual(residual, usage(9, 4, 0, 0, 0.002, 3));
		assert.deepEqual({
			input: appended.input + residual.input,
			output: appended.output + residual.output,
			cacheRead: appended.cacheRead + residual.cacheRead,
			cacheWrite: appended.cacheWrite + residual.cacheWrite,
			cost: appended.cost + residual.cost,
		}, {
			input: oldTotal.input,
			output: oldTotal.output,
			cacheRead: oldTotal.cacheRead,
			cacheWrite: oldTotal.cacheWrite,
			cost: oldTotal.cost,
		});
		assert.deepEqual(harness.appended.map(({ provider, model }) => `${provider}/${model}`), ["p/a", "p/b"]);
	});

	it("does not append a repeated terminal result twice", () => {
		const harness = makeHarness();
		const child = {
			usage: usage(100, 50, 0, 0, 0.01),
			modelUsage: [attribution("anthropic", "child-model", piUsage(100, 50, 0, 0, 0.01), "assistant")],
			runId: "child-1",
		};
		const first = attributeChildrenUsage({ children: [child], parentRunId: "run-repeat", pi: harness.pi, sessionManager: harness.sessionManager });
		const second = attributeChildrenUsage({ children: [child], parentRunId: "run-repeat", pi: harness.pi, sessionManager: harness.sessionManager });
		assert.deepEqual(first, { ...emptyUsage(), turns: 1 });
		assert.deepEqual(second, emptyUsage());
		assert.equal(harness.appended.length, 1);
	});

	it("appends only the delta when additional usage arrives for the same child", () => {
		const harness = makeHarness();
		const first = attributeChildrenUsage({
			children: [{
				usage: usage(100, 50, 0, 0, 0.01),
				modelUsage: [attribution("anthropic", "child-model", piUsage(60, 30, 0, 0, 0.006), "assistant")],
				runId: "child-1",
			}],
			parentRunId: "run-resume",
			pi: harness.pi,
			sessionManager: harness.sessionManager,
		});
		assert.deepEqual(first, usage(40, 20, 0, 0, 0.004));
		assert.equal(harness.appended.length, 1);

		const second = attributeChildrenUsage({
			children: [{
				usage: usage(150, 75, 0, 0, 0.015),
				modelUsage: [attribution("anthropic", "child-model", piUsage(110, 55, 0, 0, 0.011), "assistant")],
				runId: "child-1",
			}],
			parentRunId: "run-resume",
			pi: harness.pi,
			sessionManager: harness.sessionManager,
		});
		assert.deepEqual(second, emptyUsage());
		assert.equal(harness.appended.length, 2);
		assert.deepEqual(harness.appended[1]!.usage, piUsage(50, 25, 0, 0, 0.005));
		assert.deepEqual(appendedSum(harness.appended), usage(110, 55, 0, 0, 0.011, 0));
	});

	it("keeps additional usage in residual when it cannot be safely attributed", () => {
		const harness = makeHarness();
		const first = attributeChildrenUsage({
			children: [{ usage: usage(100, 50, 0, 0, 0.01), runId: "child-1" }],
			parentRunId: "run-unknown-resume",
			pi: harness.pi,
			sessionManager: harness.sessionManager,
		});
		assert.deepEqual(first, usage(100, 50, 0, 0, 0.01));
		const second = attributeChildrenUsage({
			children: [{ usage: usage(150, 75, 0, 0, 0.015), runId: "child-1" }],
			parentRunId: "run-unknown-resume",
			pi: harness.pi,
			sessionManager: harness.sessionManager,
		});
		assert.deepEqual(second, usage(50, 25, 0, 0, 0.005, 0));
		assert.equal(harness.appended.length, 0);
	});
});