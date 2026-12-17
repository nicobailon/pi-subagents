import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AsyncJobState, HostStepNode, WorkflowGraphSnapshot, WorkflowNodeStatus } from "../../src/shared/types.ts";
import {
	ASYNC_STATUS_SNAPSHOT_KIND,
	ASYNC_STATUS_SNAPSHOT_VERSION,
	projectAsyncWorkflowRows,
	projectAsyncStatusSnapshot,
} from "../../src/runs/shared/async-status-projection.ts";

function job(input: Partial<AsyncJobState> & Pick<AsyncJobState, "asyncId" | "status">): AsyncJobState {
	return {
		asyncDir: `/tmp/${input.asyncId}`,
		...input,
	} as AsyncJobState;
}

function hostStep(overrides: Partial<HostStepNode> = {}): HostStepNode {
	return {
		version: 1,
		kind: "host-step",
		monitorKind: "ci",
		id: "ci-check",
		label: "CI checks",
		provider: "github-ci",
		state: "done",
		verdict: "pass",
		updatedAt: 20,
		...overrides,
	};
}

const stagedLaneKeys = ["scope-scout", "red-tests", "label-helpers", "summary-title", "detail-row", "tiers-noise", "validation", "minimality-challenge", "fresh-review"];

function stagedLaneGraph(statuses: WorkflowNodeStatus[] = stagedLaneKeys.map((_, index) => index === 0 ? "running" : "pending")): WorkflowGraphSnapshot {
	const nodeIds = stagedLaneKeys.map((key) => `issue-1695.${key}`);
	return {
		runId: "workflow-1695",
		mode: "workflow",
		phases: [{ title: "issue-1695", nodeIds }],
		nodes: stagedLaneKeys.map((key, index) => ({
			id: nodeIds[index]!,
			kind: "step",
			agent: index === 0 ? "scout" : index === 7 ? "simplifier" : "worker",
			label: key,
			status: statuses[index] ?? "pending",
			flatIndex: index,
			stepIndex: index,
		})),
		currentNodeId: nodeIds[statuses.findIndex((status) => status === "running")],
	};
}

const materializedWorkflow = job({
	asyncId: "wf-1",
	status: "running",
	mode: "workflow",
	agents: ["reviewer"],
	startedAt: 1_000,
	updatedAt: 5_000,
	steps: [
		{ workflowKey: "rev-core", label: "rev-core", agent: "reviewer", status: "completed", runId: "child-core", startedAt: 1_500, durationMs: 2_500 },
		{ workflowKey: "rev-r", label: "rev-r", agent: "reviewer", status: "running", runId: "child-r", startedAt: 1_500, progressText: "[1/2] Reviewing lane", progressUpdatedAt: 4_800 },
		{ workflowKey: "rev-parity", label: "rev-parity", agent: "reviewer", status: "pending" },
	],
});

const materializedRunningChild = job({
	asyncId: "child-r",
	status: "running",
	mode: "single",
	parentWorkflowRunId: "wf-1",
	workflowKey: "rev-r",
	agents: ["reviewer"],
	startedAt: 1_700,
	updatedAt: 4_900,
	currentTool: "read",
	toolCount: 3,
	turnCount: 1,
	steps: [{ agent: "reviewer", status: "running" }],
});

const unmatchedChild = job({
	asyncId: "child-extra",
	status: "running",
	mode: "single",
	parentWorkflowRunId: "wf-1",
	agents: ["helper"],
	startedAt: 2_000,
	steps: [{ agent: "helper", status: "running" }],
});

const orphanedChild = job({
	asyncId: "child-orphan",
	status: "running",
	mode: "single",
	parentWorkflowRunId: "wf-gone",
	workflowKey: "lane",
	agents: ["scout"],
	startedAt: 3_000,
	steps: [{ agent: "scout", status: "running" }],
});

describe("async status projection", () => {
	it("projects already-loaded jobs in deterministic newest-first order", () => {
		const snapshot = projectAsyncStatusSnapshot([
			job({ asyncId: "older", status: "complete", agents: ["reviewer"], updatedAt: 10 }),
			job({
				asyncId: "newer",
				status: "running",
				mode: "workflow",
				agents: ["worker"],
				updatedAt: 20,
				steps: [{ agent: "worker", status: "pending" }],
			}),
		], { generatedAt: 30 });

		assert.equal(snapshot.kind, ASYNC_STATUS_SNAPSHOT_KIND);
		assert.equal(snapshot.version, ASYNC_STATUS_SNAPSHOT_VERSION);
		assert.equal(snapshot.generatedAt, 30);
		assert.deepEqual(snapshot.runs.map(({ id, kind, state }) => ({ id, kind, state })), [
			{ id: "newer", kind: "workflow", state: "running" },
			{ id: "older", kind: "subagent", state: "complete" },
		]);
		assert.equal(snapshot.runs[0]?.children?.[0]?.state, "queued");
	});

	it("preserves partial needs-attention status while excluding private evidence", () => {
		const snapshot = projectAsyncStatusSnapshot([job({
			asyncId: "partial-run",
			status: "partial",
			agents: ["writer"],
			activityState: "needs_attention",
			steps: [{
				agent: "writer",
				status: "partial",
				activityState: "needs_attention",
				error: "Required file-only output was not produced: /private/report.md",
				effects: { fileMutation: true },
			}],
		})], { generatedAt: 1 });

		assert.equal(snapshot.runs[0]?.state, "partial");
		assert.equal(snapshot.runs[0]?.activity?.state, "needs_attention");
		assert.equal(snapshot.runs[0]?.children?.[0]?.state, "partial");
		assert.equal(snapshot.runs[0]?.children?.[0]?.activity?.state, "needs_attention");
		const serialized = JSON.stringify(snapshot);
		assert.doesNotMatch(serialized, /private\/report|fileMutation|Required file-only output/);
	});

	it("maps malformed persisted states to partial instead of widening the public state union", () => {
		const snapshot = projectAsyncStatusSnapshot([{
			asyncId: "bad-state",
			asyncDir: "/tmp/bad-state",
			status: "mystery",
			steps: [{ agent: "worker", status: "also-mystery" }],
		} as unknown as AsyncJobState]);

		assert.equal(snapshot.runs[0]?.state, "partial");
		assert.equal(snapshot.runs[0]?.children?.[0]?.state, "partial");
	});

	it("projects compact Fleet workflow rows without applying UI bounds", () => {
		const rows = projectAsyncWorkflowRows([{
			agent: "reviewer",
			workflowKey: "review",
			label: "Fresh review",
			phase: "quality",
			status: "partial",
			context: "fresh",
			activityState: "needs_attention",
			startedAt: 10,
			tokens: { input: 20, output: 5, total: 25, window: 18 },
		}]);

		assert.deepEqual(rows, [{
			name: "quality: review · Fresh review (reviewer)",
			state: "partial",
			context: "fresh",
			activity: "needs attention",
			startedAt: 10,
			tokens: 25,
			window: 18,
		}]);
	});

	it("projects typed CI and gate host rows without treating them as child agents", () => {
		const rows = projectAsyncWorkflowRows([], {
			runId: "workflow-1",
			mode: "workflow",
			phases: [],
			nodes: [
				{ id: "ci-check", kind: "host-step", label: "CI checks", status: "completed", hostStep: hostStep() },
				{ id: "review-gate", kind: "host-step", label: "Review gate", status: "completed", hostStep: hostStep({ id: "review-gate", monitorKind: "gate", label: "Review gate", verdict: "inconclusive", reasonCode: "stale-head", detail: "head changed", target: "PR #1614", freshness: { expectedRef: "old-head", observedRef: "new-head", stale: true }, reportPath: "/tmp/reports/gate.json" }) },
			],
		});

		assert.deepEqual(rows, [
			{ name: "CI checks", kind: "ci", state: "done", provider: "github-ci", verdict: "pass" },
			{ name: "Review gate", kind: "gate", state: "done", provider: "github-ci", verdict: "inconclusive", reasonCode: "stale-head", detail: "head changed", target: "PR #1614", freshness: { expectedRef: "old-head", observedRef: "new-head", stale: true }, reportPath: "gate.json" },
		]);
	});

	it("projects done host steps without verdicts as partial", () => {
		const snapshot = projectAsyncStatusSnapshot([job({
			asyncId: "inconclusive-gate",
			status: "running",
			hostSteps: [hostStep({ verdict: undefined })],
		})]);

		assert.equal(snapshot.runs[0]?.children?.[0]?.state, "partial");
	});

	it("reserves bounded snapshot capacity for host steps", () => {
		const snapshot = projectAsyncStatusSnapshot([job({
			asyncId: "bounded-gate",
			status: "running",
			steps: [
				{ agent: "first", status: "running" },
				{ agent: "second", status: "running" },
			],
			hostSteps: [hostStep()],
		})], { maxChildrenPerNode: 2 });

		assert.deepEqual(snapshot.runs[0]?.children?.map(({ kind, id }) => ({ kind, id })), [
			{ kind: "step", id: "step:0" },
			{ kind: "host-step", id: "ci-check" },
		]);
		assert.equal(snapshot.omitted.children, 1);
	});

	it("omits malformed host nodes instead of rendering them as agents", () => {
		const rows = projectAsyncWorkflowRows([], {
			runId: "workflow-1",
			mode: "workflow",
			phases: [],
			nodes: [{ id: "bad", kind: "host-step", label: "bad", status: "running" }],
		});
		assert.deepEqual(rows, []);
	});

	it("annotates authoritative children without projecting unmatched preflight lanes", () => {
		const rows = projectAsyncWorkflowRows([
			{ agent: "worker", workflowKey: "writer.implementation", label: "Writer", status: "running" },
		], {
			version: 1,
			coverage: "complete",
			lanes: [
				{ key: "writer", mode: "mutation", claims: ["src/a.ts"] },
				{ key: "review", mode: "review", expectedOutput: "review.md" },
			],
		});

		assert.deepEqual(rows.map((row) => ({ name: row.name, state: row.state, mode: row.preflight?.mode })), [
			{ name: "writer.implementation · Writer (worker)", state: "running", mode: "mutation" },
		]);
	});

	it("prefers a specific preflight lane over an earlier broad phase alias", () => {
		const rows = projectAsyncWorkflowRows([
			{ agent: "reviewer", workflowKey: "writer.quality.deep", phase: "writer", status: "running" },
		], {
			version: 1,
			coverage: "partial",
			lanes: [
				{ key: "writer", mode: "mutation" },
				{ key: "writer.quality", mode: "review" },
			],
		});

		assert.equal(rows[0]?.preflight?.mode, "review");
	});

	it("projects known runs.lanes stages from the workflow graph, including pending stages", () => {
		const rows = projectAsyncWorkflowRows([{
			agent: "scout",
			workflowKey: "issue-1695.scope-scout",
			label: "scope-scout",
			status: "running",
		}], stagedLaneGraph(), {
			version: 1,
			coverage: "complete",
			lanes: [{ key: "issue-1695", mode: "scout" }],
		});

		for (const [index, key] of stagedLaneKeys.entries()) {
			const row = rows.find((candidate) => candidate.name.includes(key));
			assert.ok(row, `stage ${key} should remain discoverable`);
			assert.equal(row?.state, index === 0 ? "running" : "planned", `stage ${key} state`);
		}
		assert.equal(rows.filter((row) => row.state === "planned").length, stagedLaneKeys.length - 1);
		assert.equal(rows.every((row) => row.preflight?.mode === "scout"), true);
	});

	it("preserves duplicate loaded rows when a declared lane key is reused", () => {
		const rows = projectAsyncWorkflowRows([
			{ agent: "worker", workflowKey: "writer", label: "First", status: "complete" },
			{ agent: "worker", workflowKey: "writer", label: "Second", status: "running" },
		], {
			version: 1,
			coverage: "partial",
			lanes: [{ key: "writer", mode: "mutation" }],
		});

		assert.deepEqual(rows.map((row) => ({ name: row.name, state: row.state })), [
			{ name: "writer · First (worker)", state: "complete" },
			{ name: "writer · Second (worker)", state: "running" },
		]);
	});

	it("projects a materialized workflow child once, as its lane, with the child's live facts", () => {
		const snapshot = projectAsyncStatusSnapshot([materializedWorkflow, materializedRunningChild], { generatedAt: 5_000 });

		assert.deepEqual(snapshot.runs.map((run) => run.id), ["wf-1"]);
		assert.deepEqual(snapshot.runs[0]?.children?.map(({ id, kind, label, state }) => ({ id, kind, label, state })), [
			{ id: "rev-core", kind: "step", label: "rev-core", state: "complete" },
			{ id: "rev-r", kind: "step", label: "rev-r", state: "running" },
			{ id: "rev-parity", kind: "step", label: "rev-parity", state: "queued" },
		]);
		const running = snapshot.runs[0]?.children?.[1];
		assert.equal(running?.startedAt, 1_700);
		assert.deepEqual(running?.activity, { currentTool: "read", toolCount: 3, turnCount: 1 });
		assert.equal(running?.progressText, "[1/2] Reviewing lane");
		assert.equal(running?.progressUpdatedAt, 4_800);
		assert.equal(running?.children, undefined);
		assert.deepEqual(snapshot.omitted, { runs: 0, children: 0, byteLimitExceeded: false });
	});

	it("keeps a folded workflow child's own run id on its lane after the child finishes", () => {
		const running = projectAsyncStatusSnapshot([materializedWorkflow, materializedRunningChild], { generatedAt: 5_000 });
		const runningLane = running.runs[0]?.children?.[1];
		assert.deepEqual({ id: runningLane?.id, runId: runningLane?.runId, state: runningLane?.state }, { id: "rev-r", runId: "child-r", state: "running" });

		const finished = projectAsyncStatusSnapshot([
			job({ ...materializedWorkflow, status: "failed" }),
			job({ ...materializedRunningChild, status: "complete", steps: [{ agent: "reviewer", status: "complete" }] }),
		], { generatedAt: 6_000 });
		assert.deepEqual(finished.runs.map((run) => run.id), ["wf-1"]);
		const lane = finished.runs[0]?.children?.[1];
		assert.deepEqual({ id: lane?.id, runId: lane?.runId, state: lane?.state }, { id: "rev-r", runId: "child-r", state: "complete" });
	});

	it("keeps children matching no lane under their parent and orphaned children at the root", () => {
		const snapshot = projectAsyncStatusSnapshot([materializedWorkflow, materializedRunningChild, unmatchedChild, orphanedChild], { generatedAt: 5_000 });

		assert.deepEqual(snapshot.runs.map((run) => run.id), ["wf-1", "child-orphan"]);
		assert.deepEqual(snapshot.runs[0]?.children?.map(({ id, kind, label }) => ({ id, kind, label })), [
			{ id: "rev-core", kind: "step", label: "rev-core" },
			{ id: "rev-r", kind: "step", label: "rev-r" },
			{ id: "rev-parity", kind: "step", label: "rev-parity" },
			{ id: "child-extra", kind: "subagent", label: "helper" },
		]);
		assert.deepEqual(snapshot.runs[1]?.children?.map(({ kind, label }) => ({ kind, label })), [{ kind: "step", label: "scout" }]);
	});

	it("counts a lane and its materialized child once when the depth cap hides them", () => {
		const snapshot = projectAsyncStatusSnapshot([materializedWorkflow, materializedRunningChild, unmatchedChild], { generatedAt: 5_000, maxDepth: 0 });

		assert.equal(snapshot.runs[0]?.children, undefined);
		assert.equal(snapshot.omitted.children, 4);
	});

	it("assigns a materialized child once and gives its exact run id precedence over a reused lane key", () => {
		const parent = job({
			asyncId: "duplicate-keys",
			status: "running",
			mode: "workflow",
			steps: [
				{ agent: "worker", workflowKey: "same", runId: "old", label: "first", status: "completed" },
				{ agent: "worker", workflowKey: "same", runId: "live", label: "second", status: "running" },
			],
		});
		const child = job({ asyncId: "live", parentWorkflowRunId: parent.asyncId, workflowKey: "same", status: "running", updatedAt: 30 });

		const snapshot = projectAsyncStatusSnapshot([parent, child]);
		assert.deepEqual(snapshot.runs[0]?.children?.map(({ label, state, updatedAt }) => ({ label, state, updatedAt })), [
			{ label: "first", state: "complete", updatedAt: undefined },
			{ label: "second", state: "running", updatedAt: 30 },
		]);
		assert.equal(projectAsyncStatusSnapshot([parent, child], { maxDepth: 0 }).omitted.children, 2);
	});

	it("keeps live children visible as roots when their workflow parent is not running", () => {
		const parent = job({
			asyncId: "paused-parent",
			status: "paused",
			mode: "workflow",
			updatedAt: 200,
			steps: [{ agent: "worker", workflowKey: "lane", runId: "live-child", status: "paused" }],
			nestedChildren: [{ id: "live-child", state: "running", agent: "worker" }],
		});
		const child = job({
			asyncId: "live-child",
			parentWorkflowRunId: parent.asyncId,
			workflowKey: "lane",
			status: "running",
			updatedAt: 100,
			steps: [{ agent: "worker", status: "running" }],
		});

		const snapshot = projectAsyncStatusSnapshot([parent, child]);
		assert.deepEqual(snapshot.runs.map(({ id, state }) => ({ id, state })), [
			{ id: "live-child", state: "running" },
			{ id: "paused-parent", state: "paused" },
		]);
		assert.deepEqual(snapshot.runs[0]?.children?.map((step) => step.id), ["step:0"]);
		assert.equal(snapshot.runs[1]?.children, undefined);
		assert.deepEqual(snapshot.omitted, { runs: 0, children: 0, byteLimitExceeded: false });

		const depthCapped = projectAsyncStatusSnapshot([parent, child], { maxDepth: 0 });
		assert.deepEqual(depthCapped.omitted, { runs: 0, children: 1, byteLimitExceeded: false });

		const capped = projectAsyncStatusSnapshot([parent, child], { maxRuns: 1 });
		assert.deepEqual(capped.runs.map((run) => run.id), ["live-child"]);
		assert.deepEqual(capped.omitted, { runs: 1, children: 0, byteLimitExceeded: false });

		const queued = projectAsyncStatusSnapshot([job({ ...parent, status: "complete" }), job({ ...child, status: "queued" })]);
		assert.deepEqual(queued.runs.map((run) => run.id), ["live-child", "paused-parent"]);
		assert.equal(queued.runs[1]?.children, undefined);
		assert.deepEqual(queued.omitted, { runs: 0, children: 0, byteLimitExceeded: false });
	});

	it("keeps cyclic workflow parent links visible as roots", () => {
		const first = job({ asyncId: "cycle-a", status: "complete", mode: "workflow", parentWorkflowRunId: "cycle-b" });
		const second = job({ asyncId: "cycle-b", status: "complete", mode: "workflow", parentWorkflowRunId: "cycle-a" });

		const snapshot = projectAsyncStatusSnapshot([first, second]);
		assert.deepEqual(snapshot.runs.map((run) => run.id), ["cycle-a", "cycle-b"]);
		assert.deepEqual(snapshot.omitted, { runs: 0, children: 0, byteLimitExceeded: false });
	});

	it("orders unmatched materialized children deterministically before applying child caps", () => {
		const parent = job({ asyncId: "ordered-parent", status: "running", mode: "workflow" });
		const first = job({ asyncId: "child-a", parentWorkflowRunId: parent.asyncId, status: "complete", updatedAt: 10 });
		const second = job({ asyncId: "child-b", parentWorkflowRunId: parent.asyncId, status: "complete", updatedAt: 20 });
		const options = { maxChildrenPerNode: 1 };

		const forward = projectAsyncStatusSnapshot([parent, first, second], options);
		const reversed = projectAsyncStatusSnapshot([parent, second, first], options);
		assert.deepEqual(forward.runs[0]?.children?.map((child) => child.id), ["child-b"]);
		assert.deepEqual(reversed.runs[0]?.children?.map((child) => child.id), ["child-b"]);
		assert.equal(forward.omitted.children, 1);
	});

	it("reports the model and thinking level each step runs on", () => {
		const snapshot = projectAsyncStatusSnapshot([
			job({
				asyncId: "fanout",
				status: "running",
				steps: [
					{ agent: "worker", status: "running", model: "openai-codex/gpt-6.1-sol:medium", thinking: "medium" },
					{ agent: "scout", status: "pending" },
					{ agent: "planner", status: "running", model: "pi-claude-cli/claude-haiku-4-5:low" },
				],
			}),
			materializedWorkflow,
			job({ ...materializedRunningChild, steps: [{ agent: "reviewer", status: "running", model: "anthropic/claude-haiku-4-5" }] }),
		], { generatedAt: 5_000 });

		const fanout = snapshot.runs.find((run) => run.id === "fanout");
		assert.deepEqual(fanout?.children?.map(({ model, thinking }) => ({ model, thinking })), [
			{ model: "openai-codex/gpt-6.1-sol", thinking: "medium" },
			{ model: undefined, thinking: undefined },
			{ model: "pi-claude-cli/claude-haiku-4-5", thinking: "low" },
		]);
		const lane = snapshot.runs.find((run) => run.id === "wf-1")?.children?.find((child) => child.id === "rev-r");
		assert.equal(lane?.model, "anthropic/claude-haiku-4-5");
		assert.equal(fanout?.model, undefined);
	});

	it("reports the agent each step runs as", () => {
		const snapshot = projectAsyncStatusSnapshot([
			job({ asyncId: "fanout", status: "running", steps: [{ agent: "worker", status: "running" }, { agent: "scout", status: "pending" }] }),
			materializedWorkflow,
			job({ ...materializedRunningChild, steps: [{ agent: "reviewer-strict", status: "running" }] }),
		], { generatedAt: 5_000 });

		const fanout = snapshot.runs.find((run) => run.id === "fanout");
		assert.deepEqual(fanout?.children?.map(({ agent }) => agent), ["worker", "scout"]);
		assert.equal(fanout?.agent, undefined);
		const lanes = snapshot.runs.find((run) => run.id === "wf-1")?.children;
		assert.equal(lanes?.find((child) => child.id === "rev-r")?.agent, "reviewer-strict");
		assert.equal(lanes?.find((child) => child.id === "rev-parity")?.agent, "reviewer");
	});

	it("derives safe end times only for terminal steps", () => {
		const snapshot = projectAsyncStatusSnapshot([job({
			asyncId: "step-times",
			status: "running",
			steps: [
				{ agent: "finished", status: "completed", startedAt: 1_500, durationMs: 2_500 },
				{ agent: "active", status: "running", startedAt: 1_500, durationMs: 2_500 },
				{ agent: "overflow", status: "completed", startedAt: Number.MAX_SAFE_INTEGER, durationMs: Number.MAX_SAFE_INTEGER },
			],
		})], { generatedAt: 9_000 });

		const [finished, active, overflow] = snapshot.runs[0]?.children ?? [];
		assert.deepEqual({ endedAt: finished?.endedAt, updatedAt: finished?.updatedAt }, { endedAt: 4_000, updatedAt: 4_000 });
		assert.deepEqual({ endedAt: active?.endedAt, updatedAt: active?.updatedAt }, { endedAt: undefined, updatedAt: 1_500 });
		assert.deepEqual({ endedAt: overflow?.endedAt, updatedAt: overflow?.updatedAt }, { endedAt: undefined, updatedAt: Number.MAX_SAFE_INTEGER });
	});
});
