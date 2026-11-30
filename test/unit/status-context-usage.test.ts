import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { formatAsyncRunList, type AsyncRunSummary } from "../../src/runs/background/async-status.ts";
import { inspectSubagentStatus } from "../../src/runs/background/run-status.ts";
import { formatCurrentContextUsage } from "../../src/shared/formatters.ts";

describe("a child's current context in run status", () => {
	it("reports the current window against the model's context limit", () => {
		assert.equal(formatCurrentContextUsage({ window: 84_000 }, 200_000), "ctx 84k/200k (42%)");
		assert.equal(formatCurrentContextUsage({ window: 84_000, windowPeak: 86_000 }, 200_000), "ctx 84k/200k (42%)", "a peak close to the window is not repeated");
		assert.equal(formatCurrentContextUsage({ window: 30_000, windowPeak: 150_000 }, 200_000), "ctx 30k/200k (15%), peak 150k", "after a compaction the current window is what counts");
	});

	it("says nothing without a window or a known limit", () => {
		assert.equal(formatCurrentContextUsage({}, 200_000), undefined);
		assert.equal(formatCurrentContextUsage({ window: 1_000 }, undefined), undefined);
		assert.equal(formatCurrentContextUsage({ window: 1_000 }, 0), undefined);
	});

	it("shows it in the status line the parent reads, next to the tokens spent", () => {
		const summary = {
			id: "run-ctx", asyncDir: "/tmp/run-ctx", mode: "single", state: "complete", startedAt: 0, lastUpdate: 0,
			steps: [{ index: 0, agent: "worker", label: "map tests", status: "complete", tokens: { input: 900_000, output: 300_000, total: 1_200_000, window: 84_000, windowPeak: 90_000 }, contextLimit: 200_000 }],
		} as unknown as AsyncRunSummary;
		assert.match(formatAsyncRunList([summary]), /\| ctx 84k\/200k \(42%\) \| 1\.2M tok/u);
		const unknownLimit = { ...summary, steps: [{ ...summary.steps[0]!, contextLimit: undefined }] } as unknown as AsyncRunSummary;
		const line = formatAsyncRunList([unknownLimit]);
		assert.doesNotMatch(line, /ctx \d/u, "no limit known: only the tokens spent");
		assert.match(line, /1\.2M tok/u);
	});

	it("shows it in one run's status, where the parent checks a child before resuming it", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-status-ctx-"));
		try {
			const asyncDir = path.join(root, "runs", "ctx-run");
			fs.mkdirSync(asyncDir, { recursive: true });
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({
				runId: "ctx-run", mode: "single", state: "complete", startedAt: 1, lastUpdate: 2,
				steps: [{ agent: "worker", status: "complete", tokens: { input: 900_000, output: 300_000, total: 1_200_000, window: 84_000, windowPeak: 90_000 }, contextLimit: 200_000 }],
			}));
			const result = inspectSubagentStatus({ id: "ctx-run" }, { asyncDirRoot: path.join(root, "runs"), resultsDir: path.join(root, "results") });
			const text = result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
			assert.match(text, /Step 1: worker complete, ctx 84k\/200k \(42%\), 1\.2M tok/u);
			fs.writeFileSync(path.join(asyncDir, "status.json"), JSON.stringify({ runId: "ctx-run", mode: "single", state: "complete", startedAt: 1, lastUpdate: 2, steps: [{ agent: "worker", status: "complete" }] }));
			const bare = inspectSubagentStatus({ id: "ctx-run" }, { asyncDirRoot: path.join(root, "runs"), resultsDir: path.join(root, "results") });
			assert.match(bare.content.map((part) => part.type === "text" ? part.text : "").join("\n"), /Step 1: worker complete$/mu, "no usage recorded: unchanged line");
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
});
