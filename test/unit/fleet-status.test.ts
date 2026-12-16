import assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import { Editor, type EditorComponent, visibleWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SubagentState } from "../../src/shared/types.ts";
import { EXTERNAL_RUN_REGISTRY_KEY, EXTERNAL_RUN_REGISTRY_VERSION, registerExternalRun } from "../../src/api/external-runs.ts";
import { collectFleetSnapshot } from "../../src/tui/fleet.ts";
import {
	FLEET_STATUS_WIDGET_KEY,
	SubagentFleetStatus,
	collectFleetStatusEntries,
	fleetAgentIdentityColor,
	formatFleetElapsed,
	formatFleetTokens,
	resolveFleetViewPlacement,
	resolveFleetViewRefreshMs,
} from "../../src/tui/fleet-status.ts";
import { setMainThinkingLevelSource } from "../../src/tui/running-tone.ts";

function clearExternalRuns(): void {
	delete (globalThis as Record<PropertyKey, unknown>)[Symbol.for(EXTERNAL_RUN_REGISTRY_KEY)];
}

function stateForTest(): SubagentState {
	return {
		baseCwd: process.cwd(),
		currentSessionId: "session-current",
		asyncJobs: new Map(),
		fleetJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

const theme = {
	fg: (_name: string, text: string) => text,
	bg: (_name: string, text: string) => text,
	bold: (text: string) => text,
	getThinkingBorderColor: (_level: string) => (text: string) => text,
};

const toneTheme = {
	fg: (name: string, text: string) => `⟦${name}⟧${text}⟦/⟧`,
	bg: (_name: string, text: string) => text,
	bold: (text: string) => text,
	getThinkingBorderColor: (level: string) => (text: string) => `⟦thinking:${level}⟧${text}⟦/⟧`,
};

describe("below-editor subagent FleetView", () => {
	for (const source of ["workflow", "nested-run", "nested-step"] as const) {
		it(`advances only running ${source} detail elapsed and freezes terminal evidence`, () => {
			const cases = [
				{ status: "running", startedAt: 1_000, durationMs: 0, expected: ["9s", "19s"] },
				{ status: "complete", startedAt: 1_000, endedAt: 4_000, expected: ["3s", "3s"] },
				{ status: "failed", startedAt: 1_000, endedAt: 4_000, expected: ["3s", "3s"] },
				{ status: "stopped", startedAt: 1_000, endedAt: 4_000, expected: ["3s", "3s"] },
				{ status: "paused", startedAt: 1_000, expected: [undefined, undefined] },
				{ status: "complete", startedAt: 1_000, expected: [undefined, undefined] },
				{ status: "pending", startedAt: 1_000, expected: [undefined, undefined] },
				{ status: "running", expected: [undefined, undefined] },
				...(source === "workflow" ? [
					{ status: "complete", durationMs: 2_000, startedAt: 1_000, endedAt: 4_000, expected: ["2s", "2s"] },
					{ status: "complete", durationMs: 0, expected: ["0s", "0s"] },
				] as const : []),
			] as const;
			const originalNow = Date.now;
			try {
				for (const { expected, ...facts } of cases) {
					Date.now = () => 10_000;
					const state = stateForTest();
					const step = { index: 0, agent: "timed-leaf", ...facts };
					state.asyncJobs.set("owner", {
						asyncId: "owner", asyncDir: "/tmp/owner", status: "running", startedAt: 1_000,
						mode: source === "workflow" ? "workflow" : "single",
						steps: source === "workflow" ? [step] : [{ index: 0, agent: "owner", status: "running" }],
						...(source !== "workflow" ? { nestedChildren: [{
							id: "nested", parentRunId: "owner", parentStepIndex: 0, depth: 1, path: [{ runId: "owner", stepIndex: 0 }],
							...(source === "nested-step" ? { state: "running" as const, mode: "parallel" as const, steps: [step] }
								: { ...facts, state: facts.status === "pending" ? "queued" as const : facts.status, agent: "timed-leaf" }),
						}] } : {}),
					});
					let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
					const ctx = { hasUI: true, ui: {
						setWidget(_key: string, content: typeof widgetFactory) { if (content) widgetFactory = content; },
						onTerminalInput() { return () => {}; }, getEditorText() { return ""; },
						requestRender() {}, notify() {}, theme,
					} } as unknown as ExtensionContext;
					const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
					try {
						fleet.setContext(ctx);
						const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
						fleet.handleKey("\x1b[B");
						for (const [index, now] of [10_000, 20_000].entries()) {
							Date.now = () => now;
							const line = component.render(240).find((line) => line.includes("timed-leaf") && /[├└]─/.test(line));
							assert.ok(line, `${source} ${facts.status} must remain visible`);
							assert.equal(line.match(/ · (\d+s)(?: ·|$)/)?.[1], expected[index], `${source} ${facts.status} at ${now}`);
						}
					} finally { fleet.dispose(); }
				}
			} finally { Date.now = originalNow; }
		});
	}
	it("keeps workflow accounting on child rows without zero or overlapping wrapper totals", () => {
		const state = stateForTest();
		const usage = { input: 119_000, output: 200, total: 119_200, window: 118_900 };
		const workflow = {
			asyncId: "accounting", asyncDir: "/tmp/accounting", mode: "workflow" as const,
			status: "running" as const, startedAt: Date.now(),
			steps: [{ agent: "reviewer", workflowKey: "review", status: "running" as const, tokens: usage }],
		};
		state.asyncJobs.set(workflow.asyncId, workflow);
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, theme,
		} } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) }, theme);
			for (const materialized of [false, true]) {
				if (materialized) state.asyncJobs.set("child", {
					asyncId: "child", asyncDir: "/tmp/child", mode: "single", status: "running",
					parentWorkflowRunId: workflow.asyncId, workflowKey: "review",
					steps: [{ agent: "reviewer", status: "running", tokens: usage }],
				});
				for (const totalTokens of [undefined, usage]) {
					state.asyncJobs.set(workflow.asyncId, { ...workflow, totalTokens });
					fleet.refresh();
					const compact = component.render(240).join("\n");
					assert.match(compact, /usage on child rows/);
					assert.doesNotMatch(compact, /0 tokens|238\.4k|window|spent/);
					fleet.handleKey("\x1b[B");
					const expanded = component.render(400).join("\n");
					const wrapper = expanded.split("\n").find((line) => line.includes("workflow · running"))!;
					assert.match(wrapper, /usage on child rows/);
					assert.doesNotMatch(wrapper, /tokens|window|spent/);
					assert.equal(expanded.match(/118\.9k window · 119\.2k spent/g)?.length, 1);
					fleet.handleKey("\x1b");
				}
			}
		} finally { fleet.dispose(); }
	});

	it("preserves unrelated native usage beside workflow child usage in the compact roster", () => {
		const state = stateForTest();
		const childUsage = { input: 119_000, output: 200, total: 119_200, window: 118_900 };
		state.asyncJobs.set("workflow", {
			asyncId: "workflow", asyncDir: "/tmp/workflow", mode: "workflow", status: "running",
			totalTokens: childUsage,
			steps: [{ agent: "reviewer", workflowKey: "review", status: "running", tokens: childUsage }],
		});
		state.asyncJobs.set("child", {
			asyncId: "child", asyncDir: "/tmp/child", mode: "single", status: "running",
			parentWorkflowRunId: "workflow", workflowKey: "review", totalTokens: childUsage,
		});
		state.foregroundControls.set("standalone", {
			runId: "standalone", mode: "single", currentAgent: "worker", startedAt: Date.now(), updatedAt: Date.now(),
			tokens: 42_000, window: 30_000,
		});
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext({ hasUI: true, ui: { setWidget() {}, theme } } as unknown as ExtensionContext);
			const compact = fleet.render(240, theme as unknown as ExtensionContext["ui"]["theme"]).join("\n");
			assert.match(compact, /standalone: ↓ 30\.0k window · 42\.0k spent · workflow usage on child rows/);
			assert.doesNotMatch(compact, /119\.2k|161\.2k|280\.4k|Σ windows/);
		} finally { fleet.dispose(); }
	});

	it("labels concurrent context windows as a sum in the visible compact roster", () => {
		const state = stateForTest();
		for (const id of ["one", "two"]) state.foregroundControls.set(id, {
			runId: id, mode: "single", currentAgent: "worker", startedAt: Date.now(), updatedAt: Date.now(),
			tokens: 120_000, window: 90_000,
		});
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext({ hasUI: true, ui: { setWidget() {}, theme } } as unknown as ExtensionContext);
			assert.match(fleet.render(240, theme as unknown as ExtensionContext["ui"]["theme"]).join("\n"), /180\.0k Σ windows · 240\.0k spent/);
		} finally { fleet.dispose(); }
	});

	it("advances quiet workflow bottlenecks while terminal durations stay frozen", () => {
		const state = stateForTest();
		state.asyncJobs.set("quiet", {
			asyncId: "quiet", asyncDir: "/tmp/quiet", mode: "workflow", status: "running", startedAt: 1_000, updatedAt: 1_083,
			steps: [
				{ index: 0, workflowKey: "live", agent: "worker", status: "running", startedAt: 2_000, durationMs: 0 },
				{ index: 1, workflowKey: "done", agent: "worker", status: "complete", startedAt: 1_000, durationMs: 2_000 },
				{ index: 2, workflowKey: "queued", agent: "worker", status: "pending", startedAt: 1_000 },
				{ index: 3, workflowKey: "unknown", agent: "worker", status: "running" },
			],
		});
		const originalNow = Date.now;
		try {
			for (const now of [415_000, 425_000]) {
				Date.now = () => now;
				const entry = collectFleetStatusEntries(state)[0]!;
				const items = entry.workflowChecklist!.phases.flatMap((phase) => phase.items);
				assert.equal(items.find((item) => item.key === "live")?.durationMs, now - 2_000);
				assert.equal(items.find((item) => item.key === "done")?.durationMs, 2_000);
				assert.equal(items.find((item) => item.key === "queued")?.durationMs, undefined);
				assert.equal(items.find((item) => item.key === "unknown")?.durationMs, undefined);
			}
		} finally { Date.now = originalNow; }
	});
	it("formats elapsed time and token counts like the Claude Code fleet", () => {
		assert.equal(formatFleetElapsed(10_600), "11s");
		assert.equal(formatFleetTokens(999), "↓ 999 tokens");
		assert.equal(formatFleetTokens(13_100), "↓ 13.1k tokens");
		assert.equal(formatFleetTokens(1_250_000), "↓ 1.3M tokens");
		assert.equal(formatFleetTokens(484_000, 129_000), "↓ 129.0k window · 484.0k spent");
	});

	it("renders cached external jobs with an external marker and elapsed time", () => {
		clearExternalRuns();
		registerExternalRun({
			id: "external-review",
			sessionId: "session-current",
			source: "interactive-shell",
			label: "Dependency review",
			state: "running",
			startedAt: Date.now() - 11_000,
			currentAction: "Inspecting package metadata",
		});
		const state = stateForTest();
		state.activeAsyncCapacity = { used: 0, limit: 0 };
		assert.deepEqual(collectFleetStatusEntries(state).map((entry) => ({ key: entry.key, agent: entry.agent, description: entry.description })), [{
			key: "external:external-review",
			agent: "external · Dependency review",
			description: "Inspecting package metadata",
		}]);
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const tui = { requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor };
			const component = widgetFactory!(tui, theme);
			const compact = component.render(80)[0]!;
			assert.match(compact, /1 active job/);
			assert.doesNotMatch(compact, /Async runs|tokens/);
			fleet.handleKey("\x1b[B");
			const expanded = component.render(80).join("\n");
			assert.match(expanded, /external · Dependency review · running/);
			assert.match(expanded, /11s/);
			assert.doesNotMatch(expanded.split("\n").find((line) => line.includes("Dependency review"))!, /tokens/);
		} finally {
			fleet.dispose();
			clearExternalRuns();
		}
	});

	it("warns when compact FleetView cannot inspect external jobs", () => {
		clearExternalRuns();
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message?: unknown) => warnings.push(String(message));
		(globalThis as Record<PropertyKey, unknown>)[Symbol.for(EXTERNAL_RUN_REGISTRY_KEY)] = {
			version: EXTERNAL_RUN_REGISTRY_VERSION + 1,
			runs: new Map(),
		};
		try {
			assert.deepEqual(collectFleetStatusEntries(stateForTest()), []);
			assert.match(warnings[0]!, /Failed to inspect external jobs/);
		} finally {
			console.warn = originalWarn;
			clearExternalRuns();
		}
	});

	it("shows external-job problems once as TUI warnings instead of printing them over an interactive session", () => {
		clearExternalRuns();
		const notices: Array<[string, string]> = [];
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (message?: unknown) => warnings.push(String(message));
		const state = stateForTest();
		state.lastUiContext = { hasUI: true, ui: { notify: (message: string, level: string) => notices.push([message, level]) } } as never;
		try {
			(globalThis as Record<PropertyKey, unknown>)[Symbol.for(EXTERNAL_RUN_REGISTRY_KEY)] = {
				version: EXTERNAL_RUN_REGISTRY_VERSION,
				runs: new Map<string, unknown>([["session-current\0bad", { id: "bad", sessionId: "session-current", source: "tool", label: "Bad", state: "running", startedAt: Number.NaN }]]),
			};
			collectFleetStatusEntries(state);
			(globalThis as Record<PropertyKey, unknown>)[Symbol.for(EXTERNAL_RUN_REGISTRY_KEY)] = "not a registry";
			collectFleetStatusEntries(state);
			collectFleetStatusEntries(state);
			assert.deepEqual(warnings, []);
			assert.deepEqual(notices.map(([, level]) => level), ["warning", "warning"]);
			assert.match(notices[0]![0], /^\[pi-subagents\] Removed Malformed cached external run 'bad': /);
			assert.match(notices[1]![0], /^\[pi-subagents\] Failed to inspect external jobs: Malformed external-run registry/);
			assert.ok(!notices.some(([message]) => message.includes("\0")));
		} finally {
			console.warn = originalWarn;
			clearExternalRuns();
		}
	});

	it("resolves configured FleetView placement with a below-editor fallback", () => {
		assert.equal(resolveFleetViewPlacement(undefined), "belowEditor");
		assert.equal(resolveFleetViewPlacement("belowEditor"), "belowEditor");
		assert.equal(resolveFleetViewPlacement("aboveEditor"), "aboveEditor");
		assert.equal(resolveFleetViewPlacement("side"), "belowEditor");
	});

	it("resolves configured FleetView refresh interval with a 500ms default and 50ms floor", () => {
		assert.equal(resolveFleetViewRefreshMs(undefined), 500);
		assert.equal(resolveFleetViewRefreshMs(150), 150);
		assert.equal(resolveFleetViewRefreshMs(149.6), 150);
		assert.equal(resolveFleetViewRefreshMs(10), 50);
		assert.equal(resolveFleetViewRefreshMs(0), 500);
		assert.equal(resolveFleetViewRefreshMs(-100), 500);
		assert.equal(resolveFleetViewRefreshMs(Number.NaN), 500);
		assert.equal(resolveFleetViewRefreshMs(Number.POSITIVE_INFINITY), 500);
		assert.equal(resolveFleetViewRefreshMs("200"), 500);
	});

	it("pauses FleetView refresh ticks while unfocused and resumes on focus-in", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-1", {
			runId: "run-1",
			mode: "single",
			startedAt: Date.now() - 1_000,
			updatedAt: Date.now(),
			currentAgent: "worker",
			description: "Active task",
			tokens: 100,
		});
		const writes: string[] = [];
		let renders = 0;
		const scheduled: Array<{ fn: () => void; cleared: boolean }> = [];
		const origSetInterval = globalThis.setInterval;
		const origClearInterval = globalThis.clearInterval;
		globalThis.setInterval = ((fn: () => void) => {
			const entry = { fn, cleared: false };
			scheduled.push(entry);
			return entry as unknown as ReturnType<typeof setInterval>;
		}) as typeof setInterval;
		globalThis.clearInterval = ((handle: unknown) => {
			const entry = handle as { cleared?: boolean } | undefined;
			if (entry) entry.cleared = true;
		}) as typeof clearInterval;

		const tui = {
			requestRender: () => { renders++; },
			terminal: { write: (seq: string) => { writes.push(seq); } },
		};
		const inputListeners = new Set<(data: string) => { consume?: boolean; data?: string } | undefined>();
		const ctx = {
			hasUI: true,
			ui: {
				theme,
				getEditorText: () => "",
				onTerminalInput: (fn: (data: string) => { consume?: boolean; data?: string } | undefined) => {
					inputListeners.add(fn);
					return () => { inputListeners.delete(fn); };
				},
				setWidget: (_key: string, factory: ((t: unknown, th: unknown) => unknown) | undefined) => {
					factory?.(tui, theme);
				},
			},
		} as unknown as ExtensionContext;

		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 150 });
		try {
			fleet.setContext(ctx);
			assert.deepEqual(writes, ["\x1b[?1004h"]);
			assert.equal(scheduled.length, 1);
			assert.equal(scheduled[0]!.cleared, false);
			const [listener] = [...inputListeners];
			assert.ok(listener);

			assert.deepEqual(listener("\x1b[O"), { consume: true });
			assert.equal(scheduled[0]!.cleared, true, "focus-out clears the refresh timer");

			const beforeFocusIn = renders;
			assert.deepEqual(listener("\x1b[Iabc"), { data: "abc" });
			assert.equal(scheduled.length, 2, "focus-in restarts the refresh timer");
			assert.equal(scheduled[1]!.cleared, false);
			assert.ok(renders > beforeFocusIn, "focus-in triggers an immediate refresh");

			fleet.dispose();
			assert.equal(scheduled[1]!.cleared, true);
			assert.equal(writes.at(-1), "\x1b[?1004l");
		} finally {
			fleet.dispose();
			globalThis.setInterval = origSetInterval;
			globalThis.clearInterval = origClearInterval;
		}
	});

	it("renders main plus active children below the editor and bounds every line", () => {
		const state = stateForTest();
		state.activeAsyncCapacity = { used: 2, limit: 4 };
		const now = Date.now();
		for (let index = 0; index < 7; index++) {
			state.foregroundControls.set(`run-${index}`, {
				runId: `run-${index}`,
				mode: "single",
				startedAt: now - 11_000 + index,
				updatedAt: now,
				currentAgent: `worker-${index}`,
				description: index === 0 ? "Inspect\nmodule 0" : `Inspect module ${index}`,
				...(index === 0 ? { model: "anthropic/fable-5", thinking: "low" } : {}),
				tokens: index === 0 ? 13_100 : 100,
			});
		}

		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(key: string, content: typeof widgetFactory | undefined, options?: { placement?: string }) {
					assert.equal(key, FLEET_STATUS_WIDGET_KEY);
					if (content) {
						assert.equal(options?.placement, "belowEditor");
						widgetFactory = content;
					}
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			assert.ok(widgetFactory);
			const tui = {
				requestRender() {},
				focusedComponent: Object.create(Editor.prototype) as Editor,
			};
			const component = widgetFactory!(tui, theme);
			const compactLines = component.render(80);
			assert.equal(compactLines.length, 1);
			assert.ok(compactLines[0]!.includes("7 active agents · Async runs 2/4"));
			assert.ok(compactLines[0]!.includes("↓ 13.7k tokens"));
			assert.ok(compactLines[0]!.includes("↓/← to inspect"));
			assert.ok(visibleWidth(compactLines[0]!) <= 80);

			state.activeAsyncCapacity = { used: 0, limit: 0 };
			const unlimitedIdleSummary = component.render(80)[0]!;
			assert.match(unlimitedIdleSummary, /7 active agents/);
			assert.doesNotMatch(unlimitedIdleSummary, /Async runs 0\/∞/);
			state.activeAsyncCapacity = { used: 2, limit: 0 };
			assert.match(component.render(80)[0]!, /Async runs 2\/∞/);
			state.activeAsyncCapacity = { used: 0, limit: 4 };
			assert.match(component.render(80)[0]!, /Async runs 0\/4/);
			state.activeAsyncCapacity = { used: 2, limit: 4 };

			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const expandedLines = component.render(80);
			assert.ok(expandedLines.some((line) => line.includes("> main")));
			assert.ok(expandedLines.some((line) => line.includes("  worker-0")), "unselected agents use blank focus space");
			assert.ok(expandedLines.every((line) => !/[⏺◯]/u.test(line)), "selection avoids terminal-ambiguous circle glyphs");
			assert.ok(expandedLines.some((line) => line.includes("worker-0 (anthropic/fable-5 · thinking low)")));
			assert.ok(expandedLines.some((line) => line.includes("11s · ↓ 13.1k tokens")));
			assert.ok(expandedLines.some((line) => line.includes("↓ 1 more")));
			for (const line of expandedLines) assert.ok(visibleWidth(line) <= 80, `line exceeded width: ${line}`);

			assert.deepEqual(fleet.handleKey("\x1b"), { consume: true });
			assert.equal(component.render(80).length, 1);
			assert.deepEqual(fleet.handleKey("\x1b[D"), { consume: true });
			assert.ok(component.render(80).length > 1, "Left should also expand the roster");
		} finally {
			fleet.dispose();
		}
	});

	it("keeps common FleetView agent identities on distinct theme colors", () => {
		for (const [left, right] of [["scout", "worker"], ["tester", "explorer"], ["debug", "videoReview"]] as const) {
			assert.notEqual(fleetAgentIdentityColor(left), fleetAgentIdentityColor(right));
		}
	});

	it("keeps agent color stable when async display labels differ", () => {
		const state = stateForTest();
		state.asyncJobs.set("labeled-agents", {
			asyncId: "labeled-agents",
			asyncDir: "/tmp/labeled-agents",
			status: "running",
			mode: "parallel",
			startedAt: Date.now() - 1_000,
			updatedAt: Date.now(),
			steps: [
				{ agent: "scout", label: "Find seams", status: "running", index: 0 },
				{ agent: "scout", label: "Audit API", status: "running", index: 1 },
			],
		});
		const colorTheme = {
			fg: (name: string, text: string) => `⟦${name}⟧${text}⟦/⟧`,
			bg: (_name: string, text: string) => text,
			bold: (text: string) => text,
		};
		let widgetFactory: ((tui: unknown, theme: typeof colorTheme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme: colorTheme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, colorTheme);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(160);
			const colorFor = (label: string) => lines.find((line) => line.includes(label))?.match(new RegExp(`⟦(\\w+)⟧${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))?.[1];
			assert.equal(colorFor("Find seams (scout)"), colorFor("Audit API (scout)"));
			assert.equal(colorFor("Find seams (scout)"), fleetAgentIdentityColor("scout"));
		} finally {
			fleet.dispose();
		}
	});

	it("keeps occupied capacity visible without active child rows", () => {
		const state = stateForTest();
		state.activeAsyncCapacity = { used: 1, limit: 2 };
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			assert.ok(widgetFactory);
			assert.deepEqual(widgetFactory!({ requestRender() {} }, theme).render(80), ["  Async runs 1/2 · ↓ 0 tokens · ↓/← to inspect"]);
		} finally {
			fleet.dispose();
		}
	});

	it("keeps one queued agent visible in the compact summary", () => {
		const state = stateForTest();
		state.asyncJobs.set("run-worker", {
			asyncId: "run-worker",
			asyncDir: "/tmp/run-worker",
			status: "queued",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			totalTokens: { input: 40, output: 2, total: 42, window: 30, windowPeak: 35 },
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const lines = widgetFactory!({ requestRender() {} }, theme).render(50);
			assert.equal(lines.length, 1);
			assert.ok(lines[0]!.includes("1 active agent"));
			assert.ok(lines[0]!.includes("↓ 30 window · 42 spent"));
			assert.ok(visibleWidth(lines[0]!) <= 50);
		} finally {
			fleet.dispose();
		}
	});

	it("repaints unchanged running entries but keeps queued-only ticks quiet", () => {
		const refreshCount = (status: "running" | "queued"): number => {
			const state = stateForTest();
			state.asyncJobs.set(`run-${status}`, {
				asyncId: `run-${status}`,
				asyncDir: `/tmp/run-${status}`,
				status,
				mode: "single",
				startedAt: 10,
				updatedAt: 20,
			});
			let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
			let renderRequests = 0;
			const ctx = {
				hasUI: true,
				ui: {
					setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
					onTerminalInput() { return () => {}; },
					getEditorText() { return ""; },
					requestRender() {},
					notify() {},
					theme,
				},
			} as unknown as ExtensionContext;
			const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
			try {
				fleet.setContext(ctx);
				assert.ok(widgetFactory);
				widgetFactory!({ requestRender() { renderRequests++; } }, theme);
				fleet.refresh();
				return renderRequests;
			} finally {
				fleet.dispose();
			}
		};

		assert.equal(refreshCount("running"), 1);
		assert.equal(refreshCount("queued"), 0);
	});

	it("counts project panes in compact status", () => {
		const state = stateForTest();
		const projectRoot = path.join("fixtures", "peer-project");
		const asyncDir = path.join("fixtures", "async-run");
		state.asyncJobs.set("run-view", {
			asyncId: "run-view",
			asyncDir,
			status: "running",
			mode: "single",
			agents: ["worker"],
			startedAt: Date.now() - 12_000,
			updatedAt: Date.now() - 1_000,
		});
		state.herdrProjectPanes = new Map([[projectRoot, {
			projectRoot,
			bindingPath: path.join(projectRoot, ".pi/subagents/project-panes/herdr.json"),
			paneId: "w1:p50",
			openedAt: "2026-01-01T00:00:00.000Z",
			state: "open",
			agentStatus: "needs_attention",
			ownership: "verified",
			safeToClose: false,
			refreshedAt: Date.now() - 2_000,
			summary: "worker needs attention",
		}]]);

		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			const compact = component.render(100)[0]!;
			assert.match(compact, /1 active agent/);
			assert.match(compact, /1 pane \(1 ⚠\)/);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const expanded = component.render(100).join("\n");
			assert.match(expanded, /project panes/);
			assert.match(expanded, /peer-project · w1:p50/);
			assert.match(expanded, /worker needs attention/);
			assert.doesNotMatch(expanded, /views/);
		} finally {
			fleet.dispose();
		}
	});

	it("registers above the editor when configured", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		let placement: string | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: unknown, options?: { placement?: string }) {
					if (content) placement = options?.placement;
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, placement: "aboveEditor" });
		try {
			fleet.setContext(ctx);
			assert.equal(placement, "aboveEditor");
		} finally {
			fleet.dispose();
		}
	});

	it("stops refreshing when the captured extension context becomes stale", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		let stale = false;
		let contextReads = 0;
		let inputUnsubscribes = 0;
		let widgetRemovals = 0;
		const ctx = {
			get hasUI() {
				contextReads++;
				if (stale) {
					throw new Error("This extension ctx is stale after session replacement or reload.");
				}
				return true;
			},
			ui: {
				setWidget(_key: string, content: unknown) {
					if (content === undefined) widgetRemovals++;
				},
				onTerminalInput() { return () => { inputUnsubscribes++; }; },
				getEditorText() { return ""; },
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			stale = true;
			assert.doesNotThrow(() => fleet.refresh());
			assert.equal(inputUnsubscribes, 1);
			assert.equal(widgetRemovals, 1);
			assert.equal((fleet as unknown as { timer?: unknown }).timer, undefined);
			const readsAfterStaleRefresh = contextReads;
			fleet.refresh();
			assert.equal(contextReads, readsAfterStaleRefresh, "later refreshes must not reuse the stale context");
		} finally {
			fleet.dispose();
		}
	});

	it("does not swallow unrelated widget cleanup errors", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: unknown) {
					if (content === undefined) throw new Error("widget cleanup failed");
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		fleet.setContext(ctx);
		assert.throws(() => fleet.dispose(), /widget cleanup failed/);
	});

	it("preserves multiple unrelated UI cleanup errors", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: unknown) {
					if (content === undefined) throw new Error("widget cleanup failed");
				},
				onTerminalInput() {
					return () => { throw new Error("input cleanup failed"); };
				},
				getEditorText() { return ""; },
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		fleet.setContext(ctx);
		assert.throws(
			() => fleet.dispose(),
			(error: unknown) => error instanceof AggregateError
				&& error.errors.map(String).join("\n").includes("input cleanup failed")
				&& error.errors.map(String).join("\n").includes("widget cleanup failed"),
		);
	});

	it("keeps widget ownership through invalidation so an empty refresh removes it", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[]; invalidate(): void }) | undefined;
		let removals = 0;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) {
					if (content) widgetFactory = content;
					else removals++;
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {} }, theme);
			component.invalidate();
			state.foregroundControls.clear();
			fleet.refresh();
			assert.equal(removals, 1);
		} finally {
			fleet.dispose();
		}
	});

	it("removes the dynamic widget while the fleet inspector owns the viewport", () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
		});
		const registrations: string[] = [];
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: unknown) {
					registrations.push(content ? "shown" : "hidden");
				},
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			state.fleetInspectorOpen = true;
			fleet.refresh();
			state.fleetInspectorOpen = false;
			fleet.refresh();
			assert.deepEqual(registrations, ["shown", "hidden", "shown"]);
		} finally {
			fleet.dispose();
		}
	});

	it("renders retained nested terminal siblings under an active owner with bounded leaves", () => {
		const state = stateForTest();
		state.asyncJobs.set("supervisor", {
			asyncId: "supervisor",
			asyncDir: "/tmp/supervisor",
			status: "running",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "supervisor", index: 0, status: "running" }],
			nestedChildren: [0, 1, 2, 3, 4].map((index) => ({
				id: `nested-${index}`,
				parentRunId: "supervisor",
				parentStepIndex: 0,
				depth: 1,
				path: [{ runId: "supervisor", stepIndex: 0 }],
				state: index === 0 ? "complete" as const : "running" as const,
				agent: `leaf-${index}`,
				model: index === 0 ? "provider/gpt-5.6-luna:medium" : "provider/gpt-5.6-luna",
				thinking: "medium",
				startedAt: 10,
				lastUpdate: 20,
				...(index === 4 ? {
					children: [{
						id: "nested-hidden-child",
						parentRunId: "nested-4",
						depth: 2,
						path: [{ runId: "supervisor", stepIndex: 0 }, { runId: "nested-4" }],
						state: "running" as const,
						agent: "hidden-child",
					}],
				} : {}),
			})),
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const tui = { requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor };
			const component = widgetFactory!(tui, theme);
			assert.equal(component.render(120).length, 1, "nested activity should stay compact until navigation activates the roster");
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(120).join("\n");
			assert.match(lines, /supervisor/);
			for (const [index, state] of ["complete", "running", "running", "running"].entries()) {
				const line = lines.split("\n").find((candidate) => candidate.includes(`leaf-${index}`));
				assert.ok(line);
				assert.match(line!, /gpt-5.6-luna/);
				assert.match(line!, /thinking medium/);
				assert.match(line!, new RegExp(state));
			}
			assert.doesNotMatch(lines, /leaf-4.*running/);
			assert.doesNotMatch(lines, /hidden-child/);
			assert.match(lines, /\+2 nested leaves/);
		} finally {
			fleet.dispose();
		}
	});

	it("counts hidden nested leaves across multiple parallel children", () => {
		const state = stateForTest();
		state.asyncJobs.set("supervisor", {
			asyncId: "supervisor",
			asyncDir: "/tmp/supervisor",
			status: "running",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "supervisor", index: 0, status: "running" }],
			nestedChildren: [
				{
					id: "nested-a",
					parentRunId: "supervisor",
					parentStepIndex: 0,
					depth: 1,
					path: [{ runId: "supervisor", stepIndex: 0 }],
					state: "running",
					mode: "parallel",
					steps: [0, 1, 2, 3].map((index) => ({ agent: `child-a-${index}`, index, status: "running" as const })),
				},
				{
					id: "nested-b",
					parentRunId: "supervisor",
					parentStepIndex: 0,
					depth: 1,
					path: [{ runId: "supervisor", stepIndex: 0 }],
					state: "running",
					mode: "parallel",
					steps: [0, 1].map((index) => ({ agent: `child-b-${index}`, index, status: "running" as const })),
				},
			],
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const tui = { requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor };
			const component = widgetFactory!(tui, theme);
			assert.equal(component.render(120).length, 1, "parallel nested activity should stay compact until activated");
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(120).join("\n");
			for (const index of [0, 1, 2, 3]) assert.match(lines, new RegExp(`child-a-${index}`));
			assert.doesNotMatch(lines, /child-b-[01]/);
			assert.match(lines, /\+2 nested leaves/);
		} finally {
			fleet.dispose();
		}
	});

	it("shows only the current sequential chain step while retaining active parallel siblings", () => {
		const state = stateForTest();
		state.asyncJobs.set("sequential", {
			asyncId: "sequential",
			asyncDir: "/tmp/sequential",
			status: "running",
			mode: "chain",
			currentStep: 1,
			startedAt: 50,
			updatedAt: 200,
			steps: [
				{ agent: "scout", index: 0, status: "complete" },
				{ agent: "worker", index: 1, status: "running" },
				{ agent: "reviewer", index: 2, status: "pending" },
			],
		});
		state.asyncJobs.set("parallel-group", {
			asyncId: "parallel-group",
			asyncDir: "/tmp/parallel-group",
			status: "running",
			mode: "chain",
			currentStep: 3,
			activeParallelGroup: true,
			startedAt: 100,
			updatedAt: 200,
			steps: [
				{ agent: "reviewer", index: 3, status: "running" },
				{ agent: "tester", index: 4, status: "pending" },
			],
		});
		assert.deepEqual(collectFleetStatusEntries(state).map((entry) => entry.key), [
			"async:sequential:1",
			"async:parallel-group:3",
			"async:parallel-group:4",
		]);
	});

	it("shows every active foreground parallel child", () => {
		const state = stateForTest();
		state.foregroundControls.set("parallel", {
			runId: "parallel",
			mode: "parallel",
			startedAt: 10,
			updatedAt: 30,
			nestedChildren: [0, 1, 2].map((index) => ({
				id: `nested-${index}`,
				parentRunId: "parallel",
				parentStepIndex: index,
				depth: 1,
				path: [{ runId: "parallel", stepIndex: index }],
				state: "running" as const,
				agent: `nested-${index}`,
			})),
			activeChildren: new Map([
				[0, { index: 0, agent: "reviewer", description: "Review correctness", sessionName: "reviewer: Check the retry path", startedAt: 11, updatedAt: 21, tokens: 100 }],
				[1, { index: 1, agent: "reviewer", description: "Review quality", startedAt: 12, updatedAt: 22, tokens: 200 }],
				[2, { index: 2, agent: "reviewer", description: "Review tests", startedAt: 13, updatedAt: 23, tokens: 300 }],
			]),
		});

		const entries = collectFleetStatusEntries(state);
		assert.deepEqual(entries.map((entry) => entry.key), [
			"foreground-active:parallel:0",
			"foreground-active:parallel:1",
			"foreground-active:parallel:2",
		]);
		assert.deepEqual(entries.map((entry) => entry.description), ["Review correctness", "Review quality", "Review tests"]);
		assert.deepEqual(entries.map((entry) => entry.task), ["Check the retry path", undefined, undefined]);
		assert.deepEqual(entries.map((entry) => entry.nestedChildren?.map((child) => child.id)), [["nested-0"], ["nested-1"], ["nested-2"]]);
		assert.deepEqual(collectFleetSnapshot(state).items.map((item) => item.key), entries.map((entry) => entry.key));
	});

	it("labels workflow-owned foreground children", () => {
		const state = stateForTest();
		state.foregroundControls.set("child-1", {
			runId: "child-1",
			parentWorkflowRunId: "workflow-1",
			workflowKey: "review",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			activeChildren: new Map([[0, { index: 0, agent: "reviewer", description: "Review the change", startedAt: 10, updatedAt: 20 }]]),
		});

		assert.deepEqual(collectFleetStatusEntries(state).map((entry) => ({ agent: entry.agent, description: entry.description })), [{
			agent: "reviewer",
			description: "workflow child: workflow-1 (review) · Review the change",
		}]);
	});

	it("renders a workflow-owned foreground child under its workflow parent", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-1", {
			asyncId: "workflow-1",
			asyncDir: "/tmp/workflow-1",
			status: "running",
			mode: "workflow",
			startedAt: 10,
			updatedAt: 20,
			nestedChildren: [{
				id: "owner-nested",
				parentRunId: "workflow-1",
				depth: 1,
				path: [{ runId: "workflow-1" }],
				state: "running",
				agent: "owner-nested",
			}],
		});
		state.foregroundControls.set("child-1", {
			runId: "child-1",
			parentWorkflowRunId: "workflow-1",
			workflowKey: "review",
			mode: "single",
			startedAt: 11,
			updatedAt: 20,
			activeChildren: new Map([[0, { index: 0, agent: "reviewer", startedAt: 11, updatedAt: 20 }]]),
			nestedChildren: [{
				id: "nested-review",
				parentRunId: "child-1",
				parentStepIndex: 0,
				depth: 1,
				path: [{ runId: "child-1", stepIndex: 0 }],
				state: "running",
				agent: "nested-reviewer",
			}],
		});
		state.foregroundControls.set("child-2", {
			runId: "child-2",
			parentWorkflowRunId: "workflow-1",
			workflowKey: "test",
			mode: "single",
			startedAt: 12,
			updatedAt: 20,
			activeChildren: new Map([[0, { index: 0, agent: "tester", startedAt: 12, updatedAt: 20 }]]),
			nestedChildren: [{
				id: "nested-test",
				parentRunId: "child-2",
				parentStepIndex: 0,
				depth: 1,
				path: [{ runId: "child-2", stepIndex: 0 }],
				state: "running",
				agent: "nested-tester",
			}],
		});
		const entries = collectFleetStatusEntries(state);
		assert.deepEqual(entries.map((entry) => [entry.key, entry.parentKey]), [
			["async:workflow-1", undefined],
			["foreground-active:child-1:0", "async:workflow-1"],
			["foreground-active:child-2:0", "async:workflow-1"],
		]);

		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			const compact = component.render(120);
			assert.match(compact[0]!, /2 active agents/, "workflow wrappers must not be counted as leaf agents");
			assert.doesNotMatch(compact[0]!, /3 active agents/);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(120);
			const workflowIndex = lines.findIndex((line) => line.includes("workflow · running"));
			const childIndex = lines.findIndex((line) => line.includes("reviewer · running"));
			const nestedIndex = lines.findIndex((line) => line.includes("nested-reviewer"));
			const secondChildIndex = lines.findIndex((line) => line.includes("tester · running"));
			const secondNestedIndex = lines.findIndex((line) => line.includes("nested-tester"));
			const ownerNestedIndex = lines.findIndex((line) => line.includes("owner-nested"));
			assert.ok(workflowIndex >= 0 && childIndex > workflowIndex && nestedIndex > childIndex);
			assert.ok(secondChildIndex > nestedIndex && secondNestedIndex > secondChildIndex && ownerNestedIndex > secondNestedIndex);
			assert.match(lines[childIndex]!, /├─.*reviewer/);
			assert.match(lines[nestedIndex]!, /├─.*nested-reviewer/);
			assert.match(lines[secondNestedIndex]!, /├─.*nested-tester/);
			assert.match(lines[ownerNestedIndex]!, /└─.*owner-nested/);
		} finally {
			fleet.dispose();
		}
	});

	it("attaches active async workflow children and removes matching shell rows", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-1", {
			asyncId: "workflow-1",
			asyncDir: "/tmp/workflow-1",
			status: "running",
			mode: "workflow",
			startedAt: 10,
			updatedAt: 20,
			steps: [
				{ agent: "reviewer", workflowKey: "review", runId: "child-review", status: "running" },
				{ agent: "worker", workflowKey: "worker", runId: "child-worker", status: "running" },
			],
		});
		state.asyncJobs.set("child-review", {
			asyncId: "child-review",
			asyncDir: "/tmp/child-review",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "workflow-1",
			workflowKey: "review",
			startedAt: 11,
			updatedAt: 20,
			steps: [{ agent: "reviewer", status: "running" }],
		});

		const entries = collectFleetStatusEntries(state);
		const workflow = entries.find((entry) => entry.key === "async:workflow-1");
		const child = entries.find((entry) => entry.key === "async:child-review:0");
		assert.equal(child?.parentKey, "async:workflow-1");
		assert.deepEqual(workflow?.workflowRows?.map((row) => row.name), ["worker (worker)"]);
	});

	it("preserves sibling shell rows when a materialized child has nested step identities", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-1", {
			asyncId: "workflow-1",
			asyncDir: "/tmp/workflow-1",
			status: "running",
			mode: "workflow",
			startedAt: 10,
			updatedAt: 20,
			steps: [
				{ agent: "reviewer", workflowKey: "a", status: "running" },
				{ agent: "worker", workflowKey: "b", status: "running" },
			],
		});
		state.asyncJobs.set("child-a", {
			asyncId: "child-a",
			asyncDir: "/tmp/child-a",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "workflow-1",
			workflowKey: "a",
			startedAt: 11,
			updatedAt: 20,
			steps: [{ agent: "nested", workflowKey: "b", status: "running" }],
		});

		const entries = collectFleetStatusEntries(state);
		const workflow = entries.find((entry) => entry.key === "async:workflow-1");
		const child = entries.find((entry) => entry.key === "async:child-a:0");
		assert.equal(child?.parentKey, "async:workflow-1");
		assert.deepEqual(workflow?.workflowRows?.map((row) => row.name), ["b (worker)"]);
	});

	it("keeps async workflow children top-level when the parent is missing or terminal", () => {
		const state = stateForTest();
		state.asyncJobs.set("missing-child", {
			asyncId: "missing-child",
			asyncDir: "/tmp/missing-child",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "missing-parent",
			workflowKey: "missing",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "reviewer", status: "running" }],
		});
		state.asyncJobs.set("terminal-child", {
			asyncId: "terminal-child",
			asyncDir: "/tmp/terminal-child",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "terminal-parent",
			workflowKey: "terminal",
			startedAt: 11,
			updatedAt: 20,
			steps: [{ agent: "worker", status: "running" }],
		});
		state.asyncJobs.set("terminal-parent", {
			asyncId: "terminal-parent",
			asyncDir: "/tmp/terminal-parent",
			status: "complete",
			mode: "workflow",
			startedAt: 12,
			updatedAt: 20,
		});

		const entries = collectFleetStatusEntries(state);
		assert.deepEqual(entries.map((entry) => [entry.key, entry.parentKey]), [
			["async:missing-child:0", undefined],
			["async:terminal-child:0", undefined],
		]);
	});

	it("attaches an async child to the workflow run that lists it after a reload", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-after-reload", {
			asyncId: "workflow-after-reload",
			asyncDir: "/tmp/workflow-after-reload",
			status: "running",
			mode: "workflow",
			startedAt: 21,
			updatedAt: 30,
			workflowChildren: {
				version: 1,
				parentToolCallId: "call-1",
				workflowRunId: "workflow-after-reload",
				inventoryComplete: false,
				workflowState: "running",
				children: [{ childId: "review", runId: "child-review", agent: "reviewer" }],
			},
			steps: [{ agent: "reviewer", workflowKey: "review", runId: "child-review", status: "running" }],
		});
		state.asyncJobs.set("child-review", {
			asyncId: "child-review",
			asyncDir: "/tmp/child-review",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "workflow-before-reload",
			workflowKey: "review",
			startedAt: 11,
			updatedAt: 30,
			steps: [{ agent: "reviewer", status: "running" }],
		});

		const entries = collectFleetStatusEntries(state);
		assert.deepEqual(entries.map((entry) => [entry.key, entry.parentKey]), [
			["async:child-review:0", "async:workflow-after-reload"],
			["async:workflow-after-reload", undefined],
		]);
	});

	it("finds the owning run when the runs between two reloads are no longer restored", () => {
		const state = stateForTest();
		// Only the newest run survives a restart of the session; the stopped runs between the two reloads are gone.
		state.asyncJobs.set("workflow-third", {
			asyncId: "workflow-third",
			asyncDir: "/tmp/workflow-third",
			status: "running",
			mode: "workflow",
			startedAt: 31,
			updatedAt: 40,
			workflow: { reusedFrom: "workflow-second" },
			workflowChildren: {
				version: 1,
				parentToolCallId: "call-1",
				workflowRunId: "workflow-third",
				inventoryComplete: false,
				workflowState: "running",
				children: [{ childId: "review", runId: "child-review", agent: "reviewer" }],
			},
			steps: [{ agent: "reviewer", workflowKey: "review", runId: "child-review", status: "running" }],
		});
		state.asyncJobs.set("child-review", {
			asyncId: "child-review",
			asyncDir: "/tmp/child-review",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "workflow-first",
			workflowKey: "review",
			startedAt: 11,
			updatedAt: 40,
			steps: [{ agent: "reviewer", status: "running" }],
		});

		const entries = collectFleetStatusEntries(state);
		assert.deepEqual(entries.map((entry) => [entry.key, entry.parentKey]), [
			["async:child-review:0", "async:workflow-third"],
			["async:workflow-third", undefined],
		]);
	});

	it("leaves an old child top-level when the resumed run did not reuse it", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-after-reload", {
			asyncId: "workflow-after-reload",
			asyncDir: "/tmp/workflow-after-reload",
			status: "running",
			mode: "workflow",
			startedAt: 21,
			updatedAt: 30,
			workflow: { reusedFrom: "workflow-before-reload" },
			workflowChildren: {
				version: 1,
				parentToolCallId: "call-1",
				workflowRunId: "workflow-after-reload",
				inventoryComplete: false,
				workflowState: "running",
				children: [{ childId: "review", runId: "child-review-again", agent: "reviewer" }],
			},
			steps: [{ agent: "reviewer", workflowKey: "review", runId: "child-review-again", status: "running" }],
		});
		state.asyncJobs.set("child-review-again", {
			asyncId: "child-review-again",
			asyncDir: "/tmp/child-review-again",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "workflow-after-reload",
			workflowKey: "review",
			startedAt: 22,
			updatedAt: 30,
			steps: [{ agent: "reviewer", status: "running" }],
		});
		state.asyncJobs.set("child-review", {
			asyncId: "child-review",
			asyncDir: "/tmp/child-review",
			status: "running",
			mode: "single",
			parentWorkflowRunId: "workflow-before-reload",
			workflowKey: "review",
			startedAt: 11,
			updatedAt: 30,
			steps: [{ agent: "reviewer", status: "running" }],
		});

		const entries = collectFleetStatusEntries(state);
		assert.deepEqual(entries.map((entry) => [entry.key, entry.parentKey]), [
			["async:child-review:0", undefined],
			["async:workflow-after-reload", undefined],
			["async:child-review-again:0", "async:workflow-after-reload"],
		]);
	});

	it("keeps workflow shell rows when no materialized child is present", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-1", {
			asyncId: "workflow-1",
			asyncDir: "/tmp/workflow-1",
			status: "running",
			mode: "workflow",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "reviewer", workflowKey: "review", runId: "child-review", status: "running" }],
		});

		const workflow = collectFleetStatusEntries(state).find((entry) => entry.key === "async:workflow-1");
		assert.deepEqual(workflow?.workflowRows?.map((row) => row.name), ["review (reviewer)"]);
	});

	it("keeps advisory preflight declarations out of Fleet runtime rows and counts", () => {
		const state = stateForTest();
		state.asyncJobs.set("workflow-preflight", {
			asyncId: "workflow-preflight",
			asyncDir: "/tmp/workflow-preflight",
			status: "running",
			mode: "workflow",
			startedAt: 10,
			updatedAt: 20,
			preflight: { version: 1, coverage: "partial", lanes: [{ key: "pr14", mode: "review" }] },
			steps: [{ agent: "reviewer", workflowKey: "pr14-quality", status: "running" }],
		});

		const workflow = collectFleetStatusEntries(state).find((entry) => entry.key === "async:workflow-preflight");
		assert.deepEqual(workflow?.workflowRows?.map((row) => [row.name, row.state]), [["pr14-quality (reviewer)", "running"]]);
		assert.deepEqual(
			workflow?.workflowChecklist && { total: workflow.workflowChecklist.total, running: workflow.workflowChecklist.running, queued: workflow.workflowChecklist.queued },
			{ total: 1, running: 1, queued: 0 },
		);
	});

	it("renders bounded workflow progress rows under the workflow parent", () => {
		const state = stateForTest();
		const workflowJob = {
			asyncId: "workflow-1",
			asyncDir: "/tmp/workflow-1",
			sessionId: "session-current",
			status: "running" as const,
			mode: "workflow" as const,
			startedAt: 10,
			updatedAt: 20,
			steps: [
				{ agent: "scout", workflowKey: "scan", phase: "Plan", label: "Find seams", status: "complete" as const, index: 0, context: "fresh" as const, model: "openai-codex/gpt-5.6-luna", thinking: "max", tokens: { input: 10, output: 5, total: 15 } },
				{ agent: "reviewer", workflowKey: "review", phase: "Review", status: "running" as const, index: 1, context: "fork" as const, currentTool: "grep", tokens: { input: 20, output: 5, total: 25 } },
				{ agent: "tester", workflowKey: "test", phase: "Verify", status: "pending" as const, index: 2 },
			],
		};
		state.asyncJobs.set("workflow-1", workflowJob);
		state.fleetJobs!.set("workflow-1", workflowJob);

		assert.deepEqual(collectFleetStatusEntries(state).map((entry) => entry.key), ["async:workflow-1"]);
		assert.deepEqual(collectFleetSnapshot(state).items.map((item) => item.key), ["async:workflow-1"]);

		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, maxAgentRows: 8 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(140).join("\n");
			assert.match(lines, /workflow · running/);
			assert.match(lines, /Plan: scan · Find seams \(scout\) \[fresh\] \(openai-codex\/gpt-5\.6-luna · thinking max\) · complete/);
			assert.match(lines, /Review: review \(reviewer\) \[fork\] · running · tool grep/);
			assert.match(lines, /Verify: test \(tester\) · pending/);
		} finally {
			fleet.dispose();
		}
	});

	it("renders host CI and gate rows as typed workflow monitors", () => {
		const state = stateForTest();
		const workflowJob = {
			asyncId: "workflow-host",
			asyncDir: "/tmp/workflow-host",
			sessionId: "session-current",
			status: "running" as const,
			mode: "workflow" as const,
			startedAt: 10,
			updatedAt: 20,
			hostSteps: [
				{
					version: 1 as const,
					kind: "host-step" as const,
					monitorKind: "ci" as const,
					id: "ci-check",
					label: "CI checks",
					provider: "github-ci",
					state: "running" as const,
					target: "PR #1614",
					updatedAt: 20,
				},
				{
					version: 1 as const,
					kind: "host-step" as const,
					monitorKind: "gate" as const,
					id: "gate-check",
					label: "Review gate",
					provider: "greptile",
					state: "done" as const,
					verdict: "inconclusive" as const,
					reasonCode: "stale-head",
					freshness: { expectedRef: "old", observedRef: "new", stale: true },
					reportPath: "/tmp/reports/gate.json",
					updatedAt: 20,
				},
			],
		};
		state.asyncJobs.set(workflowJob.asyncId, workflowJob);
		state.fleetJobs!.set(workflowJob.asyncId, workflowJob);

		const workflow = collectFleetStatusEntries(state).find((entry) => entry.key === "async:workflow-host");
		assert.deepEqual(workflow?.workflowRows?.map((row) => ({ kind: row.kind, state: row.state })), [
			{ kind: "ci", state: "running" },
			{ kind: "gate", state: "done" },
		]);

		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000, maxAgentRows: 8 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(160).join("\n");
			assert.match(lines, /ci: CI checks · running · .*provider:github-ci.*PR #1614/);
			assert.match(lines, /gate: Review gate · inconclusive · .*provider:greptile.*stale.*out:gate.json/);
			assert.doesNotMatch(lines, /agent: CI checks/);
		} finally {
			fleet.dispose();
		}
	});

	it("renders recursive nested runs and steps within the existing row budget", () => {
		const state = stateForTest();
		state.asyncJobs.set("supervisor", {
			asyncId: "supervisor",
			asyncDir: "/tmp/supervisor",
			status: "running",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "supervisor", index: 0, status: "running" }],
			nestedChildren: [{
				id: "level-one",
				parentRunId: "supervisor",
				parentStepIndex: 0,
				depth: 1,
				path: [{ runId: "supervisor", stepIndex: 0 }],
				state: "running",
				agent: "level-one",
				children: [{
					id: "level-two",
					parentRunId: "level-one",
					depth: 2,
					path: [{ runId: "supervisor", stepIndex: 0 }, { runId: "level-one" }],
					state: "running",
					mode: "parallel",
					steps: [{
						agent: "level-two",
						status: "running",
						children: [0, 1, 2, 3].map((index) => ({
							id: `leaf-${index}`,
							parentRunId: "level-two",
							depth: 3,
							path: [{ runId: "level-two" }],
							state: "running" as const,
							agent: `leaf-${index}`,
						})),
					}],
				}],
			}],
		});
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, theme);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(140).join("\n");
			assert.match(lines, /level-one/);
			assert.match(lines, /level-two/);
			assert.match(lines, /leaf-0/);
			assert.match(lines, /leaf-1/);
			assert.doesNotMatch(lines, /leaf-[23]/);
			assert.match(lines, /\+2 nested leaves/);
		} finally {
			fleet.dispose();
		}
	});

	it("uses the same item keys as the full inspector", () => {
		const state = stateForTest();
		state.foregroundControls.set("foreground", {
			runId: "foreground",
			mode: "single",
			startedAt: 10,
			updatedAt: 20,
			currentAgent: "worker",
			currentIndex: 2,
		});
		const asyncJob = {
			asyncId: "background",
			asyncDir: "/tmp/background",
			sessionId: "session-current",
			status: "running" as const,
			mode: "single" as const,
			startedAt: 10,
			updatedAt: 20,
			steps: [{ agent: "reviewer", index: 0, status: "running" as const }],
		};
		state.asyncJobs.set(asyncJob.asyncId, asyncJob);
		state.fleetJobs!.set(asyncJob.asyncId, asyncJob);

		const statusKeys = collectFleetStatusEntries(state).map((entry) => entry.key).sort();
		const inspectorKeys = collectFleetSnapshot(state).items.map((item) => item.key).sort();
		assert.deepEqual(statusKeys, inspectorKeys);
	});

	it("shows each async child's task on its row with per-child token totals", () => {
		const state = stateForTest();
		state.asyncJobs.set("async-run", {
			asyncId: "async-run",
			asyncDir: "/tmp/async-run",
			status: "running",
			mode: "parallel",
			description: "Review the authentication changes",
			startedAt: 100,
			updatedAt: 200,
			steps: [
				{ agent: "reviewer", index: 0, status: "running", description: "[prompt redacted]", sessionName: "reviewer: Review only authentication", startedAt: 120, model: "openai/gpt-5", thinking: "medium", tokens: { input: 4_000, output: 200, total: 4_200 } },
				{ agent: "worker", index: 1, status: "running", description: "[prompt redacted]", sessionName: "worker: Implement only billing", startedAt: 121, tokens: { input: 100, output: 20, total: 120 } },
			],
		});
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { if (content) widgetFactory = content; },
				onTerminalInput() { return () => {}; },
				getEditorText() { return ""; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		try {
			fleet.setContext(ctx);
			const tui = { requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor };
			const component = widgetFactory!(tui, theme);
			assert.deepEqual(fleet.handleKey("\x1b[B"), { consume: true });
			const lines = component.render(180);
			assert.ok(lines.some((line) => line.includes("reviewer (openai/gpt-5 · thinking medium) · running · Review only authentication") && line.includes("↓ 4.2k tokens")));
			assert.ok(lines.some((line) => line.includes("worker · running · Implement only billing")));
			assert.ok(lines.every((line) => !line.includes("Review the authentication changes") && !line.includes("prompt redacted")));
			const narrow = component.render(70).find((line) => line.includes("reviewer"))!;
			assert.ok(visibleWidth(narrow) <= 70 && narrow.includes("↓ 4.2k tokens"), narrow);
		} finally {
			fleet.dispose();
		}
	});

	it("only captures navigation at an empty editor and opens the selected child", async () => {
		const state = stateForTest();
		state.foregroundControls.set("run-worker", {
			runId: "run-worker",
			mode: "single",
			startedAt: Date.now() - 1_000,
			updatedAt: Date.now(),
			currentAgent: "worker",
			description: "Implement FleetView",
		});
		let editorText = "draft";
		let inputHandler: ((data: string) => { consume?: boolean } | undefined) | undefined;
		let widgetFactory: ((tui: unknown, theme: typeof theme) => { render(width: number): string[] }) | undefined;
		const opened: string[] = [];
		let closeInspector: (() => void) | undefined;
		const ctx = {
			hasUI: true,
			ui: {
				setWidget(_key: string, content: typeof widgetFactory | undefined) { widgetFactory = content; },
				onTerminalInput(handler: typeof inputHandler) { inputHandler = handler; return () => { inputHandler = undefined; }; },
				getEditorText() { return editorText; },
				requestRender() {},
				notify() {},
				theme,
			},
		} as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, (key) => {
			opened.push(key);
			return new Promise<void>((resolve) => { closeInspector = resolve; });
		}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			assert.ok(inputHandler);
			assert.ok(widgetFactory);
			const tui = { requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor };
			const component = widgetFactory!(tui, theme);

			assert.equal(inputHandler!("\x1b[B"), undefined, "non-empty editor should retain Down");
			editorText = "";
			tui.focusedComponent = {
				render() { return []; },
				invalidate() {},
				handleInput() {},
			} as unknown as Editor;
			assert.equal(inputHandler!("\x1b[B"), undefined, "non-editor focus should retain Down");

			const crossModuleCustomEditor = {
				render() { return []; },
				invalidate() {},
				handleInput() {},
				getText() { return ""; },
				setText() {},
			} satisfies EditorComponent;
			assert.equal(crossModuleCustomEditor instanceof Editor, false, "regression setup must cross the instanceof boundary");
			tui.focusedComponent = crossModuleCustomEditor as unknown as Editor;
			assert.equal(inputHandler!("j"), undefined, "inactive FleetView should retain printable navigation keys");
			assert.equal(inputHandler!("k"), undefined, "inactive FleetView should retain printable navigation keys");
			assert.equal(component.render(100).length, 1, "inactive FleetView should stay compact");
			assert.deepEqual(inputHandler!("\x1b[B"), { consume: true }, "custom editors should activate FleetView across jiti boundaries");
			assert.ok(component.render(100).length > 1, "keyboard activation should expand the roster");
			assert.deepEqual(inputHandler!("j"), { consume: true }, "active FleetView should navigate down with j");
			assert.ok(component.render(100).some((line) => line.includes("> worker")));
			assert.deepEqual(inputHandler!("k"), { consume: true }, "active FleetView should navigate up with k");
			assert.ok(component.render(100).some((line) => line.includes("> main")));

			tui.focusedComponent = Object.create(Editor.prototype) as Editor;
			assert.deepEqual(inputHandler!("\x1b[B"), { consume: true });
			assert.ok(component.render(100).some((line) => line.includes("> worker")));
			assert.deepEqual(inputHandler!("\r"), { consume: true });
			await Promise.resolve();
			assert.deepEqual(opened, ["foreground-active:run-worker:0"]);
			assert.equal(widgetFactory, undefined, "the widget should unregister while the inspector owns the viewport");

			closeInspector!();
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.ok(widgetFactory, "closing should restore the FleetView widget");
			assert.notEqual(widgetFactory, component, "restoration should install a new component factory");
			const restoredComponent = widgetFactory!(tui, theme);
			assert.ok(restoredComponent.render(100).some((line) => line.includes("> worker")), "closing should restore the prior selected roster row");
			assert.deepEqual(inputHandler!("\x1b"), { consume: true });
			assert.equal(restoredComponent.render(100).length, 1, "Escape should return to the compact summary");
		} finally {
			fleet.dispose();
		}
	});

	it("colors a running nested row by the thinking level of the child it stands for", () => {
		const state = stateForTest();
		state.asyncJobs.set("owner", {
			asyncId: "owner", asyncDir: "/tmp/owner", status: "running", startedAt: Date.now(), mode: "single",
			steps: [{ index: 0, agent: "owner", status: "running" }],
			nestedChildren: [
				{ id: "leaf-run", parentRunId: "owner", parentStepIndex: 0, depth: 1, path: [{ runId: "owner", stepIndex: 0 }], state: "running", agent: "leaf-agent", thinking: "max" },
				{ id: "fanout", parentRunId: "owner", parentStepIndex: 0, depth: 1, path: [{ runId: "owner", stepIndex: 0 }], state: "running", mode: "parallel", steps: [{ agent: "step-agent", status: "running", thinking: "medium" }] },
			],
		});
		let widgetFactory: ((tui: unknown, theme: typeof toneTheme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; },
			requestRender() {}, notify() {}, theme: toneTheme,
		} } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, toneTheme);
			fleet.handleKey("\x1b[B");
			const lines = component.render(240);
			const glyphTone = (label: string) => lines.find((line) => line.includes(label) && /[├└]─/.test(line))?.match(/⟦([^⟧]+)⟧●⟦\/⟧/)?.[1];
			assert.equal(glyphTone("leaf-agent"), "thinking:max");
			assert.equal(glyphTone("step-agent"), "thinking:medium");
		} finally {
			fleet.dispose();
		}
	});

	it("colors a running workflow child row and its state word by the child's thinking level", () => {
		const state = stateForTest();
		state.asyncJobs.set("wf", {
			asyncId: "wf", asyncDir: "/tmp/wf", status: "running", startedAt: Date.now(), mode: "workflow",
			steps: [
				{ index: 0, agent: "wf-writer", status: "running", thinking: "xhigh" },
				{ index: 1, agent: "wf-scout", status: "running" },
			],
		});
		let widgetFactory: ((tui: unknown, theme: typeof toneTheme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; },
			requestRender() {}, notify() {}, theme: toneTheme,
		} } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, toneTheme);
			fleet.handleKey("\x1b[B");
			const lines = component.render(240);
			const row = (label: string) => lines.find((line) => line.includes(label) && /[\u251c\u2514]\u2500/.test(line)) ?? "";
			assert.match(row("wf-writer"), /\u27e6thinking:xhigh\u27e7\u25cf\u27e6\/\u27e7/);
			assert.match(row("wf-writer"), /\u27e6thinking:xhigh\u27e7running\u27e6\/\u27e7/);
			assert.match(row("wf-scout"), /\u27e6accent\u27e7\u25cf\u27e6\/\u27e7/);
		} finally {
			fleet.dispose();
		}
	});

	it("colors a running workflow phase row by the main session's thinking level", () => {
		setMainThinkingLevelSource(() => "high");
		const state = stateForTest();
		state.asyncJobs.set("wf-phase", {
			asyncId: "wf-phase", asyncDir: "/tmp/wf-phase", status: "running", startedAt: Date.now(), mode: "workflow",
			workflowGraph: {
				runId: "wf-phase", mode: "workflow",
				phases: [{ title: "build-phase", nodeIds: ["a", "b"] }],
				nodes: [
					{ id: "a", kind: "agent", agent: "phase-a", label: "a", status: "running", flatIndex: 0 },
					{ id: "b", kind: "agent", agent: "phase-b", label: "b", status: "running", flatIndex: 1 },
				],
			},
			steps: [
				{ index: 0, agent: "phase-a", status: "running", workflowKey: "a" },
				{ index: 1, agent: "phase-b", status: "running", workflowKey: "b" },
			],
		});
		let widgetFactory: ((tui: unknown, theme: typeof toneTheme) => { render(width: number): string[] }) | undefined;
		const ctx = { hasUI: true, ui: {
			setWidget(_key: string, content: typeof widgetFactory) { if (content) widgetFactory = content; },
			onTerminalInput() { return () => {}; }, getEditorText() { return ""; },
			requestRender() {}, notify() {}, theme: toneTheme,
		} } as unknown as ExtensionContext;
		const fleet = new SubagentFleetStatus(state, () => {}, { refreshMs: 60_000 });
		try {
			fleet.setContext(ctx);
			const component = widgetFactory!({ requestRender() {}, focusedComponent: Object.create(Editor.prototype) as Editor }, toneTheme);
			fleet.handleKey("\x1b[B");
			const phaseRow = component.render(240).find((line) => line.includes("build-phase")) ?? "";
			assert.match(phaseRow, /\u27e6thinking:high\u27e7\u25cf\u27e6\/\u27e7/);
		} finally {
			fleet.dispose();
			setMainThinkingLevelSource(() => undefined);
		}
	});
});
