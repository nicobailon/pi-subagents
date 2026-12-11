import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { renderWidget } from "../../src/tui/render.ts";
import type { AsyncJobState, AsyncWidgetLayout } from "../../src/shared/types.ts";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const click = { type: "click", button: "left", y: 0, shift: false, alt: false, ctrl: false };
type Widget = { render(width: number): string[]; handleMouse(event: typeof click): { handled: boolean } | undefined };
type WidgetFactory = (tui: { requestRender(): void }, widgetTheme: typeof theme) => Widget;

const agents = ["scout", "reviewer", "worker", "tester"];
const jobs: AsyncJobState[] = agents.map((agent) => ({
	asyncId: `run-${agent}`, asyncDir: `/tmp/run-${agent}`, status: "running", mode: "single", agents: [agent], currentTool: "read",
}));

function detailRows(lines: string[]): string[] {
	return lines.filter((line) => line.endsWith("⎿  read"));
}

// Each mount resets the layout session that widgets share, so finish one widget before mounting the next.
function mountWidget(layout: AsyncWidgetLayout, initiallyCollapsed = false, shown: AsyncJobState[] = jobs) {
	let widget: Widget | undefined;
	let expanded = false;
	const ctx = {
		hasUI: true, mode: "tui",
		ui: {
			getToolsExpanded: () => expanded,
			setWidget: (_key: string, factory: WidgetFactory | undefined) => { widget = factory?.({ requestRender() {} }, theme); },
		},
	};
	// SAFETY: the TUI path only reads hasUI, mode, and the supplied widget/expansion methods.
	const tuiContext = ctx as never;
	renderWidget(tuiContext, []);
	renderWidget(tuiContext, shown, initiallyCollapsed, layout);
	return {
		lines: () => widget!.render(120).map((line) => line.trimEnd()),
		show: (shown: AsyncJobState[]) => renderWidget(tuiContext, shown, initiallyCollapsed, layout),
		click: () => assert.deepEqual(widget!.handleMouse(click), { handled: true }),
		setExpanded: (value: boolean) => { expanded = value; },
	};
}

describe("async widget layout", () => {
	const now = Date.now;
	let rows: PropertyDescriptor | undefined;
	beforeEach(() => {
		rows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		Object.defineProperty(process.stdout, "rows", { configurable: true, value: 60 });
		// A fixed clock keeps the spinner frame equal across the renders a test compares.
		Date.now = () => 2_000;
	});
	afterEach(() => {
		Date.now = now;
		if (rows) Object.defineProperty(process.stdout, "rows", rows);
		else Reflect.deleteProperty(process.stdout, "rows");
	});

	it("renders a header plus one line per run at a height where the adaptive layout shows detail rows", () => {
		const adaptive = mountWidget("adaptive").lines();
		assert.match(adaptive[0]!, /^ \S Async agents · background$/);
		assert.equal(detailRows(adaptive).length, jobs.length, adaptive.join("\n"));

		const lines = mountWidget("rows").lines();
		assert.equal(lines.length, 1 + jobs.length, lines.join("\n"));
		assert.match(lines[0]!, /^ \S Async agents · 4 agents running$/);
		for (const [index, agent] of agents.entries()) assert.match(lines[index + 1]!, new RegExp(`^ {3}\\S ${agent} · running · read$`));
	});

	it("folds to the count line on a header click or when configured folded, in both layouts", () => {
		for (const layout of ["adaptive", "rows"] as const) {
			const widget = mountWidget(layout);
			const unfolded = widget.lines();
			widget.click();
			const folded = widget.lines();
			assert.equal(folded.length, 1, `${layout}: ${folded.join("\n")}`);
			// The fold line appends the running round's elapsed time, starting at 0s for a fresh mount.
			assert.match(folded[0]!, /^ \S subagents \(4 agents running 0s\)$/);
			widget.click();
			assert.deepEqual(widget.lines(), unfolded, `${layout}: a second click restores the layout`);

			const configured = mountWidget(layout, true);
			assert.deepEqual(configured.lines(), folded, `${layout}: a configured widget starts folded`);
			configured.click();
			assert.deepEqual(configured.lines(), unfolded, `${layout}: a click unfolds a configured widget`);
		}
	});

	describe("the folded line reports what the unfolded header reports", () => {
		const single = (asyncId: string, status: AsyncJobState["status"] = "running"): AsyncJobState => ({ ...jobs[0]!, asyncId, asyncDir: `/tmp/${asyncId}`, status });
		const workflow = (asyncId: string, status: AsyncJobState["status"]): AsyncJobState => ({
			asyncId, asyncDir: `/tmp/${asyncId}`, status, mode: "workflow", agents: ["planner"],
			steps: [{ index: 0, agent: "planner", status: "running" }],
		} as AsyncJobState);
		const folded = (shown: AsyncJobState[]) => {
			const widget = mountWidget("rows", false, shown);
			const header = widget.lines()[0]!;
			widget.click();
			return { header, fold: widget.lines()[0]! };
		};

		it("counts a workflow's active tasks, not the workflow run", () => {
			// The tree folds child runs under their parent workflow, and the header counts the
			// children as the running agents. The folded line must agree instead of counting
			// "1 workflow run" or the parent row plus its children.
			const child = { ...single("run-child"), parentWorkflowRunId: "run-workflow" };
			const shown = [workflow("run-workflow", "running"), child, ...Array.from({ length: 5 }, (_, index) => single(`run-single-${index}`))];
			const { header, fold } = folded(shown);
			assert.match(header, /^ \S Async agents · 6 agents running$/);
			assert.match(fold, /^ \S subagents \(6 agents running \d+s\)$/);
		});

		it("counts a workflow's running child tasks as agents", () => {
			const children = ["task-1", "task-2"].map((task) => ({ ...single(`run-${task}`), workflowKey: task, parentWorkflowRunId: "run-workflow" }));
			const { header, fold } = folded([workflow("run-workflow", "running"), ...children]);
			assert.match(header, /^ \S Async agents · 2 agents running$/);
			assert.match(fold, /^ \S subagents \(2 agents running \d+s\)$/);
		});

		it("counts a promoted child of a finished workflow as its own row", () => {
			const child = { ...single("run-child"), parentWorkflowRunId: "run-workflow" };
			const { header, fold } = folded([workflow("run-workflow", "complete"), child, single("run-a"), single("run-b")]);
			assert.match(header, /^ \S Async agents · 3 agents running$/);
			assert.match(fold, /^ \S subagents \(3 agents running \d+s\)$/);
		});

		it("keeps attention counts visible while other runs are active", () => {
			const { header, fold } = folded([single("run-a"), single("run-b", "failed"), single("run-c", "queued")]);
			assert.match(header, /^ \S Async agents · 1 agent running, 1 queued, 1 failed$/);
			assert.match(fold, /^ \S subagents \(1 agent running \d+s, 1 queued, 1 failed\)$/);
		});

		it("reports a failure inside a running workflow and the run that owns it", () => {
			// The workflow's only child failed, so no agent is active: the card still has to say the
			// workflow is running and that the child failed.
			const child = { ...single("run-child", "failed"), parentWorkflowRunId: "run-workflow" };
			const { header, fold } = folded([workflow("run-workflow", "running"), child]);
			assert.match(header, /^ \S Async agents · 1 running, 1 failed$/);
			assert.match(fold, /^ \S subagents \(1 running \d+s, 1 failed\)$/);
		});

		it("counts a workflow that failed with its child as one failure", () => {
			// A failed child fails its workflow, and the card shows one failed workflow row with the
			// failed child under it: that is one failure, not two.
			const child = { ...single("run-child", "failed"), parentWorkflowRunId: "run-workflow" };
			const alone = folded([workflow("run-workflow", "failed"), child]);
			assert.match(alone.header, /^ \S Async agents · 1 failed$/);
			assert.match(alone.fold, /^ \S subagents \(1 failed\)$/);
			const withActive = folded([single("run-a"), workflow("run-workflow", "failed"), child]);
			assert.match(withActive.header, /^ \S Async agents · 1 agent running, 1 failed$/);
			assert.match(withActive.fold, /^ \S subagents \(1 agent running \d+s, 1 failed\)$/);
		});

		it("keeps a workflow's own failure when its children finished", () => {
			const child = { ...single("run-child", "complete"), parentWorkflowRunId: "run-workflow" };
			const { header, fold } = folded([workflow("run-workflow", "failed"), child]);
			assert.match(header, /^ \S Async agents · 1 failed$/);
			assert.match(fold, /^ \S subagents \(1 failed\)$/);
		});

		it("reports running and queued runs the same way and leaves finished runs out while runs are active", () => {
			const { header, fold } = folded([single("run-a"), single("run-b"), single("run-c", "queued"), single("run-d", "complete")]);
			assert.match(header, /^ \S Async agents · 2 agents running, 1 queued$/);
			assert.match(fold, /^ \S subagents \(2 agents running \d+s, 1 queued\)$/);
		});
	});

	it("keeps a running child under the workflow run that resumed its stopped parent", () => {
		const reloaded: AsyncJobState[] = [
			{
				asyncId: "workflow-after-reload", asyncDir: "/tmp/workflow-after-reload", status: "running", mode: "workflow",
				startedAt: 2_000 - 40_000, updatedAt: 2_000,
				workflow: { reusedFrom: "workflow-before-reload" },
				workflowChildren: {
					version: 1, parentToolCallId: "call-1", workflowRunId: "workflow-after-reload", inventoryComplete: false, workflowState: "running",
					children: [{ childId: "review", runId: "child-review", agent: "reviewer" }],
				},
				steps: [{ agent: "reviewer", workflowKey: "review", runId: "child-review", status: "running", description: "R446 review" }],
			},
			{
				asyncId: "child-review", asyncDir: "/tmp/child-review", status: "running", mode: "single",
				parentWorkflowRunId: "workflow-before-reload", workflowKey: "review", startedAt: 2_000 - 175_000, updatedAt: 2_000,
				agents: ["reviewer"], description: "R446 review", turnCount: 24, toolCount: 32,
			},
		];
		const lines = mountWidget("adaptive", false, reloaded).lines();
		assert.ok(lines.some((line) => /^ {3}└─ review .*reviewer/.test(line)), `the child is a row under one card:\n${lines.join("\n")}`);
		assert.equal(lines.filter((line) => line.includes("32 tool uses")).length, 1, lines.join("\n"));
	});

	it("re-decides the layout for the runs that remain when runs leave a crowded card", () => {
		Object.defineProperty(process.stdout, "rows", { configurable: true, value: 26 });
		const widget = mountWidget("adaptive");
		const crowded = widget.lines();
		assert.match(crowded[0]!, /^ \S Async agents · 4 agents running$/, crowded.join("\n"));

		// The compact card was what four runs needed at 26 rows; two runs leave room for their detail rows.
		widget.show(jobs.slice(0, 2));
		const remaining = widget.lines();
		assert.match(remaining[0]!, /^ \S Async agents · background$/, remaining.join("\n"));
		assert.equal(detailRows(remaining).length, 2, remaining.join("\n"));
	});

	it("shows the detailed layout while Pi's expand key is on, in both layouts", () => {
		for (const layout of ["adaptive", "rows"] as const) {
			const widget = mountWidget(layout);
			const unfolded = widget.lines();
			widget.setExpanded(true);
			const expanded = widget.lines();
			assert.match(expanded[0]!, /^ \S Async agents · background$/, `${layout}: ${expanded.join("\n")}`);
			assert.equal(detailRows(expanded).length, jobs.length, `${layout}: ${expanded.join("\n")}`);
			widget.setExpanded(false);
			assert.deepEqual(widget.lines(), unfolded, `${layout}: collapsing restores the layout`);
		}
	});

	describe("running round elapsed on the folded line", () => {
		let clock = 0;
		beforeEach(() => {
			clock = 1_000_000;
			Date.now = () => clock;
		});
		const job = (asyncId: string, status: AsyncJobState["status"], startedAt?: number): AsyncJobState => ({ asyncId, asyncDir: `/tmp/${asyncId}`, status, mode: "single", agents: ["scout"], startedAt });
		function foldedWidget() {
			let widget: Widget | undefined;
			const ctx = { hasUI: true, mode: "tui", ui: { getToolsExpanded: () => false, setWidget: (_key: string, factory: WidgetFactory | undefined) => { widget = factory?.({ requestRender() {} }, theme); } } };
			// SAFETY: the TUI path only reads hasUI, mode, and the supplied widget/expansion methods.
			return (shown: AsyncJobState[]) => {
				renderWidget(ctx as never, shown, true);
				return widget!.render(120)[0]!.trimEnd();
			};
		}

		it("counts up from the start of the round", () => {
			const show = foldedWidget();
			assert.match(show([job("a", "running")]), /\(1 agent running 0s\)$/);
			clock += 5_000;
			assert.match(show([job("a", "running")]), /\(1 agent running 5s\)$/);
			clock += 3_600_000;
			assert.match(show([job("a", "running")]), /\(1 agent running 1h0m5s\)$/);
		});

		it("drops the elapsed time when the round ends and restarts it for the next round", () => {
			const show = foldedWidget();
			show([job("a", "running")]);
			clock += 10_000;
			assert.match(show([job("a", "running")]), /running 10s\)$/);
			assert.match(show([job("a", "complete")]), /\(1\/1 done\)$/);
			clock += 7_000;
			assert.match(show([job("a", "complete"), job("b", "running")]), /\(1 agent running 0s\)$/);
			clock += 4_000;
			assert.match(show([job("a", "complete"), job("b", "running")]), /\(1 agent running 4s\)$/);
		});

		it("keeps a separate clock per mounted widget", () => {
			const first = foldedWidget();
			first([job("a", "running")]);
			clock += 20_000;
			const second = foldedWidget();
			assert.match(second([job("b", "running")]), /running 0s\)$/);
			assert.match(first([job("a", "running")]), /running 20s\)$/);
		});

		it("starts a restored round at the oldest running job's start", () => {
			assert.match(foldedWidget()([job("a", "running", clock - 12 * 60_000)]), /\(1 agent running 12m0s\)$/);
		});
	});
});
