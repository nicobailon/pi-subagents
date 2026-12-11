import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { extractToolArgsPreview } from "../../src/shared/utils.ts";

const { buildWidgetLines, clearLegacyResultAnimationTimer, compactTaskText, projectAsyncLane, renderWidget, widgetRenderKey } = await import("../../src/tui/render.ts") as {
	buildWidgetLines: (jobs: Array<Record<string, unknown>>, theme: { fg(name: string, text: string): string; bold(text: string): string; getThinkingBorderColor(level: string): (text: string) => string }, width?: number, expanded?: boolean, frame?: number, sessionCwd?: string) => string[];
	clearLegacyResultAnimationTimer: (context: { state: { subagentResultAnimationTimer?: ReturnType<typeof setInterval> } }) => void;
	compactTaskText: (task: string | undefined, label?: string) => string | undefined;
	projectAsyncLane: (job: Record<string, unknown>, selectedStep?: Record<string, unknown>, sessionCwd?: string) => { label?: string; role: string; phase?: string; state: string; gate?: string; next?: string; output?: string; workspace?: string; workspaceIsSessionDir?: true; ref: string; chips: string[] } | undefined;
	renderWidget: (ctx: Record<string, unknown>, jobs: Array<Record<string, unknown>>, initiallyCollapsed?: boolean, layout?: string, fleetCommand?: boolean) => void;
	widgetRenderKey: (job: Record<string, unknown>, expanded?: boolean) => string;
};

const theme = {
	fg: (_name: string, text: string) => text,
	bold: (text: string) => text,
	getThinkingBorderColor: (_level: string) => (text: string) => text,
};

const runningGlyphPattern = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●]";
const malformedSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function outputPathPattern(posixPath: string): RegExp {
	return new RegExp(`output: ${posixPath.split("/").map(escapeRegExp).join("[\\\\/]")}`);
}

function firstGrapheme(text: string): string {
	return Array.from(text.trimStart())[0] ?? "";
}

function firstRunningGlyph(text: string): string {
	return text.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●]/)?.[0] ?? "";
}

function createUiContext() {
	const widgets: unknown[] = [];
	let renderRequests = 0;
	const ctx = {
		hasUI: true,
		ui: {
			theme,
			setWidget: (_key: string, value: unknown) => {
				widgets.push(value);
			},
			requestRender: () => {
				renderRequests += 1;
			},
		},
	};
	return {
		ctx,
		widgets,
		get renderRequests() {
			return renderRequests;
		},
	};
}

function renderWidgetLines(widget: unknown, width = 180): string[] {
	return (widget as (_tui: { requestRender(): void }, widgetTheme: typeof theme) => { render(width: number): string[] })({ requestRender() {} }, theme).render(width);
}

function restoreDescriptor(target: object, key: string, descriptor: PropertyDescriptor | undefined): void {
	if (descriptor) {
		Object.defineProperty(target, key, descriptor);
		return;
	}
	Reflect.deleteProperty(target, key);
}

function withStdoutSize<T>(rows: number, columns: number, fn: () => T): T {
	const stdout = process.stdout as NodeJS.WriteStream & { rows?: number; columns?: number };
	const rowsDescriptor = Object.getOwnPropertyDescriptor(stdout, "rows");
	const columnsDescriptor = Object.getOwnPropertyDescriptor(stdout, "columns");
	Object.defineProperty(stdout, "rows", { configurable: true, value: rows });
	Object.defineProperty(stdout, "columns", { configurable: true, value: columns });
	try {
		return fn();
	} finally {
		restoreDescriptor(stdout, "rows", rowsDescriptor);
		restoreDescriptor(stdout, "columns", columnsDescriptor);
	}
}

function resetWidgetLayout(): void {
	renderWidget(createUiContext().ctx as never, []);
}

describe("subagent async widget rendering", () => {
	it("advances quiet workflow clocks without advancing a terminal sibling", () => {
		const originalNow = Date.now;
		const job = {
			asyncId: "quiet-workflow", asyncDir: "/tmp/quiet", mode: "workflow", status: "running", startedAt: 1_000, updatedAt: 1_083,
			steps: [
				{ index: 0, workflowKey: "live", agent: "worker", status: "running", startedAt: 1_000, durationMs: 0 },
				{ index: 1, workflowKey: "done", agent: "reviewer", status: "complete", startedAt: 1_000, endedAt: 3_000, durationMs: 2_000 },
			],
		};
		try {
			Date.now = () => 415_000;
			assert.match(buildWidgetLines([job], theme, 180).join("\n"), /6m54s/);
			const first = buildWidgetLines([job], theme, 180, true).join("\n");
			assert.match(first, /worker.*6m54s/);
			assert.match(first, /reviewer.*2\.0s/);
			Date.now = () => 425_000;
			const second = buildWidgetLines([job], theme, 180, true).join("\n");
			assert.match(second, /worker.*7m4s/);
			assert.match(second, /reviewer.*2\.0s/);
			assert.match(buildWidgetLines([{ ...job, status: "complete", updatedAt: 3_000 }], theme, 180).join("\n"), /2\.0s/);
			assert.equal(job.steps[0]!.durationMs, 0, "rendering must not persist clocks");
		} finally { Date.now = originalNow; }
	});

	it("nests two same-agent workflow children once and collapses the group adaptively", () => {
		const children = ["t7", "t9"].map((key) => ({
			asyncId: `child-${key}`, asyncDir: `/tmp/${key}`, parentWorkflowRunId: "parent", workflowKey: key,
			mode: "single", agents: ["chorus-worker"], status: "running", startedAt: 1_000, updatedAt: 1_083,
		}));
		const parent = { asyncId: "parent", asyncDir: "/tmp/parent", mode: "workflow", status: "running", startedAt: 1_000, updatedAt: 1_083,
			steps: children.map((child, index) => ({ index, workflowKey: child.workflowKey, runId: child.asyncId, agent: "chorus-worker", status: "running" })) };
		for (const expanded of [false, true]) {
			const lines = buildWidgetLines([children[0]!, parent, children[1]!], theme, 180, expanded);
			const text = lines.join("\n");
			for (const key of ["t7", "t9"]) {
				assert.equal(text.match(new RegExp(`[├└]─ ${key} `, "g"))?.length, 1, text);
				assert.match(text, new RegExp(`  [├└]─ ${key} .*chorus-worker`));
				assert.doesNotMatch(text, new RegExp(`${runningGlyphPattern} ${key} · chorus-worker`), "no mirrored lane row");
			}
			assert.doesNotMatch(text, new RegExp(`[├└]─ ${runningGlyphPattern} chorus-worker`), "children must not also be sibling cards");
			assert.ok(lines.every((line) => visibleWidth(line) <= 180));
		}
		assert.equal(buildWidgetLines(children, theme, 180).join("\n").match(new RegExp(`[├└]─ ${runningGlyphPattern} chorus-worker`, "g"))?.length, 2, "orphans stay visible");
		for (const rows of [12, 30, 80]) withStdoutSize(rows, 100, () => {
			resetWidgetLayout();
			const { ctx, widgets } = createUiContext();
			renderWidget(ctx, [parent, ...children]);
			const lines = renderWidgetLines(widgets[0], 100);
			const text = lines.join("\n");
			for (const key of ["t7", "t9"]) {
				const count = text.match(new RegExp(`[├└]─ ${key} `, "g"))?.length ?? 0;
				assert.ok(count <= 1, text);
				if (rows === 80) assert.equal(count, 1, "roomy adaptive layout keeps both child rows");
			}
			assert.ok(lines.every((line) => visibleWidth(line) <= 100));
			assert.ok(lines.length <= 14);
			resetWidgetLayout();
		});
	});
	it("keeps live children visible when their workflow parent is not running", () => {
		for (const status of ["complete", "queued"]) {
			const parent = { asyncId: "parent", asyncDir: "/tmp/parent", mode: "workflow", status, startedAt: 1_000, updatedAt: 2_000 };
			const child = { asyncId: "live-child", asyncDir: "/tmp/live-child", mode: "single", status: "running", agents: ["live-worker"], parentWorkflowRunId: "parent", workflowKey: "live" };
			const jobs = status === "queued"
				? [parent, child, { asyncId: "other", asyncDir: "/tmp/other", status: "running", agents: ["other-worker"] }]
				: [parent, child];
			const full = buildWidgetLines(jobs, theme, 180).join("\n");
			assert.equal(full.match(new RegExp(`[├└]─ (?:live )?${runningGlyphPattern} live-worker`, "g"))?.length, 1, full);
			assert.match(full, status === "queued" ? /1 queued/ : /─ background\n\s+1\.0s\n/);
			for (const rows of [12, 23]) withStdoutSize(rows, 100, () => {
				resetWidgetLayout();
				const { ctx, widgets } = createUiContext();
				try {
					renderWidget(ctx, jobs);
					const lines = renderWidgetLines(widgets[0], 100);
					const text = lines.join("\n");
					if (rows === 12) {
						assert.match(text, status === "queued" ? /2 agents running [\dhms]+, 1 queued/ : /1 agent running [\dhms]+\)/);
						assert.equal(lines.length, 1);
					} else {
						assert.equal(text.match(new RegExp(`${runningGlyphPattern} live-worker`, "g"))?.length, 1, text);
						assert.ok(lines.length <= 4);
					}
					assert.ok(lines.every((line) => visibleWidth(line) <= 100));
				} finally { resetWidgetLayout(); }
			});
		}
	});

	it("updates the mounted async widget without changing host insertion order", () => {
		type Widget = { render(width: number): string[]; dispose?(): void };
		const widgets = new Map<string, Widget>();
		let registrations = 0;
		let renderRequests = 0;
		const tui = { requestRender: () => { renderRequests += 1; } };
		const ctx = {
			hasUI: true,
			ui: {
				// Pi 0.85 setExtensionWidget disposes/deletes before inserting.
				setWidget(key: string, factory: ((tui: typeof tui, theme: typeof theme) => Widget) | undefined) {
					widgets.get(key)?.dispose?.();
					widgets.delete(key);
					if (factory) {
						registrations += 1;
						widgets.set(key, factory(tui, theme));
					}
				},
			},
		};
		const job = { asyncId: "same-run", asyncDir: "/tmp/run", status: "running", agents: ["before-update"] };
		const originalNow = Date.now;
		try {
			Date.now = () => 1_000;
			renderWidget(ctx, [job]);
			const mounted = widgets.get("subagent-async")!;
			assert.match(mounted.render(180).join("\n"), /before-update/);
			ctx.ui.setWidget("other-extension", () => ({ render: () => ["other"] }));
			for (const agent of ["after-update", "latest-update"]) {
				renderWidget({ ...ctx }, [{ ...job, agents: [agent] }]);
				assert.deepEqual([...widgets.keys()], ["subagent-async", "other-extension"]);
				assert.equal(widgets.get("subagent-async"), mounted);
				assert.match(mounted.render(180).join("\n"), new RegExp(agent), "same-frame cache must be invalidated");
			}
			assert.equal(registrations, 2, "progress must not re-register either widget");
			assert.equal(renderRequests, 2, "each update requests a repaint without a timer");

			ctx.ui.setWidget("subagent-async", undefined);
			renderWidget(ctx, [job]);
			assert.notEqual(widgets.get("subagent-async"), mounted, "host disposal allows remounting");
			renderWidget(ctx, []);
			assert.deepEqual([...widgets.keys()], ["other-extension"]);
			renderWidget(ctx, [job]);
			assert.ok(widgets.has("subagent-async"), "cleared widgets can mount again");
		} finally {
			Date.now = originalNow;
			renderWidget(ctx, []);
		}
	});

	it("renders compact workflow lanes by default and keeps details expanded", () => {
		const job = {
			asyncId: "a6b9aa6b-workflow",
			asyncDir: "/tmp/workflow-preflight",
			status: "running",
			mode: "workflow",
			description: "Review workflow",
			toolCount: 5,
			startedAt: 100,
			updatedAt: 2_600,
			preflight: {
				version: 1,
				coverage: "partial",
				lanes: [
					{ key: "write", mode: "mutation", decision: "apply the smallest fix", claims: ["src/tui"], expectedOutput: "fix.md" },
					{ key: "review", mode: "review", decision: "check the compact surface", claims: ["src/tui"], expectedOutput: "review.md" },
				],
			},
			steps: [
				{ index: 0, workflowKey: "review", agent: "reviewer", label: "Review the compact surface", status: "running", toolCount: 2 },
				{ index: 1, workflowKey: "write", agent: "worker", label: "Apply the smallest fix", status: "complete", toolCount: 3 },
			],
			workflow: {
				trace: [],
				emits: [],
				console: [],
				preflightWarnings: ["Preflight advisory: workflow key 'review.extra' launched without a declared lane."],
			},
		};
		const compact = buildWidgetLines([job], theme, 180).join("\n");
		assert.match(compact, /async workflow: Review workflow ─ background/);
		assert.match(compact, /id: a6b9aa6b · 1\/2 done · 1 active · 5 tool uses/);
		assert.match(compact, /write · worker\/mutation · apply the smallest fix · src\/tui · fix\.md/);
		assert.match(compact, /review · reviewer\/review · active · check the compact surface · src\/tui · review\.md/);
		assert.doesNotMatch(compact, /Plan:|Plan note:|preflight mismatch|Preflight advisory/);
		assert.doesNotMatch(compact, /decision:|claims:|expected:/);
		assert.doesNotMatch(compact, /output:\s|next:/i);

		const expanded = buildWidgetLines([job], theme, 180, true).join("\n");
		assert.match(expanded, /Preflight: v1 · partial · 2 lanes/);
		assert.match(expanded, /write \| mutation \| apply the smallest fix \| src\/tui \| fix\.md/);
		assert.match(expanded, /review \| review \| check the compact surface \| src\/tui \| review\.md/);
		assert.match(expanded, /expected output \| independence/);
		assert.match(expanded, /Preflight warnings:/);
		assert.match(expanded, /review\.extra.*without a declared lane/);
	});

	it("degrades compact workflow rows without preflight metadata", () => {
		const job = {
			asyncId: "workflow-fallback-123",
			asyncDir: "/tmp/workflow-fallback",
			status: "running",
			mode: "workflow",
			steps: [
				{ index: 0, workflowKey: "scope", agent: "scout", label: "Scope the request", description: "Inspect the repository", status: "complete", outputName: "scope.md" },
				{ index: 1, workflowKey: "implement", agent: "worker", label: "Implement the fix", description: "Change only the renderer", status: "running", outputName: "fix.md" },
			],
		};
		const compact = buildWidgetLines([job], theme, 180).join("\n");
		assert.match(compact, /async workflow: workflow ─ background/);
		assert.match(compact, /scope · scout · Scope the request/);
		assert.match(compact, /implement · worker · active · Implement the fix/);
		assert.doesNotMatch(compact, /Plan:|next:|output:/i);

		const narrow = buildWidgetLines([job], theme, 72);
		assert.match(narrow[1] ?? "", /^\s+1\/2 done · 1 active/);
		for (const line of narrow) assert.ok(visibleWidth(line) <= 72, `workflow row exceeds width: ${visibleWidth(line)}`);
		const tightHeader = buildWidgetLines([{ ...job, description: "backlog-wave" }], theme, 40)[0] ?? "";
		assert.match(tightHeader, /async workflow backlog-wave · background/);
		assert.doesNotMatch(tightHeader, /workflow:/);
		const longJob = { ...job, steps: job.steps.map((step, index) => ({ ...step, label: `${step.label} ${"with a deliberately long lane description ".repeat(4)}`, description: index === 1 ? `${step.description} ${"and more detail ".repeat(8)}` : step.description })) };
		const truncated = buildWidgetLines([longJob], theme, 72);
		assert.match(truncated[1] ?? "", /^\s+1\/2 done · 1 active/);
		assert.ok(truncated.some((line) => line.includes("...")), "narrow lane rows should be truncated");
	});

	it("drops a lane's role only when its row renders that agent, not when a task mentions it", () => {
		const job = {
			asyncId: "role-run", asyncDir: "/tmp/role-run", status: "running", mode: "parallel", agents: ["worker", "worker"],
			steps: [
				{ index: 0, agent: "worker", status: "running", phase: "tests", workflowKey: "ask", sessionName: "worker: Ask worker to run tests" },
				{ index: 1, agent: "worker", status: "running", phase: "routing", workflowKey: "fix", label: "Fix coworker routing" },
			],
		};
		const text = buildWidgetLines([job], theme, 180).join("\n");
		// The first row shows only the session task, which mentions `worker`; the lane line keeps the assignment.
		assert.match(text, /Ask worker to run tests · running[^\n]*\n\s+ask · role:worker\n/, text);
		// The second row renders `(worker)` after a label that contains `coworker`.
		assert.match(text, /Fix coworker routing \(worker\) · running/, text);
		assert.equal(text.match(/role:worker/g)?.length, 1, text);
	});

	it("cuts a long step label so the row keeps its badge and state, and the lane line keeps the rest", () => {
		const label = "Review the long-running status surface for every renderer that formats parallel rows";
		assert.ok(label.length > 80, "the label must not fit an 80-column row");
		const job = {
			asyncId: "long-label-run", asyncDir: "/tmp/long-label-run", status: "running", mode: "parallel", agents: ["reviewer", "writer"],
			steps: [
				{ index: 0, agent: "reviewer", status: "running", context: "fork", phase: "review", workflowKey: "review", label },
				{ index: 1, agent: "writer", status: "pending", phase: "fix", workflowKey: "fix", label: "Fix" },
			],
		};
		const lines = buildWidgetLines([job], theme, 80);
		const text = lines.join("\n");
		const row = lines.find((line) => line.includes("Review the long"))!;
		assert.match(row, /… \[fork\] · running$/, text);
		assert.match(text, /role:reviewer/, `the cut row no longer shows the agent, so the lane line does:\n${text}`);

		// The same run as a workflow lane's child, on an expanded card next to another job, sits under two more prefixes.
		const workflow = { asyncId: "wf-long", asyncDir: "/tmp/wf-long", mode: "workflow", status: "running", description: "wf", preflight: { version: 1, coverage: "complete", lanes: [{ key: "alpha" }] }, steps: [{ index: 0, workflowKey: "alpha", agent: "worker", label: "Alpha", status: "running", runId: job.asyncId }] };
		const other = { asyncId: "other-run", asyncDir: "/tmp/other-run", status: "running", mode: "single", agents: ["worker"], steps: [{ index: 0, agent: "worker", status: "running" }] };
		const nested = buildWidgetLines([workflow, { ...job, parentWorkflowRunId: workflow.asyncId, workflowKey: "alpha" }, other], theme, 80, true);
		assert.match(nested.find((line) => line.includes("Review the long"))!, /… \[fork\] · running$/, nested.join("\n"));
	});

	it("projects known workflow metadata into a compact lane row", () => {
		const job = {
			asyncId: "lane-run-123456",
			asyncDir: "/tmp/lane-run",
			status: "running",
			mode: "parallel",
			agents: ["reviewer", "writer"],
			steps: [
				{
					index: 0,
					agent: "reviewer",
					status: "running",
					phase: "fresh-review",
					label: "Review #1610",
					workflowKey: "review",
					description: "Inspect the current status surface",
					outputName: "review.md",
					context: "fresh",
					review: { status: "review-required" },
				},
				{ index: 1, agent: "writer", status: "pending", phase: "implementation", label: "Fix candidate", workflowKey: "writer", outputName: "fix.md" },
			],
		};

		assert.deepEqual(projectAsyncLane(job), {
			label: "Review #1610 — Inspect the current status surface",
			role: "reviewer",
			phase: "fresh-review",
			state: "running",
			gate: "review required",
			next: "review output",
			output: "review.md",
			ref: "review",
			chips: ["fresh"],
		});
		const text = buildWidgetLines([job], theme, 180).join("\n");
		// The row names the lane, its role and state, so no identity line repeats them under it.
		assert.match(text, /Review #1610 — Inspect the current status surface \(reviewer\) \[fresh\] · running/);
		assert.doesNotMatch(text, /role:reviewer/);
		// The row's badge already says [fresh], so the lane details leave the chip out.
		assert.match(text, /phase:fresh-review · gate:review required · next:review output · out:review\.md · ref:review$/m);
		assert.match(text, /Fix candidate/);
		assert.match(text, /Fix candidate \(writer\) · pending/);
		assert.doesNotMatch(text, /role:writer/);
		assert.match(text, /phase:implementation · next:await launch · out:fix\.md/);
		assert.doesNotMatch(text, /lane:/);
	});

	it("prefers bounded loaded workspace context over repeated internal lane refs", () => {
		const workspacePath = `/tmp/workspaces/${"project-".repeat(16)}`;
		const job = {
			asyncId: "workspace-run",
			asyncDir: "/tmp/workspace-run",
			cwd: workspacePath,
			status: "running",
			mode: "single",
			agents: ["reviewer"],
			workflowKey: "internal-workflow-key",
			steps: [{ index: 0, agent: "reviewer", status: "running", workflowKey: "internal-workflow-key" }],
		};

		const lane = projectAsyncLane(job);
		assert.equal(lane?.ref, "internal-workflow-key");
		assert.ok(lane?.workspace);
		assert.ok((lane.workspace?.length ?? 0) <= 48, "workspace display should stay bounded");
		assert.match(lane?.workspace ?? "", /^\/tmp\/workspaces\/project-/);
		assert.match(lane?.workspace ?? "", /\.\.\.$/);

		const text = buildWidgetLines([job], theme, 180, true).join("\n");
		assert.match(text, /workspace:\/tmp\/workspaces\/project-/);
		assert.doesNotMatch(text, /ref:internal-workflow-key/);
	});

	it("shows workspace context in expanded single and parallel/chain rows", () => {
		for (const mode of ["single", "parallel", "chain"] as const) {
			const workflowKey = `${mode}-workflow-key`;
			const workspace = `/tmp/${mode}-workspace`;
			const job = {
				asyncId: `${mode}-workspace-run`,
				asyncDir: `/tmp/${mode}-workspace-run`,
				cwd: workspace,
				status: "running",
				mode,
				agents: ["worker"],
				steps: [{ index: 0, agent: "worker", status: "running", workflowKey }],
			};

			const text = buildWidgetLines([job], theme, 180, true).join("\n");
			assert.match(text, new RegExp(`workspace:${escapeRegExp(workspace)}`));
			assert.doesNotMatch(text, new RegExp(`ref:${escapeRegExp(workflowKey)}`));
		}
	});

	it("omits a lane's workspace when it is the session's own directory", () => {
		const sessionDir = "/work/session-project";
		const job = {
			asyncId: "session-dir-run",
			asyncDir: "/tmp/session-dir-run",
			cwd: sessionDir,
			status: "running",
			mode: "single",
			agents: ["worker"],
			workflowKey: "session-dir-workflow-key",
			steps: [{ index: 0, agent: "worker", status: "running", workflowKey: "session-dir-workflow-key" }],
		};

		const text = buildWidgetLines([job], theme, 180, true, undefined, sessionDir).join("\n");
		assert.match(text, /worker/);
		assert.doesNotMatch(text, /workspace:/);
		// The row does not fall back to an internal archive key either: it has nothing to say about cwd.
		assert.doesNotMatch(text, /ref:session-dir-workflow-key/);
	});

	it("keeps a long session directory out of the lane row", () => {
		// `workspace` is bounded to 48 chars for display. Compare the unbounded paths, so a session
		// directory longer than that still matches and the row does not restate it truncated.
		const sessionDir = "/work/a-directory-name-long-enough-to-exceed-the-display-budget";
		assert.ok(sessionDir.length > 48, "the fixture path must exceed the 48-char workspace display budget");
		const job = {
			asyncId: "long-session-dir-run",
			asyncDir: "/tmp/long-session-dir-run",
			cwd: sessionDir,
			status: "running",
			mode: "single",
			agents: ["worker"],
			workflowKey: "long-session-dir-workflow-key",
			steps: [{ index: 0, agent: "worker", status: "running", workflowKey: "long-session-dir-workflow-key" }],
		};
		assert.equal(projectAsyncLane(job, job.steps[0], sessionDir)?.workspaceIsSessionDir, true);

		const text = buildWidgetLines([job], theme, 180, true, undefined, sessionDir).join("\n");
		assert.match(text, /worker/);
		assert.doesNotMatch(text, /workspace:/);
		assert.doesNotMatch(text, /ref:long-session-dir-workflow-key/);

		// A sibling directory whose bounded display matches the session's is a different directory.
		const sibling = { ...job, asyncId: "long-sibling-dir-run", cwd: `${sessionDir}-sibling` };
		assert.match(buildWidgetLines([sibling], theme, 180, true, undefined, sessionDir).join("\n"), /workspace:/);
	});

	it("states each fact of a running worktree child once in its card and its row", () => {
		const now = Date.now();
		const worker = (name: string) => ({
			asyncId: `run-${name}`,
			asyncDir: `/tmp/run-${name}`,
			cwd: `/work/worktrees/app.${name}`,
			status: "running",
			mode: "single",
			context: "fresh",
			agents: ["worker"],
			workflowKey: name,
			activityState: "active_long_running",
			lastActivityAt: now,
			currentTool: "bash",
			turnCount: 50,
			toolCount: 73,
			startedAt: now - 60_000,
			updatedAt: now,
			steps: [{ index: 0, agent: "worker", status: "running", context: "fresh", activityState: "active_long_running" }],
		});
		const jobs = [worker("feature-a"), worker("feature-b")];
		const count = (text: string, pattern: RegExp) => text.match(new RegExp(pattern.source, "g"))?.length ?? 0;

		const card = buildWidgetLines(jobs, theme, 180, false, undefined, "/work/session").join("\n");
		const first = card.split(/├─|└─/)[1]!;
		assert.match(first, /worker \[fresh\] · ⟳ 50 · 73 tool uses · 1m0s/);
		assert.match(first, /⎿ {2}active but long-running · last activity now · bash\n/);
		assert.match(first, /workspace:\/work\/worktrees\/app\.feature-a$/m);
		assert.doesNotMatch(first, /role:worker/, "the row already names the agent and its state");
		assert.equal(count(first, /\[fresh\]/), 1, first);
		assert.equal(count(first, /long-running/), 1, first);
		assert.doesNotMatch(first, /73 tools/, "the row's stats already count tool uses");

		// Failed, partial and rejected rows share one glyph, so a finished run's lane line keeps its state.
		const failed = buildWidgetLines([{ ...jobs[0]!, status: "failed", activityState: undefined }, jobs[1]!], theme, 180, false, undefined, "/work/session").join("\n");
		assert.match(failed, /^\s+failed$/m, failed);

		resetWidgetLayout();
		withStdoutSize(40, 200, () => {
			const ui = createUiContext();
			renderWidget(ui.ctx as never, jobs, false, "rows");
			const row = renderWidgetLines(ui.widgets.at(-1), 200)[1]!.trim();
			assert.match(row, /^\S worker \[fresh\] · running · \[long-running\] · workspace:\/work\/worktrees\/app\.feature-a · ⟳ 50 · 73 tool uses · 1m0s · active but long-running · last activity now · bash$/);
		});
		resetWidgetLayout();
	});

	it("keeps a lane's workspace when it is Pi's launch directory but not the session's", () => {
		// After `/resume` into a session from another project, Pi changes `ctx.cwd` without `chdir`,
		// so a child running in `process.cwd()` is in a different directory from the session's.
		const launchDir = process.cwd();
		const sessionDir = `${launchDir}-resumed-session`;
		const job = {
			asyncId: "launch-dir-run",
			asyncDir: "/tmp/launch-dir-run",
			cwd: launchDir,
			status: "running",
			mode: "single",
			agents: ["worker"],
			workflowKey: "launch-dir-workflow-key",
			steps: [{ index: 0, agent: "worker", status: "running", workflowKey: "launch-dir-workflow-key" }],
		};
		assert.match(buildWidgetLines([job], theme, 180, true, undefined, sessionDir).join("\n"), /workspace:/);

		resetWidgetLayout();
		withStdoutSize(22, 120, () => {
			const ui = createUiContext();
			renderWidget({ ...ui.ctx, cwd: launchDir } as never, [job]);
			const mounted = (ui.widgets.at(-1) as (_tui: { requestRender(): void }, widgetTheme: typeof theme) => { render(width: number): string[] })({ requestRender() {} }, theme);
			assert.doesNotMatch(mounted.render(180).join("\n"), /workspace:/, "the session's own directory stays hidden");
			// The mounted widget updates in place; it must take the resumed session's directory too.
			renderWidget({ ...ui.ctx, cwd: sessionDir } as never, [job]);
			assert.equal(ui.widgets.length, 1);
			assert.match(mounted.render(180).join("\n"), /workspace:/);
		});
		resetWidgetLayout();
	});

	it("keeps the bounded workflow-key fallback when no workspace is loaded", () => {
		const workflowKey = `internal-${"workflow-key-".repeat(8)}`;
		const job = {
			asyncId: "fallback-ref-run",
			asyncDir: "/tmp/fallback-ref-run",
			status: "running",
			mode: "single",
			agents: ["worker"],
			workflowKey,
		};

		const lane = projectAsyncLane(job);
		assert.equal(lane?.workspace, undefined);
		assert.ok(lane?.ref);
		assert.ok((lane.ref.length) <= 24, "workflow-key fallback should stay bounded");
		const text = buildWidgetLines([job], theme, 180, true).join("\n");
		assert.match(text, new RegExp(`ref:${escapeRegExp(lane?.ref ?? "")}`));
	});

	it("uses workspace context in compact progressive lane headers", () => {
		resetWidgetLayout();
		withStdoutSize(22, 120, () => {
			const workspace = "/tmp/compact-workspace";
			const job = {
				asyncId: "compact-workspace-run",
				asyncDir: "/tmp/compact-workspace-run",
				cwd: workspace,
				status: "running",
				mode: "single",
				agents: ["worker"],
				workflowKey: "compact-workflow-key",
				currentTool: "read",
			};
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [job]);
			const text = renderWidgetLines(ui.widgets.at(-1)).join("\n");
			assert.match(text, new RegExp(`workspace:${escapeRegExp(workspace)}`));
			assert.doesNotMatch(text, /ref:compact-workflow-key/);
		});
		resetWidgetLayout();
	});

	it("refreshes widget render keys when loaded workspace changes", () => {
		const base = {
			asyncId: "render-key-workspace-run",
			asyncDir: "/tmp/render-key-workspace-run",
			status: "running",
			mode: "single",
			agents: ["worker"],
			workflowKey: "render-key-workflow",
		};
		assert.notEqual(
			widgetRenderKey({ ...base, cwd: "/tmp/workspace-one" }),
			widgetRenderKey({ ...base, cwd: "/tmp/workspace-two" }),
		);
	});

	it("renders loaded host CI and gate nodes without creating child lanes", () => {
		const job = {
			asyncId: "host-run",
			asyncDir: "/tmp/host-run",
			status: "running",
			mode: "workflow",
			agents: [],
			hostSteps: [
				{
					version: 1,
					kind: "host-step",
					monitorKind: "ci",
					id: "ci-1",
					label: "CI checks",
					provider: "local-tests",
					state: "running",
					target: "PR #1614",
					updatedAt: 10,
				},
				{
					version: 1,
					kind: "host-step",
					monitorKind: "gate",
					id: "gate-1",
					label: "Review gate",
					provider: "opaque-provider",
					state: "done",
					verdict: "inconclusive",
					reasonCode: "stale-head",
					freshness: { expectedRef: "old", observedRef: "new", stale: true },
					reportPath: "/tmp/reports/gate.json",
					updatedAt: 20,
				},
			],
		};

		const text = buildWidgetLines([job], theme, 180).join("\n");
		assert.match(text, /async workflow: host-run ─ background/);
		assert.match(text, /^\s+0\/2 done · 1 active · 1 blocked/m);
		assert.match(text, /ci-1 · active · CI checks/);
		assert.match(text, /gate-1 · blocked · Review gate/);
		assert.match(text, /bottleneck · gate-1 · blocked/);
		assert.doesNotMatch(text, /Plan:|next:|output:/i);

		const expanded = buildWidgetLines([job], theme, 180, true).join("\n");
		assert.match(expanded, /ci: CI checks · running · provider:local-tests · PR #1614/);
		assert.match(expanded, /gate: Review gate · inconclusive · provider:opaque-provider · reason:stale-head · stale · out:gate.json/);
	});

	it("chooses the most severe compact workflow bottleneck", () => {
		const text = buildWidgetLines([{
			asyncId: "workflow-bottleneck-severity",
			asyncDir: "/tmp/workflow-bottleneck-severity",
			status: "running",
			mode: "workflow",
			steps: [
				{ index: 0, workflowKey: "paused-first", agent: "worker", status: "paused" },
				{ index: 1, workflowKey: "failed-later", agent: "reviewer", status: "failed", error: "review failed" },
			],
		}], theme, 180).join("\n");
		assert.match(text, /paused-first · worker · paused/);
		assert.match(text, /failed-later · reviewer · failed/);
		assert.match(text, /bottleneck · failed-later · failed/);
		assert.doesNotMatch(text, /bottleneck · paused-first/);
	});

	it("renders a workflow failure detail once in expanded checklist output", () => {
		const detail = "review failed with one canonical diagnostic";
		const text = buildWidgetLines([{
			asyncId: "workflow-error-dedup",
			asyncDir: "/tmp/workflow-error-dedup",
			status: "failed",
			mode: "workflow",
			steps: [{ index: 0, workflowKey: "review", agent: "reviewer", status: "failed", error: detail }],
		}], theme, 180, true).join("\n");

		assert.equal(text.match(new RegExp(detail, "g"))?.length, 1, text);
	});

	it("keeps simple one-off async rows on the existing fallback projection", () => {
		const job = {
			asyncId: "simple-run",
			asyncDir: "/tmp/simple-run",
			cwd: "/repo/simple",
			status: "running",
			mode: "single",
			agents: ["scout"],
			description: "Explore the repository",
			outputFile: "/tmp/simple-run/output-0.log",
			currentTool: "read",
		};

		assert.equal(projectAsyncLane(job), undefined);
		const text = buildWidgetLines([job], theme, 180).join("\n");
		assert.match(text, /async subagent scout · background/);
		assert.match(text, /⎿  read/);
		assert.doesNotMatch(text, /lane:/);
	});

	it("keeps lane state and next-action signals distinct for terminal and attention states", () => {
		const states = [
			{ status: "complete", expectedState: "complete", expectedNext: "inspect output" },
			{ status: "failed", expectedState: "failed", expectedNext: "inspect failure" },
			{ status: "paused", expectedState: "paused", expectedNext: "inspect paused state" },
			{ status: "stopped", expectedState: "stopped", expectedNext: "inspect stopped state" },
		] as const;
		for (const [index, candidate] of states.entries()) {
			const lane = projectAsyncLane({
				asyncId: `state-${index}`,
				asyncDir: `/tmp/state-${index}`,
				status: candidate.status,
				mode: "single",
				agents: ["worker"],
				workflowKey: "stateful",
				description: "stateful work item",
				steps: [{ agent: "worker", status: candidate.status, outputName: "result.md" }],
			});
			assert.equal(lane?.state, candidate.expectedState);
			assert.equal(lane?.next, candidate.expectedNext);
		}
		const attention = projectAsyncLane({
			asyncId: "attention",
			asyncDir: "/tmp/attention",
			status: "running",
			mode: "single",
			agents: ["reviewer"],
			steps: [{ agent: "reviewer", status: "running", label: "Review", activityState: "needs_attention" }],
		});
		assert.equal(attention?.next, "inspect attention");
		assert.deepEqual(attention?.chips, ["attention"]);
	});

	it("surfaces stale and tool/turn budget blocked states", () => {
		const staleJob = {
			asyncId: "stale-run",
			asyncDir: "/tmp/stale-run",
			status: "running",
			mode: "single",
			agents: ["worker"],
			steps: [{ agent: "worker", status: "running", label: "Stale work", watchdog: { phase: "stale" } }],
		};
		const stale = projectAsyncLane(staleJob);
		assert.equal(stale?.next, "inspect stale state");
		assert.deepEqual(stale?.chips, ["stale"]);

		const blockedJobs: Array<Record<string, unknown>> = [];
		for (const [index, field] of (["toolBudgetBlocked", "turnBudgetExceeded"] as const).entries()) {
			const blockedJob = {
				asyncId: `blocked-run-${index}`,
				asyncDir: `/tmp/blocked-run-${index}`,
				status: "running",
				mode: "single",
				agents: ["worker"],
				steps: [{ agent: "worker", status: "running", label: "Blocked work", [field]: true }],
			};
			blockedJobs.push(blockedJob);
			const blocked = projectAsyncLane(blockedJob);
			assert.equal(blocked?.next, "inspect blocked state");
			assert.deepEqual(blocked?.chips, ["blocked"]);
		}

		const text = buildWidgetLines([staleJob, ...blockedJobs], theme, 180).join("\n");
		assert.match(text, /next:inspect stale state/);
		assert.match(text, /\[stale\]/);
		assert.match(text, /next:inspect blocked state/);
		assert.match(text, /\[blocked\]/);
	});

	it("keeps stale and blocked lane signals in crowded progressive rows", () => {
		resetWidgetLayout();
		withStdoutSize(22, 120, () => {
			const jobs = [
				{
					asyncId: "progressive-stale",
					asyncDir: "/tmp/progressive-stale",
					status: "running",
					mode: "single",
					agents: ["watcher"],
					steps: [{ agent: "watcher", status: "running", label: "Stale lane", watchdog: { phase: "stale" } }],
				},
				{
					asyncId: "progressive-blocked",
					asyncDir: "/tmp/progressive-blocked",
					status: "running",
					mode: "single",
					agents: ["budgeter"],
					steps: [{ agent: "budgeter", status: "running", label: "Blocked lane", toolBudgetBlocked: true }],
				},
			];
			const ui = createUiContext();
			renderWidget(ui.ctx as never, jobs);
			const lines = renderWidgetLines(ui.widgets.at(-1));
			assert.equal(lines.length, 3, "22 terminal rows should select the collapsed progressive tier");
			const text = lines.join("\n");
			assert.match(text, /next:inspect stale state/);
			assert.match(text, /\[stale\]/);
			assert.match(text, /next:inspect blocked state/);
			assert.match(text, /\[blocked\]/);
		});
		resetWidgetLayout();
	});

	it("orders running jobs before queued summaries and completions", () => {
		const lines = buildWidgetLines([
			{ asyncId: "done-1", asyncDir: "/tmp/done", status: "complete", agents: ["reviewer"], startedAt: 0, updatedAt: 1000 },
			{ asyncId: "queued-1", asyncDir: "/tmp/queued", status: "queued", agents: ["planner"], startedAt: 0, updatedAt: 1000 },
			{ asyncId: "run-1", asyncDir: "/tmp/run", status: "running", agents: ["scout"], currentStep: 0, stepsTotal: 2, startedAt: Date.now() - 1000, updatedAt: Date.now(), currentTool: "read", currentToolStartedAt: Date.now() - 500 },
		], theme, 120);

		const text = lines.join("\n");
		assert.match(text, new RegExp(`^${runningGlyphPattern} Async agents · background`));
		assert.ok(text.indexOf("scout") < text.indexOf("queued"), "running row should precede queued summary");
		assert.ok(text.indexOf("queued") < text.indexOf("reviewer"), "queued summary should precede completions");
		assert.match(text, /⎿  read/);
	});

	it("returns one physical terminal line per widget line for tool previews", () => {
		const preview = extractToolArgsPreview({ command: "first\r\n\t\x1b[31msecond\x1b[0m" });
		const lines = buildWidgetLines([{
			asyncId: "run-1",
			asyncDir: "/tmp/run",
			status: "running",
			mode: "parallel",
			agents: ["worker"],
			activeParallelGroup: true,
			runningSteps: 1,
			completedSteps: 0,
			stepsTotal: 1,
			steps: [{
				index: 0,
				agent: "worker",
				status: "running",
				currentTool: "bash",
				currentToolArgs: preview,
				recentTools: [{ tool: "bash", args: preview, endMs: 1 }],
			}],
		}], theme, 120, true);

		assert.match(lines.join("\n"), /first second/);
		for (const line of lines) assert.doesNotMatch(line, /[\r\n]/);
	});

	it("does not split surrogate pairs when widget rows shorten previews again", () => {
		const preview = `a${"😀".repeat(30)}`;
		const lines = buildWidgetLines([{
			asyncId: "run-1",
			asyncDir: "/tmp/run",
			status: "running",
			mode: "parallel",
			agents: ["worker"],
			activeParallelGroup: true,
			runningSteps: 1,
			completedSteps: 0,
			stepsTotal: 1,
			steps: [{
				index: 0,
				agent: "worker",
				status: "running",
				currentTool: "bash",
				currentToolArgs: preview,
				recentTools: [{ tool: "bash", args: preview, endMs: 1 }],
			}],
		}], theme, 60, true);

		for (const line of lines) assert.doesNotMatch(line, malformedSurrogate);
	});

	it("uses parallel running/done wording for async jobs with parallel groups", () => {
		const lines = buildWidgetLines([
			{ asyncId: "run-1", asyncDir: "/tmp/1", status: "running", mode: "parallel", agents: ["scout", "reviewer", "worker"], hasParallelGroups: true, activeParallelGroup: true, runningSteps: 3, completedSteps: 0, stepsTotal: 3 },
		], theme, 120);

		const text = lines.join("\n");
		assert.match(text, /parallel · 3 agents running · 0\/3 done/);
		assert.match(text, /⎿  thinking…/);
		assert.doesNotMatch(text, /parallel · scout, reviewer, worker/);
		assert.doesNotMatch(text, /step 1\/3/);
	});

	it("collapses repeated async parallel agent names", () => {
		const lines = buildWidgetLines([
			{ asyncId: "run-1", asyncDir: "/tmp/1", status: "running", mode: "parallel", agents: ["reviewer", "reviewer", "reviewer"], activeParallelGroup: true, runningSteps: 3, completedSteps: 0, stepsTotal: 3 },
		], theme, 120);

		const text = lines.join("\n");
		assert.match(text, /parallel · 3 agents running/);
		assert.doesNotMatch(text, /parallel · reviewer ×3/);
		assert.doesNotMatch(text, /reviewer → reviewer → reviewer/);
	});

	it("distinguishes same-agent parallel rows with explicit labels", () => {
		const lines = buildWidgetLines([{
			asyncId: "run-labels",
			asyncDir: "/tmp/labels",
			status: "running",
			mode: "parallel",
			agents: ["reviewer", "reviewer"],
			activeParallelGroup: true,
			runningSteps: 2,
			completedSteps: 0,
			stepsTotal: 2,
			steps: [
				{ index: 0, agent: "reviewer", label: "Review auth", description: "private auth task", status: "running" },
				{ index: 1, agent: "reviewer", label: "Review billing", description: "private billing task", status: "running" },
			],
		}, {
			asyncId: "done",
			asyncDir: "/tmp/done",
			status: "complete",
			mode: "single",
			agents: ["worker"],
			startedAt: 0,
			updatedAt: 1,
		}], theme, 120);

		const text = lines.join("\n");
		assert.match(text, /Review auth — private auth task \(reviewer\) · running/);
		assert.match(text, /Review billing — private billing task \(reviewer\) · running/);
		assert.doesNotMatch(text, /Agent \d+\/2:/);
		assert.equal(compactTaskText("  [prompt redacted]  ", "Review auth"), "Review auth");
	});

	it("renders a named top-level parallel group card with nested readable agent rows", () => {
		const now = Date.now();
		const text = buildWidgetLines([{
			asyncId: "named-parallel-group",
			asyncDir: "/tmp/named-parallel-group",
			status: "running",
			mode: "parallel",
			agents: ["scout", "reviewer", "worker"],
			activeParallelGroup: true,
			runningSteps: 2,
			completedSteps: 0,
			stepsTotal: 3,
			updatedAt: now,
			steps: [
				{
					index: 0,
					agent: "scout",
					label: "Gather context",
					description: "Read source files",
					status: "running",
					currentTool: "read",
					currentToolStartedAt: now - 2_000,
					currentPath: "src/tui/render.ts",
				},
				{
					index: 1,
					agent: "reviewer",
					sessionName: "reviewer: Review diff",
					status: "running",
					currentTool: "grep",
					currentToolStartedAt: now - 1_000,
					currentPath: "test/integration/render-widget.test.ts",
					phase: "review",
					workflowKey: "review",
					outputName: "review.md",
					children: [{
						id: "nested-reviewer",
						parentRunId: "named-parallel-group",
						parentStepIndex: 1,
						depth: 1,
						path: [{ runId: "named-parallel-group", stepIndex: 1 }],
						state: "running",
						agent: "nested-reviewer",
						lastUpdate: now,
					}],
				},
				{
					index: 2,
					agent: "worker",
					label: "Apply fixes",
					status: "pending",
					phase: "implementation",
					workflowKey: "worker",
					outputName: "fix.md",
				},
			],
		}], theme, 220, true).join("\n");

		assert.equal((text.match(/parallel group/g) ?? []).length, 1);
		assert.match(text, /parallel · (?:2 agents running|2 running) · 0\/3 done/);
		assert.match(text, /Gather context/);
		assert.match(text, /Review diff/);
		assert.doesNotMatch(text, /reviewer: Review diff/);
		assert.match(text, /Apply fixes/);
		assert.doesNotMatch(text, /Agent \d+\/3:/);
		assert.match(text, /nested-reviewer/);
		assert.match(text, /src\/tui\/render\.ts/);
		assert.match(text, /out:review\.md/);
		assert.match(text, /pending/);
	});

	it("groups active parallel-card rows before completed and pending rows", () => {
		const text = buildWidgetLines([{
			asyncId: "active-first-group",
			asyncDir: "/tmp/active-first-group",
			status: "running",
			mode: "parallel",
			agents: ["scout", "worker", "reviewer", "auditor"],
			activeParallelGroup: true,
			runningSteps: 2,
			completedSteps: 1,
			stepsTotal: 4,
			steps: [
				{ index: 0, agent: "scout", label: "done-scout", status: "complete" },
				{ index: 1, agent: "worker", label: "pending-worker", status: "pending" },
				{ index: 2, agent: "reviewer", label: "active-reviewer", status: "running" },
				{ index: 3, agent: "auditor", label: "active-auditor", status: "running" },
			],
		}], theme, 220, true).join("\n");
		const rowIndex = (label: string): number => text.split("\n").findIndex((line) => line.includes(label) && !line.includes("task:"));
		const done = rowIndex("done-scout");
		const pending = rowIndex("pending-worker");
		const reviewer = rowIndex("active-reviewer");
		const auditor = rowIndex("active-auditor");

		assert.ok(reviewer >= 0 && auditor >= 0 && done >= 0 && pending >= 0);
		assert.ok(reviewer < auditor, "active rows should retain stable input order");
		assert.ok(auditor < done, "active rows should precede completed rows");
		assert.ok(done < pending, "completed rows should precede pending rows");
		assert.match(text, /done-scout.*complete/);
		assert.match(text, /pending-worker.*pending/);
	});

	it("preserves completed, pending, and hidden overflow evidence in a parallel group card", () => {
		const group = {
			asyncId: "evidence-group",
			asyncDir: "/tmp/evidence-group",
			status: "running",
			mode: "parallel",
			agents: ["scout", "worker"],
			activeParallelGroup: true,
			runningSteps: 0,
			completedSteps: 1,
			stepsTotal: 2,
			steps: [
				{ index: 0, agent: "scout", label: "done-scout", status: "complete" },
				{ index: 1, agent: "worker", label: "pending-worker", status: "pending" },
			],
		};
		const text = buildWidgetLines([
			group,
			{ asyncId: "overflow-1", asyncDir: "/tmp/overflow-1", status: "running", agents: ["one"] },
			{ asyncId: "overflow-2", asyncDir: "/tmp/overflow-2", status: "running", agents: ["two"] },
			{ asyncId: "overflow-3", asyncDir: "/tmp/overflow-3", status: "running", agents: ["three"] },
			{ asyncId: "overflow-4", asyncDir: "/tmp/overflow-4", status: "running", agents: ["four"] },
		], theme, 220).join("\n");

		assert.equal((text.match(/parallel group/g) ?? []).length, 1);
		assert.match(text, /1\/2 done/);
		assert.match(text, /done-scout.*complete/);
		assert.match(text, /pending-worker.*pending/);
		assert.match(text, /\+1 more \(1 running\)/);
	});

	it("shows peak context usage and falls back to token usage without a limit", () => {
		const step = {
			index: 0,
			agent: "reviewer",
			status: "running" as const,
			tokens: { input: 31_000, output: 10_000, total: 44_000, window: 31_000, windowPeak: 32_000 },
		};
		const withLimit = buildWidgetLines([{
			asyncId: "run-context",
			asyncDir: "/tmp/context",
			status: "running" as const,
			mode: "single" as const,
			agents: ["reviewer"],
			steps: [{ ...step, contextLimit: 128_000 }],
		}], theme, 180).join("\n");
		assert.match(withLimit, /ctx 32k\/128k \(25%\)/);

		const withoutLimit = buildWidgetLines([{
			asyncId: "run-context-fallback",
			asyncDir: "/tmp/context-fallback",
			status: "running" as const,
			mode: "single" as const,
			agents: ["reviewer"],
			steps: [step],
		}], theme, 180).join("\n");
		assert.match(withoutLimit, /31k window · 44k spent/);
		assert.doesNotMatch(withoutLimit, /ctx 32k\/128k/);
	});

	it("renders a compact component widget for three active parallel agents without core truncation", () => {
		const now = Date.now();
		const ui = createUiContext();
		renderWidget(ui.ctx as never, [{
			asyncId: "run-1",
			asyncDir: "/tmp/1",
			status: "running",
			mode: "parallel",
			agents: ["reviewer", "reviewer", "reviewer"],
			activeParallelGroup: true,
			runningSteps: 3,
			completedSteps: 0,
			stepsTotal: 3,
			updatedAt: now,
			steps: [
				{ index: 0, agent: "reviewer", status: "running", lastActivityAt: now, turnCount: 5, toolCount: 18, tokens: { input: 30_000, output: 10_000, cache: 4_000, total: 44_000 } },
				{ index: 1, agent: "reviewer", status: "running", lastActivityAt: now - 2000, turnCount: 4, toolCount: 13, tokens: { input: 16_000, output: 4_000, cache: 2_000, total: 22_000 } },
				{ index: 2, agent: "reviewer", status: "running", currentTool: "grep", currentToolStartedAt: now - 1000, turnCount: 3, toolCount: 11, tokens: { input: 14_000, output: 3_000, cache: 2_000, total: 19_000 } },
			],
		}]);
		const widget = ui.widgets.at(-1);
		assert.equal(typeof widget, "function", "renderWidget should install a component widget, not a capped string-array widget");
		const lines = (widget as (_tui: unknown, widgetTheme: typeof theme) => { render(width: number): string[] })(undefined, theme).render(180).map((line) => line.trimEnd());
		const text = lines.join("\n");
		assert.match(text, /async subagent parallel \(3\) · background/);
		assert.match(text, /parallel group · 3 agents running · 0\/3 done/);
		assert.match(text, /Agent 1\/3: reviewer · running · ⟳ 5 · 18 tool uses · 44k token · active now/);
		assert.match(text, /Agent 2\/3: reviewer · running · ⟳ 4 · 13 tool uses · 22k token · active 2s ago/);
		assert.match(text, /Agent 3\/3: reviewer · running · ⟳ 3 · 11 tool uses · 19k token · grep \| 1\.0s/);
		assert.match(text, /Press the expand key for live detail/);
		assert.doesNotMatch(text, /widget truncated/);
		assert.ok(lines.length <= 10, "collapsed component should stay under Pi's string-widget cap even though it bypasses it");
	});

	it("keeps reported progress in compact mounted parallel rows", () => {
		resetWidgetLayout();
		withStdoutSize(80, 120, () => {
			const ui = createUiContext();
			const steps = [
				{ index: 0, agent: "reviewer", status: "running", workflowKey: "review", description: "Review the implementation", outputName: "review.md", progressText: "Checking the changed paths", currentTool: "read", currentToolStartedAt: Date.now() },
				{ index: 1, agent: "tester", status: "running", workflowKey: "tests", description: "Run the focused tests", outputName: "tests.md", progressText: "Running integration checks", currentTool: "bash", currentToolStartedAt: Date.now() },
				{ index: 2, agent: "linter", status: "complete", workflowKey: "lint", description: "Lint the changed files", outputName: "lint.md", progressText: "Finished linter report" },
			];
			renderWidget(ui.ctx as never, [{
				asyncId: "reported-progress-parallel",
				asyncDir: "/tmp/reported-progress-parallel",
				status: "running",
				mode: "parallel",
				agents: ["reviewer", "tester", "linter"],
				activeParallelGroup: true,
				runningSteps: 2,
				completedSteps: 1,
				stepsTotal: 3,
				steps,
			}]);

			const lines = renderWidgetLines(ui.widgets.at(-1), 120);
			const text = lines.join("\n");
			for (const progress of ["Checking the changed paths", "Running integration checks"]) assert.ok(text.includes(`progress: ${progress}`), text);
			assert.match(text, /task: Run the focused tests/);
			const reviewerRow = lines.findIndex((line) => line.includes("task: Review the implementation"));
			assert.match(lines[reviewerRow] ?? "", /· read/);
			assert.match(lines[reviewerRow + 1] ?? "", /progress: Checking the changed paths/);
			assert.ok(!text.includes("Finished linter report"), text);
			assert.match(text, /out:review\.md/);
			assert.match(text, /out:tests\.md/);
			for (const line of lines) assert.ok(visibleWidth(line) <= 120, `widget line exceeds render width: ${visibleWidth(line)}`);
		});
		resetWidgetLayout();
	});

	it("uses a bounded string-array snapshot widget in RPC mode", () => {
		const ui = createUiContext();
		(ui.ctx as { mode?: string }).mode = "rpc";
		renderWidget(ui.ctx as never, [{
			asyncId: "run-rpc",
			asyncDir: "/tmp/private-run-rpc",
			cwd: "/repo/private",
			status: "running",
			mode: "single",
			agents: ["worker"],
			currentTool: "bash",
			steps: [{ agent: "worker", status: "running", currentToolArgs: "private args" }],
		}]);

		const widget = ui.widgets.at(-1);
		assert.ok(Array.isArray(widget), "RPC mode should install a string-array widget payload");
		const [line] = widget as string[];
		assert.ok(line?.startsWith("PI_SUBAGENT_ASYNC_JSON:"));
		const snapshot = JSON.parse(line.slice("PI_SUBAGENT_ASYNC_JSON:".length));
		assert.equal(snapshot.kind, "pi-subagents.async-status-snapshot");
		assert.equal(snapshot.version, 1);
		assert.equal(snapshot.runs[0].id, "run-rpc");
		assert.equal(JSON.stringify(snapshot).includes("/tmp/private-run-rpc"), false);
		assert.equal(JSON.stringify(snapshot).includes("private args"), false);
	});

	it("honors the component render width instead of the terminal width", () => {
		resetWidgetLayout();
		withStdoutSize(50, 120, () => {
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [{
				asyncId: "run-narrow",
				asyncDir: "/tmp/pi-subagents-uid-1000/async-subagent-runs/call_with_a_long_identifier",
				status: "running",
				mode: "parallel",
				agents: ["correctness", "tests-maintainability"],
				activeParallelGroup: true,
				runningSteps: 2,
				completedSteps: 0,
				stepsTotal: 2,
				steps: [
					{ index: 0, agent: "correctness", status: "running" },
					{ index: 1, agent: "tests-maintainability", status: "running" },
				],
			}]);

			const widget = ui.widgets.at(-1);
			for (const width of [0, 1, 2, 3, 74]) {
				const lines = renderWidgetLines(widget, width);
				assert.ok(lines.length > 0);
				for (const line of lines) {
					assert.ok(visibleWidth(line) <= width, `widget line exceeds render width: ${visibleWidth(line)} > ${width}`);
				}
			}
		});
		resetWidgetLayout();
	});

	it("re-decides the crowded card's layout when runs leave the current terminal session", () => {
		resetWidgetLayout();
		withStdoutSize(30, 120, () => {
			const now = 20_000;
			const crowdedJobs = Array.from({ length: 3 }, (_, jobIndex) => ({
				asyncId: `run-${jobIndex + 1}`,
				asyncDir: `/tmp/run-${jobIndex + 1}`,
				status: "running",
				mode: "parallel",
				agents: ["scout", "reviewer"],
				activeParallelGroup: true,
				runningSteps: 2,
				completedSteps: 0,
				stepsTotal: 2,
				updatedAt: now + jobIndex,
				steps: [
					{ index: 0, agent: "scout", status: "running", currentTool: "read", currentToolStartedAt: now - 1000 },
					{ index: 1, agent: "reviewer", status: "running", currentTool: "grep", currentToolStartedAt: now - 2000 },
				],
			}));
			const ui = createUiContext();

			renderWidget(ui.ctx as never, crowdedJobs);
			const crowdedLines = renderWidgetLines(ui.widgets.at(-1));
			assert.equal(crowdedLines.length, 4, "the crowded progressive card locks to its content rows");
			assert.equal(crowdedLines.filter((line) => line.trim() === "").length, 0);
			assert.match(crowdedLines.join("\n"), /Async agents · 6 agents running/);

			renderWidget(ui.ctx as never, [{
				...crowdedJobs[0]!,
				status: "complete",
				runningSteps: 0,
				completedSteps: 2,
				steps: [
					{ index: 0, agent: "scout", status: "complete" },
					{ index: 1, agent: "reviewer", status: "complete" },
				],
			}]);
			const settledLines = renderWidgetLines(ui.widgets.at(-1));
			assert.equal(settledLines.length, 5, "with one run left, the card re-decides and shows its detail rows");
			assert.equal(settledLines.filter((line) => line.trim() === "").length, 0);
			assert.match(settledLines.join("\n"), /async subagent parallel \(2\) · background/);
			assert.match(settledLines.join("\n"), /parallel group · 2\/2 done/);

			renderWidget(ui.ctx as never, []);
			renderWidget(ui.ctx as never, [{ asyncId: "small", asyncDir: "/tmp/small", status: "running", agents: ["worker"], currentTool: "read" }]);
			const resetLines = renderWidgetLines(ui.widgets.at(-1));
			assert.ok(resetLines.length < 4, `clearing the widget starts a fresh layout session, got ${resetLines.length}`);
		});
		resetWidgetLayout();
	});

	it("counts unloaded workflow children and step-less parallel runs like FleetView in the progressive header", () => {
		resetWidgetLayout();
		// FleetView counts only loaded workflow children, and synthesizes steps from `agents` for step-less runs.
		const solo = { asyncId: "solo", asyncDir: "/tmp/solo", mode: "single", agents: ["worker"], status: "running", currentTool: "bash" };
		const cases = [
			{ expected: "1 agent running", job: { asyncId: "wf", asyncDir: "/tmp/wf", mode: "workflow", status: "running",
				steps: [0, 1, 2, 3].map((index) => ({ index, workflowKey: `lane-${index}`, runId: `unloaded-${index}`, agent: "scout", status: "running" })) } },
			{ expected: "3 agents running", job: { asyncId: "par", asyncDir: "/tmp/par", mode: "parallel", status: "running", agents: ["a", "b"] } },
			{ expected: "3 agents running", job: { asyncId: "par", asyncDir: "/tmp/par", mode: "parallel", status: "running", agents: ["a", "b"], steps: [], runningSteps: 2 } },
		];
		for (const { expected, job } of cases) {
			withStdoutSize(22, 120, () => {
				const ui = createUiContext();
				renderWidget(ui.ctx as never, [job, solo]);
				assert.match(renderWidgetLines(ui.widgets.at(-1), 120)[0] ?? "", new RegExp(`Async agents · ${expected}`), `${job.asyncId} header should say ${expected}`);
			});
			resetWidgetLayout();
		}
	});

	it("keeps medium terminal progressive fallback within the compact cap", () => {
		resetWidgetLayout();
		withStdoutSize(50, 120, () => {
			const ui = createUiContext();
			const jobs = [{
				asyncId: "run-wide",
				asyncDir: "/tmp/run-wide",
				status: "running",
				mode: "parallel",
				agents: Array.from({ length: 40 }, (_, index) => `agent-${index}`),
				activeParallelGroup: true,
				runningSteps: 40,
				completedSteps: 0,
				stepsTotal: 40,
				steps: Array.from({ length: 40 }, (_, index) => ({ index, agent: `agent-${index}`, status: "running", currentTool: "read" })),
			}];

			renderWidget(ui.ctx as never, jobs);
			const lines = renderWidgetLines(ui.widgets.at(-1));
			assert.ok(lines.length <= 14, `progressive card should stay within the compact cap, got ${lines.length}`);
			assert.equal(lines.filter((line) => line.trim() === "").length, 0, "progressive card should not pad with blank rows");
			assert.match(lines.join("\n"), /parallel · running/);
		});
		resetWidgetLayout();
	});

	it("shows workflow lanes instead of blank rows in the progressive card (#2578)", () => {
		resetWidgetLayout();
		withStdoutSize(36, 120, () => {
			const lanes = ["lane-1", "lane-2", "lane-3", "lane-4"].map((key) => ({
				asyncId: `child-${key}`, asyncDir: `/tmp/${key}`, parentWorkflowRunId: "wf", workflowKey: key,
				mode: "single", agents: ["scout"], status: "running", currentTool: "read",
			}));
			const workflow = { asyncId: "wf", asyncDir: "/tmp/wf", mode: "workflow", status: "running",
				steps: lanes.map((lane, index) => ({ index, workflowKey: lane.workflowKey, runId: lane.asyncId, agent: "scout", status: "running" })) };
			const single = { asyncId: "solo", asyncDir: "/tmp/solo", mode: "single", agents: ["worker"], status: "running", currentTool: "bash" };
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [workflow, ...lanes, single]);
			const lines = renderWidgetLines(ui.widgets.at(-1), 120);
			assert.match(lines[0] ?? "", /Async agents · 5 agents running/, "4 workflow lanes plus 1 single run, matching FleetView's active agent count");
			assert.equal(lines.filter((line) => line.trim() === "").length, 0, lines.join("\n"));
			assert.equal(lines.length, 7, "header, workflow, four lanes, single run");
			for (const key of ["lane-1", "lane-2", "lane-3", "lane-4"]) assert.match(lines.join("\n"), new RegExp(`${key} · scout`));

			const extra = { asyncId: "solo-2", asyncDir: "/tmp/solo-2", mode: "single", agents: ["reviewer"], status: "running", currentTool: "grep" };
			renderWidget(ui.ctx as never, [workflow, ...lanes, single, extra]);
			const grown = renderWidgetLines(ui.widgets.at(-1), 120);
			assert.equal(grown.length, lines.length, "a job started before the next relock keeps the locked height");
			assert.equal(grown.filter((line) => line.trim() === "").length, 0, grown.join("\n"));
			assert.match(grown.join("\n"), /reviewer · running/);
		});
		resetWidgetLayout();
	});

	it("grows a content-sized progressive card when a job starts before the next relock", () => {
		resetWidgetLayout();
		withStdoutSize(30, 120, () => {
			const wide = {
				asyncId: "run-wide", asyncDir: "/tmp/run-wide", status: "running", mode: "parallel",
				agents: Array.from({ length: 40 }, (_, index) => `agent-${index}`), activeParallelGroup: true,
				runningSteps: 40, completedSteps: 0, stepsTotal: 40,
				steps: Array.from({ length: 40 }, (_, index) => ({ index, agent: `agent-${index}`, status: "running", currentTool: "read" })),
			};
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [wide]);
			assert.equal(renderWidgetLines(ui.widgets.at(-1)).length, 2, "one job locks a two-row progressive card");

			const late = { asyncId: "run-late", asyncDir: "/tmp/run-late", status: "running", mode: "single", agents: ["reviewer"], currentTool: "grep" };
			renderWidget(ui.ctx as never, [wide, late]);
			const grown = renderWidgetLines(ui.widgets.at(-1));
			const text = grown.join("\n");
			assert.equal(grown.length, 3, text);
			assert.match(text, /parallel · running/);
			assert.match(text, /reviewer · running/);
			assert.doesNotMatch(text, /\+\d+ more/);
			assert.equal(grown.filter((line) => line.trim() === "").length, 0, text);

			renderWidget(ui.ctx as never, [wide, { ...late, status: "complete", currentTool: undefined }]);
			assert.equal(renderWidgetLines(ui.widgets.at(-1)).length, 3, "a finished job that is still listed keeps the grown height");

			renderWidget(ui.ctx as never, [wide]);
			assert.equal(renderWidgetLines(ui.widgets.at(-1)).length, 2, "the card shrinks once the finished job leaves the list");
		});
		resetWidgetLayout();
	});

	it("returns to the detailed layout when root jobs leave a crowded card (#2651)", () => {
		const singles = Array.from({ length: 6 }, (_, index) => ({
			asyncId: `solo-${index}`, asyncDir: `/tmp/solo-${index}`, mode: "single", agents: ["worker"], status: "running", currentTool: "read",
		}));
		const lanes = ["lane-1", "lane-2", "lane-3", "lane-4"].map((key) => ({
			asyncId: `child-${key}`, asyncDir: `/tmp/${key}`, parentWorkflowRunId: "wf", workflowKey: key,
			mode: "single", agents: ["scout"], status: "running", currentTool: "read",
		}));
		const workflow = { asyncId: "wf", asyncDir: "/tmp/wf", mode: "workflow", status: "running",
			steps: lanes.map((lane, index) => ({ index, workflowKey: lane.workflowKey, runId: lane.asyncId, agent: "scout", status: "running" })) };
		const single = singles[0]!;
		for (const { rows, before, after } of [
			{ rows: 26, before: singles, after: [single] },
			{ rows: 36, before: [workflow, ...lanes, single], after: [single] },
		]) {
			resetWidgetLayout();
			withStdoutSize(rows, 120, () => {
				const ui = createUiContext();
				renderWidget(ui.ctx as never, before);
				assert.equal(renderWidgetLines(ui.widgets.at(-1), 120).length, 7, `${rows} rows: progressive card before jobs leave`);
				for (let pass = 0; pass < 2; pass++) {
					renderWidget(ui.ctx as never, after);
					const lines = renderWidgetLines(ui.widgets.at(-1), 120);
					// The compact card was what eight jobs needed; with one left, the terminal has room for its detail rows.
					assert.equal(lines.length, 3, `${rows} rows, pass ${pass}: ${lines.join("\n")}`);
					assert.match(lines[0]!.trimEnd(), /^ async subagent worker · background$/);
					assert.match(lines[2]!.trimEnd(), /^ +⎿ +read$/);
					assert.equal(lines.filter((line) => line.trim() === "").length, 0, lines.join("\n"));
				}
			});
		}
		resetWidgetLayout();
	});

	it("keeps the progressive height when content shrinks but every root job remains", () => {
		resetWidgetLayout();
		withStdoutSize(36, 120, () => {
			const lanes = ["lane-1", "lane-2", "lane-3", "lane-4"].map((key) => ({
				asyncId: `child-${key}`, asyncDir: `/tmp/${key}`, parentWorkflowRunId: "wf", workflowKey: key,
				mode: "single", agents: ["scout"], status: "running", currentTool: "read",
			}));
			const steps = lanes.map((lane, index) => ({ index, workflowKey: lane.workflowKey, runId: lane.asyncId, agent: "scout", status: "running" }));
			const workflow = { asyncId: "wf", asyncDir: "/tmp/wf", mode: "workflow", status: "running", steps };
			const single = { asyncId: "solo", asyncDir: "/tmp/solo", mode: "single", agents: ["worker"], status: "running", currentTool: "bash" };
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [workflow, ...lanes, single]);
			assert.equal(renderWidgetLines(ui.widgets.at(-1), 120).length, 7);

			renderWidget(ui.ctx as never, [{ ...workflow, steps: steps.slice(0, 2) }, lanes[0]!, lanes[1]!, single]);
			const lines = renderWidgetLines(ui.widgets.at(-1), 120);
			assert.equal(lines.length, 7, "dropping two lanes with the same root jobs keeps the locked height");
			assert.doesNotMatch(lines.join("\n"), /lane-3/);
		});
		resetWidgetLayout();
	});

	it("selects the current flat-indexed member from a collapsed parallel group", () => {
		resetWidgetLayout();
		withStdoutSize(22, 120, () => {
			const parallelGroupJob = {
				asyncId: "run-parallel-slice",
				asyncDir: "/tmp/run-parallel-slice",
				status: "running",
				mode: "chain",
				agents: ["producer", "reviewer", "worker"],
				activeParallelGroup: true,
				currentStep: 3,
				chainStepCount: 2,
				parallelGroups: [{ start: 2, count: 2, stepIndex: 1 }],
				steps: [
					{ index: 2, agent: "reviewer", status: "complete", label: "First parallel member", description: "First member task", phase: "first-phase", workflowKey: "first-ref", outputName: "first.md" },
					{ index: 3, agent: "worker", status: "running", label: "Current parallel member", description: "Current member task", phase: "current-phase", workflowKey: "current-ref", outputName: "current.md" },
				],
			};
			const direct = projectAsyncLane(parallelGroupJob);
			assert.equal(direct?.label, "Current parallel member — Current member task");
			assert.equal(direct?.role, "worker");
			assert.equal(direct?.phase, "current-phase");
			assert.equal(direct?.output, "current.md");
			assert.equal(direct?.ref, "current-ref");

			const ui = createUiContext();
			renderWidget(ui.ctx as never, [parallelGroupJob, {
				asyncId: "run-parallel-sibling",
				asyncDir: "/tmp/run-parallel-sibling",
				status: "running",
				mode: "single",
				agents: ["sibling"],
				currentTool: "read",
			}]);
			const lines = renderWidgetLines(ui.widgets.at(-1));
			const text = lines.join("\n");
			assert.match(text, /Current parallel member — Current member task/);
			assert.doesNotMatch(text, /First parallel member — First member task/);
		});
		resetWidgetLayout();
	});

	it("renders loaded workflow lanes without normal-running bottleneck noise", () => {
		resetWidgetLayout();
		withStdoutSize(30, 120, () => {
			const stageKeys = ["scope-scout", "red-tests", "label-helpers", "summary-title", "detail-row", "tiers-noise", "validation", "minimality-challenge", "fresh-review"];
			const nodeIds = stageKeys.map((key) => `issue-1695.${key}`);
			const statuses = stageKeys.map((_, index) => index < 7 ? "completed" : index === 7 ? "running" : "pending");
			const workflowGraph = {
				runId: "workflow-1695",
				mode: "workflow",
				phases: stageKeys.map((title, index) => ({ title, nodeIds: [nodeIds[index]!] })),
				nodes: stageKeys.map((key, index) => ({
					id: nodeIds[index],
					kind: "step",
					agent: index === 0 ? "scout" : "worker",
					label: key,
					status: statuses[index],
					flatIndex: index,
					stepIndex: index,
				})),
				currentNodeId: nodeIds[7],
			};
			const job = {
				asyncId: "workflow-1695",
				asyncDir: "/tmp/workflow-1695",
				status: "running",
				mode: "workflow",
				agents: ["scout", "worker"],
				currentStep: 7,
				stepsTotal: stageKeys.length,
				updatedAt: 200,
				workflowGraph,
				steps: stageKeys.slice(0, 8).map((key, index) => ({
					index,
					agent: index === 0 ? "scout" : "worker",
					status: statuses[index],
					label: key,
					workflowKey: nodeIds[index],
					phase: "issue-1695",
					description: `${key} task`,
					outputName: `${key}.md`,
					...(index < 3 ? { lastActivityAt: 100 } : { currentTool: "read", currentToolStartedAt: 190, lastActivityAt: 195 }),
				})),
			};
			const lines = buildWidgetLines([job], theme, 220);
			const text = lines.join("\n");
			assert.match(text, /async workflow: workflow ─ background/);
			assert.match(text, /^\s+7\/9 done · 1 active · 1 queued/m);
			assert.match(text, /issue-1695\.minimality-challenge · worker · active/);
			assert.match(text, /issue-1695\.fresh-review · worker · queued/);
			assert.doesNotMatch(text, /bottleneck ·/);
			assert.match(text, /Press the expand key for details/);
			assert.ok(lines.length <= 10, text);
			assert.match(text, /… 3 earlier done/);
			assert.doesNotMatch(text, /scope-scout/);
			assert.match(text, /issue-1695\.validation · worker/);
			assert.doesNotMatch(text, /Step \d+\/9|task:|workspace:|out(?:put)?:|next:/i);
		});
		resetWidgetLayout();
	});

	it("renders one row per workflow lane in the expanded card, with the live child as its detail", () => {
		const parent = {
			asyncId: "wf-once", asyncDir: "/tmp/wf-once", mode: "workflow", status: "running",
			description: "One row per lane", startedAt: 1_000, updatedAt: 400_000, turnCount: 12,
			steps: [
				{ index: 0, workflowKey: "scan", agent: "scout", label: "Scan the tree", status: "complete", durationMs: 4_000, toolCount: 6, description: "Scan the tree" },
				{ index: 1, workflowKey: "fix", agent: "worker", label: "Apply the fix", status: "running", runId: "child-fix", description: "Apply the fix" },
				{ index: 2, workflowKey: "gate", agent: "reviewer", label: "Review the fix", status: "failed", durationMs: 9_000, error: "review rejected the diff" },
			],
		};
		const child = {
			asyncId: "child-fix", asyncDir: "/tmp/child-fix", parentWorkflowRunId: "wf-once", workflowKey: "fix",
			mode: "single", agents: ["worker"], status: "running", startedAt: 30_000, updatedAt: 390_000,
			turnCount: 20, toolCount: 31, currentTool: "edit", currentToolArgs: "src/app.ts",
			steps: [{ index: 0, agent: "worker", label: "Apply the fix", status: "running", currentTool: "edit", currentToolArgs: "src/app.ts", currentToolStartedAt: 380_000, turnCount: 20, toolCount: 31, recentOutput: ["patched handler"] }],
		};

		const text = buildWidgetLines([parent, child], theme, 180, true).join("\n");
		for (const key of ["scan", "fix", "gate"]) {
			assert.equal((text.match(new RegExp(`^\\s*[├└]─ ${key} `, "gm")) ?? []).length, 1, `one row for ${key}:\n${text}`);
		}
		assert.doesNotMatch(text, /Checklist \d+\/\d+ done/, "the stats line owns the counts");
		assert.doesNotMatch(text, /Step \d+\/\d+:/, "step rows must not repeat the lanes");
		assert.equal((text.match(/1\/3 done · 1 active · 1 failed/g) ?? []).length, 1, text);
		// The live child is the lane's detail, not a second card at another indent.
		assert.doesNotMatch(text, /async subagent/, text);
		assert.match(text, /⎿ {2}edit: src\/app\.ts/, text);
		assert.match(text, /error: review rejected the diff/, "the failed lane keeps its diagnostic");
		assert.doesNotMatch(text, /output:.*child-fix.*output-0\.log[\s\S]*child-fix/, "one output line for the lane");
	});

	it("keeps a lane with several stages on one row, with the state of its unfinished stage", () => {
		const parent = {
			asyncId: "wf-multi", asyncDir: "/tmp/wf-multi", mode: "workflow", status: "running", description: "multi-stage", startedAt: 1_000, updatedAt: 200_000,
			preflight: { version: 1, coverage: "full", lanes: [{ key: "alpha", mode: "mutation", decision: "alpha" }, { key: "beta", mode: "mutation", decision: "beta" }] },
			steps: [
				{ index: 0, workflowKey: "alpha.writer", agent: "worker", label: "alpha writer", status: "complete", runId: "run-aw", durationMs: 10_000 },
				{ index: 1, workflowKey: "alpha.challenge", agent: "reviewer", label: "alpha challenge", status: "running", runId: "run-ac" },
				{ index: 2, workflowKey: "beta.writer", agent: "worker", label: "beta writer", status: "running", runId: "run-bw" },
			],
		};
		const child = (asyncId: string, workflowKey: string, status: string, agent: string) => ({
			asyncId, asyncDir: `/tmp/${asyncId}`, parentWorkflowRunId: "wf-multi", workflowKey, mode: "single", agents: [agent], status, startedAt: 100_000, updatedAt: 150_000,
			steps: [{ index: 0, agent, label: workflowKey, status: status === "complete" ? "complete" : "running", turnCount: 3, toolCount: 4 }],
		});
		const text = buildWidgetLines([parent, child("run-aw", "alpha.writer", "complete", "worker"), child("run-ac", "alpha.challenge", "running", "reviewer"), child("run-bw", "beta.writer", "running", "worker")], theme, 160, true).join("\n");

		for (const key of ["alpha", "beta"]) {
			assert.equal((text.match(new RegExp(`^\\s*[├└]─ ${key} `, "gm")) ?? []).length, 1, `one row for ${key}:\n${text}`);
		}
		assert.doesNotMatch(text, /[├└]─ alpha\.\w+ /, `a stage of lane alpha must not get its own row:\n${text}`);
		assert.match(text, new RegExp(`[├└]─ alpha ${runningGlyphPattern} worker, reviewer · active`), `lane alpha is still running:\n${text}`);
		assert.match(text, /alpha\.challenge · reviewer · active/, `the running stage is named under its lane:\n${text}`);
	});

	it("keeps the current tool and recent output of a running lane that has no child run of its own", () => {
		const workflow = {
			asyncId: "wf-act", asyncDir: "/tmp/wf-act", mode: "workflow", status: "running", description: "activity", startedAt: 1_000, updatedAt: 100_000,
			steps: [
				{ index: 0, workflowKey: "impl", agent: "worker", label: "impl", status: "running", turnCount: 5, toolCount: 9, currentTool: "bash", currentToolArgs: "npm run build", currentToolStartedAt: 97_000, recentOutput: ["compiling 42 files"] },
				{ index: 1, workflowKey: "rev", agent: "reviewer", label: "rev", status: "complete", durationMs: 1_000 },
			],
		};
		const text = buildWidgetLines([workflow], theme, 160, true).join("\n");
		assert.equal((text.match(/^\s*[├└]─ impl /gm) ?? []).length, 1, text);
		assert.match(text, /⎿ {2}bash: npm run build/, `the current tool stays visible:\n${text}`);
		assert.match(text, /compiling 42 files/, `the recent output stays visible:\n${text}`);
	});

	it("keeps nested subagent rows under the lane, with or without a child run", () => {
		const nested = (id: string, parent: string, agent: string) => [{ id, parentRunId: parent, parentStepIndex: 0, depth: 1, path: [{ runId: parent, stepIndex: 0 }], state: "running", agent, lastUpdate: 90_000 }];
		const inStep = {
			asyncId: "wf-n2", asyncDir: "/tmp/wf-n2", mode: "workflow", status: "running", description: "nested in step", startedAt: 1_000, updatedAt: 100_000,
			steps: [
				{ index: 0, workflowKey: "impl", agent: "worker", label: "impl", description: "implement it", status: "running", children: nested("nested-a", "wf-n2", "step-scout") },
				{ index: 1, workflowKey: "rev", agent: "reviewer", label: "rev", status: "pending" },
			],
			nestedChildren: nested("nested-w", "wf-n2", "workflow-scout"),
		};
		const stepText = buildWidgetLines([inStep], theme, 160, true).join("\n");
		assert.match(stepText, /↳ .*step-scout · running/, `nested run of a workflow step:\n${stepText}`);
		assert.match(stepText, /↳ .*workflow-scout · running/, `nested run of the workflow itself:\n${stepText}`);

		const parent = {
			asyncId: "wf-m2", asyncDir: "/tmp/wf-m2", mode: "workflow", status: "running", description: "nested under child", startedAt: 1_000, updatedAt: 100_000,
			steps: [{ index: 0, workflowKey: "impl", agent: "worker", label: "impl", status: "running", runId: "run-impl2" }],
		};
		const child = {
			asyncId: "run-impl2", asyncDir: "/tmp/run-impl2", parentWorkflowRunId: "wf-m2", workflowKey: "impl", mode: "single", agents: ["worker"], status: "running", startedAt: 10_000, updatedAt: 100_000,
			steps: [{ index: 0, agent: "worker", label: "impl", description: "implement it", status: "running", turnCount: 2, toolCount: 3, children: nested("nested-b", "run-impl2", "child-step-scout") }],
			nestedChildren: nested("nested-c", "run-impl2", "child-run-scout"),
		};
		const childText = buildWidgetLines([parent, child], theme, 160, true).join("\n");
		assert.match(childText, /↳ .*child-step-scout · running/, `nested run of the lane's child step:\n${childText}`);
		assert.match(childText, /↳ .*child-run-scout · running/, `nested run of the lane's child run:\n${childText}`);
	});

	it("prints a lane's task once and refers to the lane, not the workflow, when its child is live", () => {
		const parent = {
			asyncId: "92082ae8-wf", asyncDir: "/tmp/wf1", mode: "workflow", status: "running", description: "five lanes", startedAt: 1_000, updatedAt: 600_000,
			steps: [
				{ index: 0, workflowKey: "task-1", agent: "researcher", label: "lane a", description: "lane a work", status: "complete", durationMs: 60_000 },
				{ index: 1, workflowKey: "task-2", agent: "worker", label: "lane b", description: "lane b work", status: "running", runId: "child-b" },
			],
		};
		const child = {
			asyncId: "child-b", asyncDir: "/tmp/child-b", parentWorkflowRunId: "92082ae8-wf", workflowKey: "task-2", mode: "single", agents: ["worker"], status: "running", startedAt: 300_000, updatedAt: 600_000, turnCount: 30, toolCount: 40,
			steps: [{ index: 0, agent: "worker", label: "lane b", description: "lane b work", status: "running", currentTool: "bash", currentToolArgs: "npm test", currentToolStartedAt: 595_000, turnCount: 30, toolCount: 40 }],
		};
		const text = buildWidgetLines([parent, child], theme, 160, true).join("\n");
		assert.equal((text.match(/task: lane b/g) ?? []).length, 1, `one task line for the lane:\n${text}`);
		assert.match(text, /ref:task-2/, text);
		assert.doesNotMatch(text, /ref:92082ae8/, text);
	});

	it("keeps the lane line under a single agent's step row, folded and expanded", () => {
		const single = {
			asyncId: "single-1", asyncDir: "/tmp/single-1", mode: "single", agents: ["worker"], status: "running", startedAt: 1_000, updatedAt: 60_000,
			steps: [{ index: 0, agent: "worker", label: "Fix it", description: "Fix the bug in render", status: "running", turnCount: 4, toolCount: 7, currentTool: "bash", currentToolArgs: "npm test", currentToolStartedAt: 58_000 }],
		};
		for (const expanded of [false, true]) {
			const text = buildWidgetLines([single], theme, 160, expanded).join("\n");
			// `Step 1/1: worker · running` already gives the role and state; the lane line keeps the label.
			assert.match(text, /Step 1\/1: worker · running[^\n]*\n\s+Fix it — Fix the bug in render\n/, `${expanded ? "expanded" : "folded"}:\n${text}`);
			assert.doesNotMatch(text, /role:worker/);
		}
		// A generated session name starts with the agent, so the row shows it there.
		const named = { ...single, steps: [{ ...single.steps[0]!, sessionName: "worker: Fix it" }] };
		const namedText = buildWidgetLines([named], theme, 160, false).join("\n");
		assert.match(namedText, /Step 1\/1: worker: Fix it · running/, namedText);
		assert.doesNotMatch(namedText, /role:worker/, namedText);
	});

	it("marks the workflow's own state on its expanded card, even when every lane finished", () => {
		for (const [status, glyph] of [["failed", "✗"], ["stopped", "■"], ["paused", "■"], ["complete", "✓"], ["running", runningGlyphPattern]] as const) {
			const workflow = {
				asyncId: "wf-end", asyncDir: "/tmp/wf-end", mode: "workflow", status, description: "ended", startedAt: 1_000, updatedAt: 90_000,
				steps: [
					{ index: 0, workflowKey: "scan", agent: "scout", label: "Scan", status: "complete", durationMs: 4_000 },
					{ index: 1, workflowKey: "fix", agent: "worker", label: "Fix", status: "complete", durationMs: 9_000 },
				],
			};
			const lines = buildWidgetLines([workflow], theme, 160, true);
			assert.match(lines[1] ?? "", new RegExp(`^ {2}${glyph} id: wf-end · 2/2 done`), `${status}:\n${lines.join("\n")}`);
		}
	});

	it("gives a lane whose child runs several agents that child's totals, not its first agent's", () => {
		const parent = {
			asyncId: "wf-par", asyncDir: "/tmp/wf-par", mode: "workflow", status: "running", description: "fan out", startedAt: 1_000, updatedAt: 100_000,
			steps: [{ index: 0, workflowKey: "fan", agent: "fanner", label: "Fan out", status: "running", runId: "run-fan" }],
		};
		const child = {
			asyncId: "run-fan", asyncDir: "/tmp/run-fan", parentWorkflowRunId: "wf-par", workflowKey: "fan", mode: "parallel", agents: ["alpha", "beta"], status: "running",
			startedAt: 10_000, updatedAt: 100_000, toolCount: 960, totalTokens: { input: 1, output: 1, total: 9_000_000 },
			steps: [
				{ index: 0, agent: "alpha", label: "First half", status: "running", turnCount: 100, toolCount: 300, model: "openai/alpha-model", thinking: "high" },
				{ index: 1, agent: "beta", label: "Second half", status: "complete", turnCount: 101, toolCount: 660 },
			],
		};
		const lines = buildWidgetLines([parent, child], theme, 160, true);
		const row = lines.findIndex((line) => /[├└]─ fan /.test(line));
		const text = lines.join("\n");
		assert.doesNotMatch(lines[row] ?? "", /alpha-model/, `the first agent's model is not the lane's:\n${text}`);
		assert.equal(lines[row + 1]?.trim(), "⟳ 201 · 960 tool uses · 9M token", `the lane's spend is the child's total, with its agents' turns summed:\n${text}`);
		assert.ok(!lines.some((line) => /^ {4}⟳ 100 · 300 tool uses$/.test(line)), `the first agent's spend is not the lane's:\n${text}`);
		assert.match(text, /^ {6}├─ .*First half.*300 tool uses/m, `each agent row keeps its own stats, nested under the lane:\n${text}`);
	});

	it("keeps each lane's model, thinking level and session name", () => {
		const parent = {
			asyncId: "wf-model", asyncDir: "/tmp/wf-model", mode: "workflow", status: "running", description: "models", startedAt: 1_000, updatedAt: 100_000,
			steps: [
				{ index: 0, workflowKey: "solo", agent: "worker", sessionName: "solo-session", label: "Solo", status: "running", model: "openai/solo-model", thinking: "high", turnCount: 3 },
				{ index: 1, workflowKey: "kid", agent: "reviewer", label: "Kid", status: "running", runId: "run-kid" },
				{ index: 2, workflowKey: "done", agent: "scout", label: "Done", status: "complete", durationMs: 2_000, model: "openai/done-model", thinking: "low" },
			],
		};
		const child = {
			asyncId: "run-kid", asyncDir: "/tmp/run-kid", parentWorkflowRunId: "wf-model", workflowKey: "kid", mode: "single", agents: ["reviewer"], status: "running", context: "fork",
			startedAt: 10_000, updatedAt: 100_000,
			steps: [{ index: 0, agent: "reviewer", sessionName: "kid-session", label: "Kid", status: "running", context: "fork", model: "anthropic/kid-model", thinking: "medium", turnCount: 2 }],
		};
		const text = buildWidgetLines([parent, child], theme, 200, true).join("\n");
		assert.match(text, /[├└]─ solo \S+ solo-session \(worker\) \(openai\/solo-model · thinking high\) · active/, text);
		assert.match(text, /[├└]─ kid \S+ kid-session \(reviewer\) \[fork\] \(anthropic\/kid-model · thinking medium\) · active/, text);
		// A one-stage lane's row carries its badge, so the stage details under it don't repeat it.
		const kid = text.slice(text.search(/[├└]─ kid /), text.search(/[├└]─ done /));
		assert.equal(kid.match(/\[fork\]/g)?.length, 1, kid);
		assert.match(text, /[├└]─ done ✓ scout \(openai\/done-model · thinking low\)/, `a finished lane keeps its model on its row:\n${text}`);
	});

	it("drops a long lane model badge before the lane's state and facts", () => {
		const parent = {
			asyncId: "wf-narrow", asyncDir: "/tmp/wf-narrow", mode: "workflow", status: "running", description: "narrow", startedAt: 1_000, updatedAt: 100_000,
			steps: [{ index: 0, workflowKey: "kid", agent: "researcher", label: "Kid", status: "running", runId: "run-narrow" }],
		};
		const child = {
			asyncId: "run-narrow", asyncDir: "/tmp/run-narrow", parentWorkflowRunId: "wf-narrow", workflowKey: "kid", mode: "single", agents: ["researcher"], status: "running",
			startedAt: 10_000, updatedAt: 100_000, turnCount: 4,
			steps: [{ index: 0, agent: "researcher", label: "Kid", status: "running", model: "anthropic/claude-opus-4-5-20260501-super-long-model-name", thinking: "high", turnCount: 4, toolCount: 7, durationMs: 20_000 }],
		};

		const wide = buildWidgetLines([parent, child], theme, 200, true).join("\n");
		assert.match(wide, /researcher \(anthropic\/claude-opus-4-5-20260501-super-long-model-name · thinking high\) · active · ⟳ 4/, `a wide row keeps the badge:\n${wide}`);
		assert.match(wide, /^ {4}7 tool uses$/m, `a lane whose checklist has no tool count keeps the child's:\n${wide}`);

		const narrow = buildWidgetLines([parent, child], theme, 90, true).join("\n");
		assert.doesNotMatch(narrow, /claude-opus-4-5-20260501/, `a long badge is dropped first:\n${narrow}`);
		assert.match(narrow, /researcher · active · ⟳ 4/, `the state and facts outlive the badge:\n${narrow}`);
	});

	it("cuts a long parallel child label before the child's stats", () => {
		const longName = "review the whole render pipeline for width handling across every surface";
		const job = {
			asyncId: "par-long", asyncDir: "/tmp/par-long", mode: "parallel", status: "running", agents: ["reviewer", "scout"], startedAt: 1_000, updatedAt: 100_000,
			steps: [
				{ index: 0, agent: "reviewer", label: longName, sessionName: `reviewer: ${longName}`, status: "running", turnCount: 4, toolCount: 7, durationMs: 20_000 },
				{ index: 1, agent: "scout", status: "running", turnCount: 1, toolCount: 2, durationMs: 5_000 },
			],
		};
		for (const width of [80, 100]) {
			const row = buildWidgetLines([job], theme, width).find((line) => line.includes("├─"));
			assert.match(row ?? "", /running · ⟳ 4 · 7 tool uses · 20\.0s/, `${width} cols:\n${buildWidgetLines([job], theme, width).join("\n")}`);
		}
	});

	it("states a job's model, turns and tool uses once, on its only child row", () => {
		const job = {
			asyncId: "run-once", asyncDir: "/tmp/once", status: "failed", mode: "single", agents: ["reviewer"], stepsTotal: 1,
			startedAt: 1_000, updatedAt: 10_000, turnCount: 3, toolCount: 4,
			steps: [{ index: 0, agent: "reviewer", status: "failed", model: "openai/gpt-5.5", thinking: "high", turnCount: 3, toolCount: 4, durationMs: 9_000, error: "boom" }],
		};
		const text = buildWidgetLines([job], theme, 160).join("\n");
		assert.match(text, /Step 1\/1: reviewer \(openai\/gpt-5\.5 · thinking high\)/, `the child row carries the model:\n${text}`);
		assert.equal(text.match(/gpt-5\.5/g)?.length, 1, `the model is stated once:\n${text}`);
		assert.equal(text.match(/⟳ 3/g)?.length, 1, `the turn count is stated once:\n${text}`);
		assert.equal(text.match(/4 tool uses/g)?.length, 1, `the tool count is stated once:\n${text}`);
	});

	it("sums a job row's turns across lanes and states none when a lane's count is unknown", () => {
		const lane = (index: number, turns: number | undefined) => ({ index, agent: "reviewer", status: "running", description: `Slice ${index + 1}`, turnCount: turns, toolCount: 14, durationMs: 18_000 });
		const job = (turns: Array<number | undefined>) => ({
			asyncId: "run-sum", asyncDir: "/tmp/sum", status: "running", mode: "parallel", agents: ["reviewer", "reviewer", "reviewer"],
			activeParallelGroup: true, runningSteps: 3, completedSteps: 0, stepsTotal: 3, startedAt: 82_000, updatedAt: 100_000,
			// The runner publishes the busiest child's turns, never a total.
			turnCount: 5, toolCount: 42, steps: turns.map((count, index) => lane(index, count)),
		});

		const summed = buildWidgetLines([job([5, 4, 3])], theme, 140).join("\n");
		assert.match(summed, /⟳ 12 · 42 tool uses/, `the row states the lane totals:\n${summed}`);
		assert.doesNotMatch(summed, /⟳ 5 · 42 tool uses/, `the runner's max is not presented as a total:\n${summed}`);

		const unknown = buildWidgetLines([job([5, undefined, 3])], theme, 140).join("\n");
		assert.doesNotMatch(unknown.split("\n")[1] ?? "", /⟳/, `an unknown lane suppresses the row's turn count:\n${unknown}`);
	});

	it("states no job turn total while a chain's parallel group runs, since the job holds only that group's steps", () => {
		// Chain: step 1 took 5 turns and 7 tool uses; the active group's three lanes are at 2 turns and 3 tool uses each.
		const lane = (index: number) => ({ index, agent: "worker", status: "running", turnCount: 2, toolCount: 3, durationMs: 9_000 });
		const job = {
			asyncId: "run-group", asyncDir: "/tmp/group", status: "running", mode: "chain", agents: ["worker", "worker", "worker"], chainStepCount: 2, currentStep: 1,
			parallelGroups: [{ start: 1, count: 3, stepIndex: 1 }], hasParallelGroups: true, activeParallelGroup: true, stepsTotal: 3, runningSteps: 3, completedSteps: 0,
			startedAt: 1_000, updatedAt: 100_000, turnCount: 5, toolCount: 16, totalTokens: { input: 1, output: 1, total: 40_000 }, steps: [lane(1), lane(2), lane(3)],
		};
		const other = { asyncId: "run-other", asyncDir: "/tmp/other", status: "running", mode: "single", agents: ["w"], startedAt: 1, updatedAt: 100_000, steps: [{ index: 0, agent: "w", status: "running" }] };
		for (const jobs of [[job], [job, other]]) {
			const lines = buildWidgetLines(jobs, theme, 140);
			const row = lines.find((line) => /chain · step 2\/2/.test(line)) ?? "";
			assert.match(row, /16 tool uses · 40k token/, `the job row keeps its run-wide stats:\n${lines.join("\n")}`);
			assert.doesNotMatch(row, /⟳/, `the group's slice is not presented as the chain's turn total:\n${lines.join("\n")}`);
		}
	});

	it("states a lane's turns as a sum of its agents, not the busiest one", () => {
		const parent = {
			asyncId: "wf-turns", asyncDir: "/tmp/wf-turns", mode: "workflow", status: "running", description: "turns", startedAt: 1_000, updatedAt: 100_000,
			steps: [{ index: 0, workflowKey: "fan", agent: "fanner", label: "Fan out", status: "running", runId: "run-fan-turns" }],
		};
		const child = {
			asyncId: "run-fan-turns", asyncDir: "/tmp/fan-turns", parentWorkflowRunId: "wf-turns", workflowKey: "fan", mode: "parallel", agents: ["a", "b", "c"], status: "running",
			startedAt: 70_000, updatedAt: 100_000, toolCount: 42, totalTokens: { input: 1, output: 1, total: 9_000 },
			// The runner publishes the busiest child's turns, never a total.
			turnCount: 5,
			steps: [0, 1, 2].map((index) => ({ index, agent: "abc"[index], status: "running", description: `Slice ${index + 1}`, turnCount: 5 - index, toolCount: 14, durationMs: 18_000 })),
		};
		const text = buildWidgetLines([parent, child], theme, 160, true).join("\n");
		assert.match(text, /⟳ 12 · 42 tool uses · 9\.0k token/, `the lane's turns are its agents' total:\n${text}`);
	});

	it("keeps a parallel row's model when only its trailing text is long", () => {
		const longTask = "Investigate every consumer of the checkout summary endpoint and report which callers pass a cart id the service cannot resolve";
		const step = (index: number) => ({ index, agent: "scout", status: "running", description: longTask, model: "openai/gpt-5.6", thinking: "medium", turnCount: 4, toolCount: 5, durationMs: 20_000, currentTool: "grep" });
		const job = {
			asyncId: "run-wide", asyncDir: "/tmp/wide", status: "running", mode: "parallel", agents: ["scout", "scout", "scout"],
			activeParallelGroup: true, runningSteps: 3, completedSteps: 0, stepsTotal: 3, startedAt: 80_000, updatedAt: 100_000,
			steps: [step(0), step(1), step(2)],
		};
		const text = buildWidgetLines([job], theme, 200).join("\n");
		assert.match(text, /Agent 1\/3: .*\(openai\/gpt-5\.6 · thinking medium\) · running/, `the badge survives a long task:\n${text}`);
	});

	it("states a workflow's own summed turns even when a lane never reported one", () => {
		const workflow = {
			asyncId: "wf-sum", asyncDir: "/tmp/wf-sum", mode: "workflow", status: "running", description: "sum", startedAt: 1_000, updatedAt: 100_000,
			// A workflow publishes the sum of its steps, not the busiest one.
			turnCount: 12, toolCount: 21,
			steps: [
				{ index: 0, workflowKey: "a", agent: "scout", label: "A", status: "complete", turnCount: 5, toolCount: 7, durationMs: 1_000 },
				{ index: 1, workflowKey: "b", agent: "scout", label: "B", status: "running", turnCount: 7, toolCount: 14, durationMs: 2_000 },
				// Failed before its first turn, so it carries no count at all.
				{ index: 2, workflowKey: "c", agent: "scout", label: "C", status: "failed" },
			],
		};
		const expanded = buildWidgetLines([workflow], theme, 160, true).join("\n");
		assert.match(expanded, /⟳ 12/, `the card states the workflow's own total:\n${expanded}`);

		const compact = buildWidgetLines([workflow], theme, 160).join("\n");
		assert.match(compact, /⟳ 12/, `the compact card states it too:\n${compact}`);
	});

	it("states a chat total's turn count as the sum of its rows", async () => {
		const { renderSubagentResult } = await import("../../src/tui/render.ts") as {
			renderSubagentResult: (result: unknown, options: { expanded: boolean }, widgetTheme: typeof theme) => { render(width: number): string[] };
		};
		const usage = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 4 };
		const result = {
			content: [],
			details: {
				mode: "parallel", context: "fresh",
				results: [
					{ index: 0, agent: "reviewer", task: "One", context: "fresh", exitCode: 0, usage, progress: { index: 0, agent: "reviewer", task: "One", status: "running", toolCount: 3, tokens: 900, durationMs: 1_000, turnCount: 4, recentTools: [], recentOutput: [] } },
					{ index: 1, agent: "reviewer", task: "Two", context: "fresh", exitCode: 0, usage },
				],
			},
		};

		const rows = renderSubagentResult(result, { expanded: true }, theme).render(200);
		assert.match(rows[0] ?? "", /⟳ 8/, `the header sums its children:\n${rows.join("\n")}`);
	});

	it("keeps an external runner, each stage's duration and the workflow's tokens", () => {
		const workflow = {
			asyncId: "wf-ext", asyncDir: "/tmp/wf-ext", mode: "workflow", status: "running", description: "external", startedAt: 1_000, updatedAt: 100_000,
			totalTokens: { input: 1, output: 1, total: 77_000_000 },
			preflight: { version: 1, coverage: "complete", lanes: [{ key: "alpha" }] },
			steps: [
				{ index: 0, workflowKey: "ext", agent: "codex", label: "External", status: "running", durationMs: 60_000, turnCount: 4, runner: { type: "external-cli" }, externalProcess: { startedAt: 1_000, durationMs: 42_000, stdoutPath: "/o", stderrPath: "/e" } },
				{ index: 1, workflowKey: "alpha.writer", agent: "worker", label: "Write", status: "complete", durationMs: 7_000 },
				{ index: 2, workflowKey: "alpha.check", agent: "reviewer", label: "Check", status: "failed", durationMs: 13_000, toolCount: 5 },
			],
		};
		const lines = buildWidgetLines([workflow], theme, 200, true);
		const text = lines.join("\n");
		assert.match(lines[1] ?? "", /77M token/, `the workflow's tokens stay on its stats line:\n${text}`);
		assert.match(text, /^ {4}external-cli · 42\.0s$/m, `the external runner and its own elapsed time:\n${text}`);
		assert.match(text, /[├└]─ ext .*⟳ 4/, `the lane row states the turn count its evidence line no longer repeats:\n${text}`);
		assert.match(text, /alpha\.check · reviewer · failed · 5 tool uses · 13\.0s/, `each unfinished stage keeps its own duration:\n${text}`);
	});

	it("keeps each stage's context chip on its own stage row", () => {
		const workflow = {
			asyncId: "wf-ctx", asyncDir: "/tmp/wf-ctx", mode: "workflow", status: "running", description: "mixed context", startedAt: 1_000, updatedAt: 100_000,
			preflight: { version: 1, coverage: "complete", lanes: [{ key: "alpha" }] },
			steps: [
				{ index: 0, workflowKey: "alpha.writer", agent: "worker", label: "Write", status: "complete", context: "fresh", durationMs: 7_000, error: "left a stub" },
				{ index: 1, workflowKey: "alpha.check", agent: "reviewer", label: "Check", status: "running", context: "fork", durationMs: 13_000 },
			],
		};
		const text = buildWidgetLines([workflow], theme, 200, true).join("\n");
		// Canonical order puts the context badge after the identity, and the stage's detail line does not repeat it.
		assert.match(text, /alpha\.writer · worker \[fresh\] · complete/, text);
		assert.match(text, /alpha\.check · reviewer \[fork\] · active/, text);
		const check = text.slice(text.indexOf("alpha.check"));
		assert.equal((check.split("\n").slice(0, 3).join("\n").match(/\[fork\]/g) ?? []).length, 1, check);
	});

	it("keeps what a finished lane still has to say: its error, an open gate or warning, a blocked acceptance", () => {
		const done = (key: string, index: number, extra: Record<string, unknown> = {}) => ({ index, workflowKey: key, agent: `agent-${key}`, label: `Lane ${key}`, status: "complete", durationMs: 1_000, ...extra });
		const parent = {
			asyncId: "wf-dp", asyncDir: "/tmp/wf-dp", mode: "workflow", status: "running", description: "done problems", startedAt: 1_000, updatedAt: 100_000,
			steps: [
				done("erred", 0, { error: "wrote a partial file" }),
				done("gated", 1, { acceptance: { status: "review-required" } }),
				done("watched", 2, { watchdog: { phase: "active", warnings: [{ id: "w1", severity: "blocker", importance: "high", message: "loop" }] } }),
				done("ok1", 3), done("ok2", 4), done("ok3", 5), done("ok4", 6), done("ok5", 7),
				done("rejected", 8, { runId: "run-rejected", acceptance: { status: "rejected" } }),
				done("reviewed", 9, { runId: "run-reviewed" }),
			],
		};
		const child = (key: string, extra: Record<string, unknown> = {}) => ({
			asyncId: `run-${key}`, asyncDir: `/tmp/run-${key}`, parentWorkflowRunId: "wf-dp", workflowKey: key, mode: "single", agents: [`agent-${key}`], status: "complete", startedAt: 10_000, updatedAt: 50_000,
			steps: [{ index: 0, agent: `agent-${key}`, label: `Lane ${key}`, status: "complete", ...extra }],
		});
		const lines = buildWidgetLines([parent, child("rejected"), child("reviewed", { review: { status: "blockers" } })], theme, 200, true);
		const text = lines.join("\n");
		assert.match(lines[1] ?? "", /9\/10 done · 1 blocked/, `a rejected acceptance is not done:\n${text}`);
		assert.match(text, /[├└]─ rejected ! /, text);
		assert.match(text, /[├└]─ erred ✓ [^\n]*\n {4}error: wrote a partial file/, text);
		assert.match(text, /[├└]─ gated ✓ [^\n]*\n {4}gate:acceptance review · next:review output/, text);
		assert.match(text, /[├└]─ watched ✓ [^\n]*\n {4}next:resolve watchdog blockers[^\n]*\[wd:1\]/, text);
		assert.match(text, /[├└]─ reviewed ✓ [^\n]*\n {4}gate:review blockers · next:resolve review blockers/, text);
		assert.match(text, /… 1 earlier done/, `only plain finished lanes fold:\n${text}`);
		assert.doesNotMatch(text, /ref:ok/, `a plain finished lane stays one row:\n${text}`);
	});

	it("keeps a problem on any agent of a finished lane's child, or on any stage, and never folds that lane", () => {
		const done = (key: string, index: number, extra: Record<string, unknown> = {}) => ({ index, workflowKey: key, agent: `agent-${key}`, label: `Lane ${key}`, status: "complete", durationMs: 1_000, ...extra });
		const parent = {
			asyncId: "wf-la", asyncDir: "/tmp/wf-la", mode: "workflow", status: "running", description: "later agents", startedAt: 1_000, updatedAt: 100_000,
			preflight: { version: 1, coverage: "complete", lanes: [{ key: "staged" }] },
			steps: [
				done("fan", 0, { runId: "run-fan" }), done("relay", 1, { runId: "run-relay" }),
				done("staged.one", 2), done("staged.two", 3, { error: "second stage broke" }),
				done("ok1", 4), done("ok2", 5), done("ok3", 6), done("ok4", 7), done("ok5", 8), done("ok6", 9),
			],
		};
		const child = (key: string, mode: string, second: Record<string, unknown>) => ({
			asyncId: `run-${key}`, asyncDir: `/tmp/run-${key}`, parentWorkflowRunId: "wf-la", workflowKey: key, mode, agents: ["first", "second"], status: "complete", startedAt: 10_000, updatedAt: 50_000,
			steps: [{ index: 0, agent: "first", label: "First", status: "complete" }, { index: 1, agent: "second", label: "Second", status: "complete", ...second }],
		});
		const lines = buildWidgetLines([
			parent,
			child("fan", "parallel", { review: { status: "blockers" } }),
			child("relay", "chain", { watchdog: { phase: "active", warnings: [{ id: "w1", severity: "blocker", importance: "high", message: "loop" }] }, error: "relay output missing" }),
		], theme, 200, true);
		const text = lines.join("\n");
		assert.match(text, /[├└]─ fan ✓ [^\n]*\n {4}second: gate:review blockers · next:resolve review blockers/, `the second agent's open gate:\n${text}`);
		assert.match(text, /[├└]─ relay ✓ [^\n]*\n {4}second: next:resolve watchdog blockers[^\n]*\[wd:1\]\n {4}second: error: relay output missing/, `the second agent's warning and error:\n${text}`);
		assert.match(text, /[├└]─ staged ✓ [^\n]*\n[^\n]*staged\.two[^\n]*\n {4}error: second stage broke/, `the second stage's error:\n${text}`);
		assert.match(text, /… 2 earlier done/, `only the six plain finished lanes fold, down to four:\n${text}`);
	});

	describe("a lane whose child is a sequential chain keeps each agent's evidence", () => {
		const chainLane = (status: string, statuses: [string, string, string], middle: Record<string, unknown>) => {
			const parent = {
				asyncId: "wf-chain", asyncDir: "/tmp/wf-chain", mode: "workflow", status: "running", description: "chain lane", startedAt: 1_000, updatedAt: 100_000,
				steps: [{ index: 0, workflowKey: "relay", agent: "owner", label: "Relay", status: status === "running" ? "running" : status, runId: "run-relay" }],
			};
			const child = {
				asyncId: "run-relay", asyncDir: "/tmp/run-relay", parentWorkflowRunId: "wf-chain", workflowKey: "relay", mode: "chain", agents: ["scout", "writer", "checker"],
				status, startedAt: 10_000, updatedAt: 90_000, chainStepCount: 3, stepsTotal: 3, currentStep: 1,
				steps: [
					{ index: 0, agent: "scout", label: "Scout", status: statuses[0] },
					{ index: 1, agent: "writer", label: "Write", status: statuses[1], ...middle },
					{ index: 2, agent: "checker", label: "Check", status: statuses[2] },
				],
			};
			return buildWidgetLines([parent, child], theme, 200, true).join("\n");
		};

		it("keeps a failed agent's error", () => {
			const text = chainLane("failed", ["complete", "failed", "pending"], { error: "writer could not open the draft" });
			assert.match(text, /Step 2\/3: writer · failed[\s\S]*error: writer could not open the draft/, text);
		});

		it("keeps a failed agent's execution error", () => {
			const text = chainLane("failed", ["complete", "failed", "pending"], { execution: { status: "failed", success: false, exitCode: 1, error: "writer exited with code 1" } });
			assert.match(text, /Step 2\/3: writer · failed[\s\S]*error: writer exited with code 1/, text);
		});

		it("keeps the running agent's recent output", () => {
			const text = chainLane("running", ["complete", "running", "pending"], { recentOutput: ["drafted section two"] });
			assert.match(text, /Step 2\/3: writer · running[\s\S]*drafted section two/, text);
		});
	});

	it("leaves a lane's workspace out of the expanded workflow card when it is the session directory (#3434)", () => {
		const session = "/home/operator/project";
		const parent = {
			asyncId: "wf-cwd", asyncDir: "/tmp/wf-cwd", mode: "workflow", status: "running", description: "workspaces", startedAt: 1_000, updatedAt: 100_000, cwd: session,
			steps: [
				{ index: 0, workflowKey: "solo", agent: "worker", label: "Solo", status: "running" },
				{ index: 1, workflowKey: "kid", agent: "reviewer", label: "Kid", status: "running", runId: "run-kid" },
				{ index: 2, workflowKey: "fan", agent: "fanner", label: "Fan", status: "running", runId: "run-fan" },
				{ index: 3, workflowKey: "gated", agent: "checker", label: "Gated", status: "complete", durationMs: 1_000, acceptance: { status: "review-required" } },
				{ index: 4, workflowKey: "elsewhere", agent: "writer", label: "Elsewhere", status: "running", runId: "run-elsewhere" },
			],
		};
		const child = (key: string, mode: string, cwd: string, steps: Array<Record<string, unknown>>) => ({
			asyncId: `run-${key}`, asyncDir: `/tmp/run-${key}`, parentWorkflowRunId: "wf-cwd", workflowKey: key, mode, agents: steps.map((step) => step.agent), status: "running", startedAt: 10_000, updatedAt: 100_000, cwd, steps,
		});
		const text = buildWidgetLines([
			parent,
			child("kid", "single", session, [{ index: 0, agent: "reviewer", label: "Kid", status: "running" }]),
			child("fan", "parallel", session, [{ index: 0, agent: "left", label: "Left", status: "running" }, { index: 1, agent: "right", label: "Right", status: "running" }]),
			child("elsewhere", "single", "/home/operator/worktree", [{ index: 0, agent: "writer", label: "Elsewhere", status: "running" }]),
		], theme, 200, true, undefined, session).join("\n");
		assert.doesNotMatch(text, /workspace:~?\/home\/operator\/project|workspace:[^\n]*project/, `the session directory is not repeated on any lane line:\n${text}`);
		assert.match(text, /workspace:[^\n]*worktree/, `another directory is still shown:\n${text}`);
		assert.match(text, /[├└]─ gated ✓ [^\n]*\n {4}gate:acceptance review · next:review output(\n|$)/, `the finished lane keeps its gate:\n${text}`);
	});

	it("folds the oldest done lanes so the active and newest lanes stay visible (#3118)", () => {
		const keys = Array.from({ length: 15 }, (_, index) => `s${String(index + 1).padStart(2, "0")}`);
		const workflow = { asyncId: "wf", asyncDir: "/tmp/wf", mode: "workflow", status: "running",
			steps: keys.map((key, index) => ({ index, workflowKey: key, agent: "worker", label: `Implement ${key}`, status: index < 14 ? "complete" : "running" })) };

		const expanded = buildWidgetLines([workflow], theme, 160, true);
		assert.match(expanded[1] ?? "", /^\s+\S+ 14\/15 done · 1 active/, expanded.join("\n"));
		// One row per lane: the active lane leads, the newest done lanes follow, older history folds.
		assert.match(expanded.join("\n"), /… 10 earlier done\n[\s\S]*s11 ✓ worker · Implement s11/);
		assert.match(expanded.join("\n"), /s14 ✓ worker · Implement s14/);
		assert.match(expanded.join("\n"), /s15 ● worker · active · Implement s15/, "the active lane stays last in list order");
		assert.doesNotMatch(expanded.join("\n"), /s01/);
		assert.equal(expanded.filter((line) => line.includes("14/15 done")).length, 1, "counts appear once");

		resetWidgetLayout();
		withStdoutSize(26, 120, () => {
			const single = { asyncId: "solo", asyncDir: "/tmp/solo", mode: "single", agents: ["reviewer"], status: "running", currentTool: "read" };
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [workflow, single]);
			const text = renderWidgetLines(ui.widgets.at(-1), 120).join("\n");
			assert.match(text, /Async agents/, "progressive card");
			assert.match(text, /… 12 earlier done/, text);
			assert.match(text, /s14 · worker/);
			assert.match(text, /s15 · worker · active/);
			assert.doesNotMatch(text, /s01 · worker/);
		});
		resetWidgetLayout();
		withStdoutSize(40, 120, () => {
			const child = { asyncId: "child-s15", asyncDir: "/tmp/s15", parentWorkflowRunId: "wf", workflowKey: "s15", mode: "single", agents: ["worker"], status: "running", currentTool: "read" };
			const parent = { ...workflow, steps: workflow.steps.map((step) => step.workflowKey === "s15" ? { ...step, runId: child.asyncId } : step) };
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [parent, child]);
			const lines = renderWidgetLines(ui.widgets.at(-1), 120);
			const text = lines.join("\n");
			assert.match(text, /└─ s15 .*worker/, "the materialized active child stays inside the card");
			assert.match(text, /s14 · worker/);
			assert.match(text, /earlier done/);
			assert.doesNotMatch(text, /lines hidden/);

			resetWidgetLayout();
			const other = { asyncId: "solo", asyncDir: "/tmp/solo", mode: "single", agents: ["reviewer"], status: "running", currentTool: "grep" };
			renderWidget(ui.ctx as never, [parent, child, other]);
			const twoJobs = renderWidgetLines(ui.widgets.at(-1), 120).join("\n");
			assert.match(twoJobs, /⎿ {2}read/, "the materialized child keeps its activity line");
			assert.match(twoJobs, /reviewer[\s\S]*⎿ {2}grep/, "the next running job stays visible");
			assert.doesNotMatch(twoJobs, /lines hidden/);
		});
		resetWidgetLayout();
		withStdoutSize(30, 120, () => {
			const singles = Array.from({ length: 7 }, (_, index) => ({ asyncId: `solo-${index}`, asyncDir: `/tmp/solo-${index}`, mode: "single", agents: [`reviewer${index}`], status: "running", currentTool: "grep" }));
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [workflow, ...singles]);
			const text = renderWidgetLines(ui.widgets.at(-1), 120).join("\n");
			assert.match(text, /s15 · worker · active/, "one spare row goes to the active lane, not the fold line");
			assert.doesNotMatch(text, /earlier done/);
		});
		resetWidgetLayout();
	});

	it("prioritizes failed, blocked, and gate stages over completed history", () => {
		const stages = [
			{ index: 0, agent: "scout", label: "completed-history", workflowKey: "issue-1695.completed-history", status: "complete" },
			{ index: 1, agent: "worker", label: "failed-stage", workflowKey: "issue-1695.failed-stage", status: "failed", error: "stage failed" },
			{ index: 2, agent: "worker", label: "blocked-stage", workflowKey: "issue-1695.blocked-stage", status: "pending", toolBudgetBlocked: true },
			{ index: 3, agent: "reviewer", label: "gate-stage", workflowKey: "issue-1695.gate-stage", status: "complete", review: { status: "blockers" } },
			{ index: 4, agent: "worker", label: "completed-tail", workflowKey: "issue-1695.completed-tail", status: "complete" },
		];
		const workflowGraph = {
			runId: "workflow-priority",
			mode: "workflow",
			phases: [{ title: "issue-1695 staged lane", nodeIds: stages.map((stage) => stage.workflowKey) }],
			nodes: stages.map((stage) => ({
				id: stage.workflowKey,
				kind: "step",
				agent: stage.agent,
				label: stage.label,
				status: stage.status === "complete" ? "completed" : stage.status === "failed" ? "failed" : "pending",
				flatIndex: stage.index,
				stepIndex: stage.index,
			})),
			currentNodeId: "issue-1695.failed-stage",
		};
		const text = buildWidgetLines([{
			asyncId: "workflow-priority",
			asyncDir: "/tmp/workflow-priority",
			status: "running",
			mode: "workflow",
			agents: ["scout", "worker", "reviewer"],
			currentStep: 1,
			stepsTotal: stages.length,
			workflowGraph,
			steps: stages,
		}], theme, 220, true).join("\n");
		const rowIndex = (label: string): number => text.split("\n").findIndex((line) => line.includes(label));
		const completed = rowIndex("completed-history");
		const failed = rowIndex("failed-stage");
		const blocked = rowIndex("blocked-stage");
		const gate = rowIndex("gate-stage");
		assert.ok(completed >= 0 && failed >= 0 && blocked >= 0 && gate >= 0, text);
		assert.ok(failed < completed, `failed stage should precede completed history:\n${text}`);
		assert.ok(blocked < completed, `blocked stage should precede completed history:\n${text}`);
		assert.ok(gate < completed, `gate stage should precede completed history:\n${text}`);
	});

	it("keeps constrained progressive slots focused on active jobs", () => {
		resetWidgetLayout();
		withStdoutSize(22, 120, () => {
			const ui = createUiContext();
			const jobs = [
				{ asyncId: "run-1", asyncDir: "/tmp/run-1", status: "running", mode: "single", agents: ["first"], currentTool: "read" },
				{ asyncId: "run-2", asyncDir: "/tmp/run-2", status: "running", mode: "single", agents: ["second"], currentTool: "grep" },
				{ asyncId: "run-3", asyncDir: "/tmp/run-3", status: "running", mode: "single", agents: ["third"], currentTool: "edit" },
			];
			renderWidget(ui.ctx as never, jobs);
			const firstText = renderWidgetLines(ui.widgets.at(-1)).join("\n");
			assert.match(firstText, /first/);
			assert.match(firstText, /\+2 more/);

			renderWidget(ui.ctx as never, [
				{ ...jobs[0]!, status: "complete", currentTool: undefined },
				jobs[1]!,
				jobs[2]!,
			]);
			const updatedText = renderWidgetLines(ui.widgets.at(-1)).join("\n");
			assert.match(updatedText, /second/);
			assert.doesNotMatch(updatedText, /first · done/);
			assert.match(updatedText, /\+2 more/);
		});
		resetWidgetLayout();
	});

	it("uses a single collapsed widget line when the terminal has almost no spare rows", () => {
		resetWidgetLayout();
		withStdoutSize(20, 120, () => {
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [{
				asyncId: "run-tiny",
				asyncDir: "/tmp/run-tiny",
				status: "running",
				agents: ["worker"],
				currentTool: "read",
			}]);

			const lines = renderWidgetLines(ui.widgets.at(-1));
			assert.equal(lines.length, 1);
			assert.match(lines[0] ?? "", /subagents \(1 agent running [\dhms]+\)/);
		});
		resetWidgetLayout();
	});

	it("keeps expanded async widgets on the full-detail path", () => {
		resetWidgetLayout();
		withStdoutSize(20, 120, () => {
			const ui = createUiContext();
			ui.ctx.ui.getToolsExpanded = () => true;
			renderWidget(ui.ctx as never, [{
				asyncId: "run-expanded",
				asyncDir: "/tmp/run-expanded",
				status: "running",
				mode: "parallel",
				agents: ["reviewer"],
				activeParallelGroup: true,
				runningSteps: 1,
				completedSteps: 0,
				stepsTotal: 1,
				steps: [{ index: 0, agent: "reviewer", status: "running", currentTool: "read" }],
			}]);

			const text = renderWidgetLines(ui.widgets.at(-1)).join("\n");
			assert.match(text, /async subagent parallel · background/);
			assert.match(text, /parallel group · 1 agent running · 0\/1 done/);
			assert.match(text, /reviewer · running/);
			assert.doesNotMatch(text, /subagents \(1 agent running/);
		});
		resetWidgetLayout();
	});

	it("points the expanded card's cut-off line to /subagents-fleet only when that command exists", () => {
		const agents = Array.from({ length: 12 }, (_, index) => `reviewer${index}`);
		const job = {
			asyncId: "run-expanded-cutoff",
			asyncDir: "/tmp/run-expanded-cutoff",
			status: "running",
			mode: "parallel",
			agents,
			activeParallelGroup: true,
			runningSteps: agents.length,
			completedSteps: 0,
			stepsTotal: agents.length,
			steps: agents.map((agent, index) => ({ index, agent, status: "running", currentTool: "read" })),
		};
		const render = (fleetCommand: boolean | undefined, width: number): string[] => {
			resetWidgetLayout();
			return withStdoutSize(20, width, () => {
				const ui = createUiContext();
				ui.ctx.ui.getToolsExpanded = () => true;
				renderWidget(ui.ctx as never, [job], false, "adaptive", fleetCommand);
				return renderWidgetLines(ui.widgets.at(-1), width);
			});
		};
		try {
			const withFleet = render(true, 120);
			assert.match(withFleet.at(-1) ?? "", /… \d+ live-detail lines hidden · see \/subagents-fleet/);
			const withoutFleet = render(undefined, 120);
			assert.match(withoutFleet.at(-1) ?? "", /… \d+ live-detail lines hidden/);
			assert.doesNotMatch(withoutFleet.join("\n"), /subagents-fleet/);
			for (const width of [40, 20]) {
				const narrow = render(true, width);
				assert.match(narrow.at(-1) ?? "", /… \d+ live-det/);
				for (const line of narrow) assert.ok(visibleWidth(line) <= width, `line wider than ${width}: ${line}`);
			}
		} finally {
			resetWidgetLayout();
		}
	});

	it("updates component expansion state without reinstalling the widget", () => {
		resetWidgetLayout();
		withStdoutSize(20, 120, () => {
			const ui = createUiContext();
			let expanded = false;
			ui.ctx.ui.getToolsExpanded = () => expanded;
			renderWidget(ui.ctx as never, [{
				asyncId: "run-toggle-expanded",
				asyncDir: "/tmp/run-toggle-expanded",
				status: "running",
				mode: "parallel",
				agents: ["reviewer"],
				activeParallelGroup: true,
				runningSteps: 1,
				completedSteps: 0,
				stepsTotal: 1,
				steps: [{ index: 0, agent: "reviewer", status: "running", currentTool: "read" }],
			}]);
			const component = (ui.widgets.at(-1) as (_tui: unknown, widgetTheme: typeof theme) => { render(width: number): string[] })(undefined, theme);

			const collapsed = component.render(180).join("\n");
			expanded = true;
			const expandedText = component.render(180).join("\n");

			assert.match(collapsed, /subagents \(1 agent running [\dhms]+\)/);
			assert.doesNotMatch(collapsed, /parallel group · 1 agent running/);
			assert.match(expandedText, /parallel group · 1 agent running · 0\/1 done/);
			assert.match(expandedText, /reviewer · running/);
		});
		resetWidgetLayout();
	});

	it("shows per-agent detail for active async parallel widget rows", () => {
		const now = Date.now();
		const lines = buildWidgetLines([
			{
				asyncId: "run-1",
				asyncDir: "/tmp/1",
				status: "running",
				mode: "parallel",
				agents: ["reviewer", "reviewer", "reviewer"],
				activeParallelGroup: true,
				runningSteps: 2,
				completedSteps: 1,
				stepsTotal: 3,
				updatedAt: now,
				steps: [
					{ agent: "reviewer", sessionName: "  reviewer: Inspect the first row  ", status: "running", lastActivityAt: now, toolCount: 2 },
					{ agent: "reviewer", status: "running", currentTool: "read", currentToolStartedAt: now - 2000 },
					{ agent: "reviewer", status: "complete", tokens: { input: 1000, output: 500, cache: 0, total: 1500 } },
				],
			},
		], theme, 160);

		const text = lines.join("\n");
		assert.match(text, /async subagent parallel \(3\) · background/);
		assert.match(text, /parallel · 2 agents running · 1\/3 done/);
		assert.match(text, /Inspect the first row · running · 2 tool uses/);
		assert.doesNotMatch(text, /Agent 1\/3: reviewer/);
		assert.match(text, /⎿  active now/);
		assert.match(text, /Agent 2\/3: reviewer · running\n\s+⎿  read \| 2\.0s/);
		assert.match(text, /Press the expand key for live detail/);
		assert.match(text, /Agent 3\/3: reviewer · complete · 1\.5k token/);
	});

	it("prefers session names in multi-job widget step rows", () => {
		const text = buildWidgetLines([
			{
				asyncId: "run-multi-a",
				asyncDir: "/tmp/multi-a",
				status: "running",
				mode: "parallel",
				agents: ["reviewer"],
				stepsTotal: 1,
				runningSteps: 1,
				completedSteps: 0,
				steps: [{ index: 0, agent: "reviewer", sessionName: "  reviewer: Inspect the multi-job row  ", status: "running" }],
			},
			{
				asyncId: "run-multi-b",
				asyncDir: "/tmp/multi-b",
				status: "complete",
				mode: "single",
				agents: ["worker"],
				stepsTotal: 1,
				steps: [{ index: 0, agent: "worker", status: "complete" }],
			},
		], theme, 180).join("\n");

		assert.match(text, /Inspect the multi-job row · running/);
		assert.doesNotMatch(text, /reviewer: Inspect the multi-job row/);
	});

	it("shows async job and step context badges", () => {
		const now = Date.now();
		const text = buildWidgetLines([
			{
				asyncId: "run-1",
				asyncDir: "/tmp/1",
				status: "running",
				mode: "parallel",
				context: "mixed",
				agents: ["scout", "worker"],
				activeParallelGroup: true,
				runningSteps: 2,
				completedSteps: 0,
				stepsTotal: 2,
				updatedAt: now,
				steps: [
					{ agent: "scout", context: "fresh", status: "running", lastActivityAt: now },
					{ agent: "worker", context: "fork", status: "running", currentTool: "bash", currentToolStartedAt: now - 1000 },
				],
			},
		], theme, 160).join("\n");

		assert.match(text, /parallel \[mixed\]/);
		assert.match(text, /scout \[fresh\] · running/);
		assert.match(text, /worker \[fork\] · running/);
	});

	it("shows model and thinking for active async widget rows", () => {
		const lines = buildWidgetLines([
			{
				asyncId: "run-1",
				asyncDir: "/tmp/1",
				status: "running",
				mode: "parallel",
				agents: ["reviewer", "scout"],
				activeParallelGroup: true,
				runningSteps: 2,
				completedSteps: 0,
				stepsTotal: 2,
				steps: [
					{ agent: "reviewer", status: "running", model: "openai-codex/gpt-5.5:high" },
					{ agent: "scout", status: "running", model: "anthropic/claude-haiku-4-5", thinking: "low" },
				],
			},
		], theme, 180);

		const text = lines.join("\n");
		assert.match(text, /reviewer \(openai-codex\/gpt-5\.5 · thinking high\) · running/);
		assert.match(text, /scout \(anthropic\/claude-haiku-4-5 · thinking low\) · running/);
		assert.doesNotMatch(text, /gpt-5\.5:high/);
	});

	it("keeps async row status visible before long model badges on narrow widgets", () => {
		const lines = buildWidgetLines([
			{
				asyncId: "run-1",
				asyncDir: "/tmp/1",
				status: "running",
				mode: "parallel",
				agents: ["reviewer"],
				activeParallelGroup: true,
				runningSteps: 1,
				completedSteps: 0,
				stepsTotal: 1,
				steps: [
					{ agent: "reviewer", status: "running", model: "anthropic/claude-opus-4-5-20260501-super-long-model-name:high" },
				],
			},
		], theme, 68);

		const row = lines.find((line) => line.includes("reviewer · running")) ?? "";
		assert.match(row, /reviewer · running/);
		assert.doesNotMatch(row, /reviewer \(/);
	});

	it("shows inline live detail for expanded async parallel widget rows", () => {
		const now = Date.now();
		const job = {
			asyncId: "run-1",
			asyncDir: "/tmp/1",
			status: "running",
			mode: "parallel",
			agents: ["reviewer"],
			activeParallelGroup: true,
			runningSteps: 1,
			completedSteps: 0,
			stepsTotal: 1,
			updatedAt: now,
			steps: [
				{
					index: 0,
					agent: "reviewer",
					status: "running",
					currentTool: "read",
					currentToolArgs: "src/tui/render.ts",
					currentToolStartedAt: now - 2000,
					recentTools: [{ tool: "grep", args: "async widget", endMs: now - 3000 }],
					recentOutput: ["found renderWidget", "checking expanded state"],
				},
			],
		};

		const collapsedText = buildWidgetLines([job], theme, 180).join("\n");
		assert.match(collapsedText, /Press the expand key for live detail/);
		assert.doesNotMatch(collapsedText, /found renderWidget/);

		const expandedText = buildWidgetLines([job], theme, 180, true).join("\n");
		assert.doesNotMatch(expandedText, /Press the expand key for live detail/);
		assert.match(expandedText, /⎿  read: src\/tui\/render\.ts \| 2\.0s/);
		assert.match(expandedText, outputPathPattern("/tmp/1/output-0.log"));
		assert.match(expandedText, /grep: async widget/);
		assert.match(expandedText, /found renderWidget/);
		assert.match(expandedText, /checking expanded state/);
	});

	it("compacts noisy repeated live output in expanded async widget rows", () => {
		const now = Date.now();
		const job = {
			asyncId: "run-noisy",
			asyncDir: "/tmp/noisy",
			status: "running",
			mode: "parallel",
			agents: ["reviewer"],
			activeParallelGroup: true,
			runningSteps: 1,
			completedSteps: 0,
			stepsTotal: 1,
			updatedAt: now,
			steps: [
				{
					index: 0,
					agent: "reviewer",
					status: "running",
					currentTool: "read",
					currentToolArgs: "src/tui/render.ts",
					currentToolStartedAt: now - 2000,
					recentOutput: [
						"I will read the required plan first.",
						"I will inspect the exact head.",
						"I will read the relevant implementation seams.",
						"I will verify the action list.",
						"I will inspect the public tool schema.",
						"I will check the async launch path.",
						"I will read agent default application path.",
					],
				},
			],
		};

		const expandedText = buildWidgetLines([job], theme, 180, true).join("\n");
		assert.match(expandedText, /↻ 7 progress updates/);
		assert.match(expandedText, /latest: read agent default application path/);
		assert.match(expandedText, /pattern: repeated short status lines/);
		assert.doesNotMatch(expandedText, /required plan first/);
	});

	it("compacts repeated subagent status snapshots inside mixed live output", () => {
		const now = Date.now();
		const job = {
			asyncId: "run-status-snapshots",
			asyncDir: "/tmp/status-snapshots",
			status: "running",
			mode: "parallel",
			agents: ["reviewer"],
			activeParallelGroup: true,
			runningSteps: 1,
			completedSteps: 0,
			stepsTotal: 1,
			updatedAt: now,
			steps: [
				{
					index: 0,
					agent: "reviewer",
					status: "running",
					currentTool: "bash",
					currentToolArgs: "set -euo pipefail",
					currentToolStartedAt: now - 2000,
					recentOutput: [
						"reviewer · step 1/1 · 11 tool uses · 3m27s",
						"Step 1/1: reviewer · running (gpt-5.5 · thinking xhigh) · 4 turns · 11 tool uses",
						"reviewer · step 1/1 · 11 tool uses · 3m29s",
						"Step 1/1: reviewer · running (gpt-5.5 · thinking xhigh) · 4 turns · 11 tool uses",
						"reviewer · step 1/1 · 11 tool uses · 3m32s",
						"Step 1/1: reviewer · running (gpt-5.5 · thinking xhigh) · 4 turns · 11 tool uses",
						"reviewer [fresh] · running · 11 tool uses · 3m37s",
						"reviewer · running · 11 tool uses · 3m39s",
						"reviewer · running · 11 tool uses · 3m42s",
						"reviewer · running · 11 tool uses · 3m44s",
						"repo=nicobailon/pi-subagents",
						"sha=d61aca... | 2m32s",
						"output: /var/folders/x/T/pi-subagents-uid-501/async-subagent-runs/run-status-snapshots/output.log",
					],
				},
			],
		};

		const expandedText = buildWidgetLines([job], theme, 180, true).join("\n");
		assert.match(expandedText, /↻ 11 progress updates/);
		assert.match(expandedText, /latest: output: \/var\/folders\/x\/T\/pi-subagents-uid-501\/async-subagent-runs\/run-status-snapshots\/output.log/);
		assert.match(expandedText, /repo=nicobailon\/pi-subagents/);
		assert.match(expandedText, /sha=d61aca\.\.\. \| 2m32s/);
		assert.doesNotMatch(expandedText, /3m27s/);
		assert.doesNotMatch(expandedText, /3m29s/);
		assert.doesNotMatch(expandedText, /3m37s/);
		assert.doesNotMatch(expandedText, /3m39s/);
		assert.doesNotMatch(expandedText, /3m42s/);
		assert.doesNotMatch(expandedText, /3m44s/);
	});

	it("keeps mixed live output raw instead of hiding non-status lines", () => {
		const now = Date.now();
		const job = {
			asyncId: "run-mixed",
			asyncDir: "/tmp/mixed",
			status: "running",
			mode: "parallel",
			agents: ["reviewer"],
			activeParallelGroup: true,
			runningSteps: 1,
			completedSteps: 0,
			stepsTotal: 1,
			updatedAt: now,
			steps: [
				{
					index: 0,
					agent: "reviewer",
					status: "running",
					recentOutput: [
						"I will read the required plan first.",
						"I will inspect the exact head.",
						"I will verify the action list.",
						"I will check the async launch path.",
						"error: failed to fetch review threads",
						"details: GraphQL returned 502",
					],
				},
			],
		};

		const expandedText = buildWidgetLines([job], theme, 180, true).join("\n");
		assert.doesNotMatch(expandedText, /↻/);
		assert.match(expandedText, /error: failed to fetch review threads/);
		assert.match(expandedText, /details: GraphQL returned 502/);
	});

	it("keeps status-looking error signals visible", () => {
		const now = Date.now();
		const job = {
			asyncId: "run-status-error",
			asyncDir: "/tmp/status-error",
			status: "running",
			mode: "parallel",
			agents: ["reviewer"],
			activeParallelGroup: true,
			runningSteps: 1,
			completedSteps: 0,
			stepsTotal: 1,
			updatedAt: now,
			steps: [
				{
					index: 0,
					agent: "reviewer",
					status: "running",
					recentOutput: [
						"Checking permissions: Access Denied",
						"Checking token state: error from GitHub",
						"Checking CI: failed",
						"Checking retry: timed out",
						"Checking fallback: unable to recover",
						"Checking final status: rejected",
					],
				},
			],
		};

		const expandedText = buildWidgetLines([job], theme, 180, true).join("\n");
		assert.doesNotMatch(expandedText, /↻/);
		assert.match(expandedText, /older signal line: Checking permissions: Access Denied/);
		assert.match(expandedText, /Checking final status: rejected/);
	});

	it("dedupes one-child single async summary/title while retaining detail evidence", () => {
		const now = Date.now();
		const job = {
			asyncId: "single-run",
			asyncDir: "/tmp/single-run",
			status: "running",
			mode: "single",
			agents: ["reviewer"],
			currentStep: 0,
			stepsTotal: 1,
			updatedAt: now,
			steps: [
				{
					index: 0,
					agent: "reviewer",
					sessionName: "  reviewer: Review the widget  ",
					status: "running",
					description: "Review the widget",
					currentTool: "read",
					currentToolArgs: "src/tui/render.ts",
					currentToolStartedAt: now - 2000,
					toolCount: 23,
					durationMs: 49_100,
					recentOutput: ["error: failed to inspect the widget"],
				},
			],
		};

		const collapsedText = buildWidgetLines([job], theme, 180).join("\n");
		const collapsedLines = collapsedText.split("\n");
		const collapsedSummary = collapsedLines.slice(0, 2).join("\n");
		assert.doesNotMatch(collapsedSummary, /step 1\/1/i);
		assert.match(collapsedSummary, /async subagent · background/);
		assert.match(collapsedSummary, /reviewer/);
		assert.match(collapsedLines[1] ?? "", /reviewer · running · 23 tool uses · 49\.1s/);
		assert.equal(collapsedLines.filter((line) => line.includes("reviewer · running · 23 tool uses · 49.1s")).length, 1);
		assert.doesNotMatch(collapsedText, /Step 1\/1: reviewer:/);
		assert.match(collapsedText, /reviewer · running · 23 tool uses · 49\.1s/);
		assert.match(collapsedText, /task: Review the widget/);
		assert.match(collapsedText, /⎿  read: src\/tui\/render\.ts \| 2\.0s/);
		assert.match(collapsedText, /Press the expand key for live detail/);
		assert.match(collapsedText, outputPathPattern("/tmp/single-run/output-0.log"));
		assert.doesNotMatch(collapsedText, /error: failed to inspect the widget/);

		const expandedText = buildWidgetLines([job], theme, 180, true).join("\n");
		const expandedLines = expandedText.split("\n");
		const expandedSummary = expandedLines.slice(0, 2).join("\n");
		assert.doesNotMatch(expandedText, /Press the expand key for live detail/);
		assert.doesNotMatch(expandedSummary, /step 1\/1/i);
		assert.match(expandedSummary, /async subagent · background/);
		assert.match(expandedSummary, /reviewer/);
		assert.match(expandedLines[1] ?? "", /reviewer · running · 23 tool uses · 49\.1s/);
		assert.equal(expandedLines.filter((line) => line.includes("reviewer · running · 23 tool uses · 49.1s")).length, 1);
		assert.doesNotMatch(expandedText, /Step 1\/1: reviewer:/);
		assert.match(expandedText, /reviewer · running · 23 tool uses · 49\.1s/);
		assert.match(expandedText, /task: Review the widget/);
		assert.match(expandedText, /⎿  read: src\/tui\/render\.ts \| 2\.0s/);
		assert.match(expandedText, /error: failed to inspect the widget/);
		assert.match(expandedText, outputPathPattern("/tmp/single-run/output-0.log"));
	});

	it("collapses a completed single child but keeps a mismatched step header", () => {
		const completed = buildWidgetLines([{
			asyncId: "single-complete",
			asyncDir: "/tmp/single-complete",
			status: "complete",
			mode: "single",
			agents: ["reviewer"],
			stepsTotal: 1,
			steps: [{ index: 0, agent: "reviewer", sessionName: "reviewer: Review the widget", status: "completed" }],
		}], theme, 180).join("\n");
		assert.match(completed, /reviewer · complete/);
		assert.doesNotMatch(completed, /Step 1\/1: reviewer:/);
		assert.match(completed, /task: Review the widget/);

		const mismatched = buildWidgetLines([{
			asyncId: "single-mismatch",
			asyncDir: "/tmp/single-mismatch",
			status: "complete",
			mode: "single",
			agents: ["reviewer"],
			currentStep: 0,
			stepsTotal: 1,
			steps: [{ index: 0, agent: "reviewer", sessionName: "reviewer: Review the widget", status: "running" }],
		}], theme, 180).join("\n");
		assert.match(mismatched, /Step 1\/1: reviewer: Review the widget · running/);
	});

	it("keeps explicit single-child error and gate evidence with a step header", () => {
		const text = buildWidgetLines([{
			asyncId: "single-evidence",
			asyncDir: "/tmp/single-evidence",
			status: "running",
			mode: "single",
			agents: ["reviewer"],
			currentStep: 0,
			stepsTotal: 1,
			steps: [{
				index: 0,
				agent: "reviewer",
				sessionName: "reviewer: Review the widget",
				status: "running",
				error: "failed to inspect the widget",
				review: { status: "blockers" },
			}],
		}], theme, 180, true).join("\n");
		assert.match(text, /Step 1\/1: reviewer: Review the widget · running/);
		assert.match(text, /error: failed to inspect the widget/);
		assert.match(text, /gate:review blockers/);
	});

	it("keeps a Step header for lane-bearing one-child single async jobs", () => {
		const job = {
			asyncId: "single-lane",
			asyncDir: "/tmp/single-lane",
			status: "running",
			mode: "single",
			agents: ["reviewer"],
			currentStep: 0,
			stepsTotal: 1,
			steps: [{
				index: 0,
				agent: "reviewer",
				sessionName: "reviewer: Review the widget",
				status: "running",
				phase: "fresh-review",
				label: "Review #1695",
				workflowKey: "review",
				outputName: "review.md",
			}],
		};

		for (const expanded of [false, true]) {
			const text = buildWidgetLines([job], theme, 180, expanded).join("\n");
			assert.match(text, /Step 1\/1: reviewer: Review the widget · running/);
			assert.match(text, /phase:fresh-review/);
			assert.match(text, /out:review\.md/);
		}
	});

	it("keeps failed, paused, and stopped detail evidence in single-child summaries", () => {
		for (const status of ["failed", "paused", "stopped"] as const) {
			const text = buildWidgetLines([{
				asyncId: `single-${status}`,
				asyncDir: `/tmp/single-${status}`,
				status,
				mode: "single",
				agents: ["reviewer"],
				currentStep: 0,
				stepsTotal: 1,
				steps: [{ index: 0, agent: "reviewer", status }],
			}], theme, 180).join("\n");
			const summary = text.split("\n").slice(0, 2).join("\n");

			assert.doesNotMatch(summary, /step 1\/1/i);
			assert.match(text, new RegExp(`Step 1/1: reviewer · ${status}`));
		}
	});

	it("keeps generic activity fallback for single async jobs without steps", () => {
		const now = Date.now();
		const text = buildWidgetLines([
			{
				asyncId: "single-no-steps",
				asyncDir: "/tmp/single-no-steps",
				status: "running",
				mode: "single",
				agents: ["worker"],
				currentTool: "read",
				currentToolStartedAt: now - 1000,
				updatedAt: now,
			},
		], theme, 180).join("\n");

		assert.match(text, /⎿  read 1\.0s/);
		assert.doesNotMatch(text, /Step 1\/1/);
		assert.doesNotMatch(text, /Press the expand key for live detail/);
	});

	it("includes logical chain context for active async chain parallel groups", () => {
		const lines = buildWidgetLines([
			{
				asyncId: "run-chain",
				asyncDir: "/tmp/chain",
				status: "running",
				mode: "chain",
				agents: ["reviewer", "auditor"],
				activeParallelGroup: true,
				currentStep: 1,
				chainStepCount: 3,
				parallelGroups: [{ start: 1, count: 2, stepIndex: 1 }],
				runningSteps: 1,
				completedSteps: 1,
				stepsTotal: 2,
			},
		], theme, 160);

		const text = lines.join("\n");
		assert.match(text, /step 2\/3 · parallel group: 1 agent running · 1\/2 done/);
	});

	it("keeps the chain step number while nesting readable rows in an active parallel group card", () => {
		const text = buildWidgetLines([{
			asyncId: "active-chain-group",
			asyncDir: "/tmp/active-chain-group",
			status: "running",
			mode: "chain",
			agents: ["producer", "scout", "reviewer"],
			activeParallelGroup: true,
			currentStep: 2,
			chainStepCount: 3,
			parallelGroups: [{ start: 1, count: 2, stepIndex: 1 }],
			runningSteps: 1,
			completedSteps: 1,
			stepsTotal: 2,
			steps: [
				{ index: 1, agent: "scout", label: "Inspect source", status: "complete" },
				{ index: 2, agent: "reviewer", label: "Review diff", status: "running" },
			],
		}], theme, 220, true).join("\n");

		assert.match(text, /chain · step 2\/3/);
		assert.match(text, /Step 2\/3: parallel group/);
		assert.match(text, /Inspect source/);
		assert.match(text, /Review diff/);
		assert.doesNotMatch(text, /Agent \d+\/3:/);
	});

	it("renders child rows beneath an inactive chain parallel-group header", () => {
		const text = buildWidgetLines([{
			asyncId: "completed-chain-group",
			asyncDir: "/tmp/completed-chain-group",
			status: "running",
			mode: "chain",
			agents: ["scout", "reviewer", "writer"],
			activeParallelGroup: false,
			currentStep: 3,
			chainStepCount: 2,
			parallelGroups: [{ start: 0, count: 2, stepIndex: 0 }],
			stepsTotal: 3,
			steps: [
				{ index: 0, agent: "scout", label: "Gather context", status: "complete" },
				{ index: 1, agent: "reviewer", label: "Review diff", status: "complete" },
				{ index: 2, agent: "writer", label: "Apply fixes", status: "running" },
			],
		}], theme, 220, true).join("\n");
		const headerIndex = text.indexOf("Step 1/2: parallel group");

		assert.ok(headerIndex >= 0);
		assert.ok(text.indexOf("Gather context", headerIndex) > headerIndex);
		assert.ok(text.indexOf("Review diff", headerIndex) > headerIndex);
		assert.match(text, /Step 2\/2: writer/);
	});

	it("renders a pending dynamic fanout placeholder instead of an empty parallel group", () => {
		const text = buildWidgetLines([{
			asyncId: "dynamic-placeholder",
			asyncDir: "/tmp/dynamic-placeholder",
			status: "running",
			mode: "chain",
			agents: ["expand:reviewer"],
			activeParallelGroup: true,
			currentStep: 0,
			chainStepCount: 1,
			parallelGroups: [{ start: 0, count: 1, stepIndex: 0 }],
			runningSteps: 0,
			completedSteps: 0,
			stepsTotal: 1,
			steps: [{
				index: 0,
				agent: "expand:reviewer",
				label: "Dynamic fanout (reviews)",
				description: "Await review targets",
				status: "pending",
				workflowKey: "dynamic-review",
				outputName: "reviews.md",
			}],
		}], theme, 220, true).join("\n");

		assert.match(text, /parallel group/);
		assert.match(text, /Step 1\/1: parallel group/);
		assert.match(text, /Dynamic fanout \(reviews\)/);
		assert.match(text, /pending/);
		assert.match(text, /next:await launch/);
	});

	it("uses logical chain steps after an async chain parallel group finishes", () => {
		const job = {
			asyncId: "run-chain",
			asyncDir: "/tmp/chain",
			status: "running",
			mode: "chain",
			agents: ["scout", "reviewer", "auditor", "writer"],
			activeParallelGroup: false,
			currentStep: 3,
			chainStepCount: 2,
			parallelGroups: [{ start: 0, count: 3, stepIndex: 0 }],
			stepsTotal: 4,
			steps: [
				{ index: 0, agent: "scout", status: "complete" },
				{ index: 1, agent: "reviewer", status: "complete" },
				{ index: 2, agent: "auditor", status: "complete" },
				{ index: 3, agent: "writer", status: "running", toolCount: 1 },
			],
		};
		const lines = buildWidgetLines([job], theme, 180, false, 0);

		const text = lines.join("\n");
		assert.match(text, /async subagent chain \(2\)/);
		assert.match(text, /chain · step 2\/2/);
		assert.match(text, /Step 1\/2: parallel group · 3\/3 done/);
		assert.match(text, /Step 2\/2: writer · running · 1 tool use/);
		assert.match(text, /Press the expand key for live detail/);
		assert.match(text, outputPathPattern("/tmp/chain/output-3.log"));
		assert.doesNotMatch(text, /step 4\/4/);
		assert.doesNotMatch(text, /Step 4\/4/);

		const second = buildWidgetLines([job], theme, 180, false, 1);
		assert.notEqual(
			firstRunningGlyph(lines.find((line) => line.includes("Step 2/2")) ?? ""),
			firstRunningGlyph(second.find((line) => line.includes("Step 2/2")) ?? ""),
			"logical chain step glyph should advance with the render frame",
		);
	});

	it("keeps chain step structure when only one logical child is materialized", () => {
		const job = {
			asyncId: "partial-chain",
			asyncDir: "/tmp/partial-chain",
			status: "running",
			mode: "chain",
			agents: ["planner", "reviewer"],
			currentStep: 0,
			chainStepCount: 2,
			stepsTotal: 1,
			steps: [{
				index: 0,
				agent: "planner",
				sessionName: "planner: Plan the review",
				status: "running",
			}],
		};
		const text = buildWidgetLines([job], theme, 180).join("\n");

		assert.match(text, /async subagent chain \(2\) · background/);
		assert.match(text, /chain · step 1\/2/);
		assert.match(text, /Step 1\/2: planner: Plan the review/);
		assert.doesNotMatch(text, /Step 1\/1: planner: Plan the review/);
		assert.doesNotMatch(text, /\s+[^\n]*planner · running/);
	});

	it("omits zero-running labels for pending active async parallel groups", () => {
		const lines = buildWidgetLines([
			{
				asyncId: "parallel-pending",
				asyncDir: "/tmp/parallel-pending",
				status: "running",
				mode: "parallel",
				agents: ["scout", "reviewer", "worker"],
				activeParallelGroup: true,
				runningSteps: 0,
				completedSteps: 0,
				stepsTotal: 3,
			},
			{
				asyncId: "chain-pending",
				asyncDir: "/tmp/chain-pending",
				status: "running",
				mode: "chain",
				agents: ["reviewer", "auditor"],
				activeParallelGroup: true,
				currentStep: 0,
				chainStepCount: 2,
				parallelGroups: [{ start: 0, count: 2, stepIndex: 0 }],
				runningSteps: 0,
				completedSteps: 0,
				stepsTotal: 2,
			},
		], theme, 180);

		const text = lines.join("\n");
		assert.match(text, /parallel · 0\/3 done/);
		assert.match(text, /chain · step 1\/2 · parallel group: 0\/2 done/);
		assert.doesNotMatch(text, /0 agents running/);
	});

	it("shows explicit overflow counts for hidden work", () => {
		const lines = buildWidgetLines([
			{ asyncId: "run-1", asyncDir: "/tmp/1", status: "running", agents: ["a1"] },
			{ asyncId: "run-2", asyncDir: "/tmp/2", status: "running", agents: ["a2"] },
			{ asyncId: "run-3", asyncDir: "/tmp/3", status: "running", agents: ["a3"] },
			{ asyncId: "run-4", asyncDir: "/tmp/4", status: "running", agents: ["a4"] },
			{ asyncId: "run-5", asyncDir: "/tmp/5", status: "running", agents: ["a5"] },
		], theme, 120);

		assert.match(lines.join("\n"), /\+1 more \(1 running\)/);
	});

	it("counts hidden queued work even when a visible running agent name contains queued", () => {
		const lines = buildWidgetLines([
			{ asyncId: "run-1", asyncDir: "/tmp/1", status: "running", agents: ["queued-scanner"] },
			{ asyncId: "run-2", asyncDir: "/tmp/2", status: "running", agents: ["a2"] },
			{ asyncId: "run-3", asyncDir: "/tmp/3", status: "running", agents: ["a3"] },
			{ asyncId: "run-4", asyncDir: "/tmp/4", status: "running", agents: ["a4"] },
			{ asyncId: "queued-1", asyncDir: "/tmp/q", status: "queued", agents: ["planner"] },
		], theme, 120);

		assert.match(lines.join("\n"), /\+1 more \(1 queued\)/);
	});

	it("advances running widget glyphs when progress seed changes", () => {
		const first = buildWidgetLines([
			{ asyncId: "run-progress", asyncDir: "/tmp/run", status: "running", agents: ["worker"], updatedAt: 11 },
			{ asyncId: "run-other", asyncDir: "/tmp/other", status: "running", agents: ["scout"], updatedAt: 0 },
		], theme, 120);
		const second = buildWidgetLines([
			{ asyncId: "run-progress", asyncDir: "/tmp/run", status: "running", agents: ["worker"], updatedAt: 12 },
			{ asyncId: "run-other", asyncDir: "/tmp/other", status: "running", agents: ["scout"], updatedAt: 0 },
		], theme, 120);

		assert.notEqual(firstGrapheme(first[0] ?? ""), firstGrapheme(second[0] ?? ""), "header glyph should advance from changed progress");
		assert.notEqual(firstRunningGlyph(first[1] ?? ""), firstRunningGlyph(second[1] ?? ""), "job glyph should advance from changed progress");

		const firstStep = buildWidgetLines([{
			asyncId: "run-step-progress",
			asyncDir: "/tmp/run-step",
			status: "running",
			agents: ["worker"],
			stepsTotal: 1,
			updatedAt: 20,
			steps: [{ agent: "worker", status: "running", currentToolStartedAt: 10 }],
		}], theme, 120);
		const secondStep = buildWidgetLines([{
			asyncId: "run-step-progress",
			asyncDir: "/tmp/run-step",
			status: "running",
			agents: ["worker"],
			stepsTotal: 1,
			updatedAt: 20,
			steps: [{ agent: "worker", status: "running", currentToolStartedAt: 11 }],
		}], theme, 120);
		assert.notEqual(
			firstRunningGlyph(firstStep.find((line) => line.includes("Step 1/1")) ?? ""),
			firstRunningGlyph(secondStep.find((line) => line.includes("Step 1/1")) ?? ""),
			"step glyph should advance from changed step progress",
		);
	});

	it("keeps running widget glyphs stable across unrelated renders of the same frame", () => {
		const originalNow = Date.now;
		const job = {
			asyncId: "run-stable",
			asyncDir: "/tmp/run",
			status: "running",
			agents: ["worker"],
			startedAt: 1_000,
			updatedAt: 3_000,
			currentTool: "read",
			currentToolStartedAt: 2_000,
			lastActivityAt: 2_500,
		};
		try {
			Date.now = () => 1_000;
			const first = buildWidgetLines([job], theme, 120, false, 0);
			Date.now = () => 1_125;
			const second = buildWidgetLines([job], theme, 120, false, 0);
			const third = buildWidgetLines([job], theme, 120, false, 1);
			const withoutRunningGlyphs = (lines: string[]) => lines.map((line) => line.replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu, ""));

			assert.deepEqual(second, first, "unrelated renders of the same frame must not retick the glyph");
			assert.notDeepEqual(third, first);
			assert.deepEqual(withoutRunningGlyphs(third), withoutRunningGlyphs(first), "only the running glyph should change");
			assert.notEqual(firstGrapheme(first[1] ?? ""), firstGrapheme(third[1] ?? ""));
		} finally {
			Date.now = originalNow;
		}
	});

	it("advances component running glyphs with the render clock", () => {
		const originalNow = Date.now;
		let renderRequests = 0;
		try {
			Date.now = () => 1_000;
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [{
				asyncId: "run-stable",
				asyncDir: "/tmp/run",
				status: "running",
				mode: "parallel",
				agents: ["reviewer"],
				activeParallelGroup: true,
				runningSteps: 1,
				completedSteps: 0,
				stepsTotal: 1,
				updatedAt: 1_000,
				steps: [{ index: 0, agent: "reviewer", status: "running" }],
			}, {
				asyncId: "run-other",
				asyncDir: "/tmp/other",
				status: "running",
				mode: "single",
				agents: ["scout"],
				updatedAt: 1_000,
			}]);
			const component = (ui.widgets.at(-1) as (_tui: { requestRender(): void }, widgetTheme: typeof theme) => { render(width: number): string[] })(
				{ requestRender: () => { renderRequests += 1; } },
				theme,
			);
			const first = component.render(180);

			Date.now = () => 2_000;
			const second = component.render(180);
			const withoutRunningGlyphs = (lines: string[]) => lines.map((line) => line.replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu, ""));

			assert.equal(renderRequests, 0, "the component must not own the repaint cadence");
			assert.notDeepEqual(second, first, "the animation clock should advance quiet running glyphs");
			assert.deepEqual(withoutRunningGlyphs(second), withoutRunningGlyphs(first), "only running glyphs should change");
			assert.notEqual(firstRunningGlyph(first[0] ?? ""), firstRunningGlyph(second[0] ?? ""), "header glyph should advance");
			assert.notEqual(firstRunningGlyph(first[1] ?? ""), firstRunningGlyph(second[1] ?? ""), "job glyph should advance");
			assert.notEqual(
				firstRunningGlyph(first.find((line) => line.includes("reviewer · running")) ?? ""),
				firstRunningGlyph(second.find((line) => line.includes("reviewer · running")) ?? ""),
				"step glyph should advance",
			);
		} finally {
			Date.now = originalNow;
			renderWidget(createUiContext().ctx as never, []);
		}
	});

	it("memoizes component render output by width and animation frame", () => {
		const originalNow = Date.now;
		let themeCalls = 0;
		const countingTheme = {
			fg: (_name: string, text: string) => {
				themeCalls += 1;
				return text;
			},
			bold: (text: string) => text,
		};
		try {
			Date.now = () => 1_000;
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [{ asyncId: "run-stable", asyncDir: "/tmp/run", status: "running", agents: ["scout"], updatedAt: 1_000 }]);
			const component = (ui.widgets.at(-1) as (_tui: unknown, widgetTheme: typeof theme) => { render(width: number): string[] })(undefined, countingTheme);
			const first = component.render(180);
			const callsAfterFirst = themeCalls;

			assert.equal(component.render(180), first);
			assert.equal(themeCalls, callsAfterFirst, "same width and frame should reuse the rendered lines");

			component.render(120);
			assert.ok(themeCalls > callsAfterFirst, "a width change should rebuild lines");
			const callsAfterWidthChange = themeCalls;

			Date.now = () => 2_000;
			component.render(120);
			assert.ok(themeCalls > callsAfterWidthChange, "an animation-frame change should rebuild lines");
		} finally {
			Date.now = originalNow;
			renderWidget(createUiContext().ctx as never, []);
		}
	});

	it("does not animate queued-only widgets", () => {
		const originalNow = Date.now;
		try {
			Date.now = () => 1_000;
			const ui = createUiContext();
			renderWidget(ui.ctx as never, [{ asyncId: "queued-only", asyncDir: "/tmp/queued", status: "queued", agents: ["planner"] }]);
			const component = (ui.widgets.at(-1) as (_tui: unknown, widgetTheme: typeof theme) => { render(width: number): string[] })(undefined, theme);
			const first = component.render(180);
			Date.now = () => 1_250;
			assert.deepEqual(component.render(180), first);
			assert.equal(ui.renderRequests, 0);
		} finally {
			Date.now = originalNow;
			renderWidget(createUiContext().ctx as never, []);
		}
	});

	it("clears legacy result row animation timers", async () => {
		let ticks = 0;
		const context = {
			state: { subagentResultAnimationTimer: setInterval(() => { ticks += 1; }, 10) },
		};
		try {
			clearLegacyResultAnimationTimer(context);
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(context.state.subagentResultAnimationTimer, undefined);
			assert.equal(ticks, 0, "legacy timer should be cleared before it can tick");
		} finally {
			if (context.state.subagentResultAnimationTimer) clearInterval(context.state.subagentResultAnimationTimer);
		}
	});

	it("does not refresh running widgets at animation cadence", async () => {
		const ui = createUiContext();
		renderWidget(ui.ctx as never, [{ asyncId: "run-static", asyncDir: "/tmp/run", status: "running", agents: ["scout"] }]);
		const initialWidgetCount = ui.widgets.length;
		await new Promise((resolve) => setTimeout(resolve, 190));
		assert.equal(ui.widgets.length, initialWidgetCount, "running widget should wait for status updates instead of animation ticks");
		assert.equal(ui.renderRequests, 0);

		renderWidget(ui.ctx as never, []);
		const afterClearCount = ui.widgets.length;
		await new Promise((resolve) => setTimeout(resolve, 190));
		assert.equal(ui.widgets.length, afterClearCount, "cleared widget should stay quiet");
		assert.equal(ui.widgets.at(-1), undefined);
	});
});
