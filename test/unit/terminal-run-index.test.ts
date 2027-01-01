import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { encodeIndexSegment } from "../../src/runs/background/index-segment.ts";
import { readRecentTerminalRunIndex, TERMINAL_RUN_INDEX_DIR, updateTerminalRunIndex } from "../../src/runs/background/terminal-run-index.ts";
import type { AsyncStatus } from "../../src/shared/types.ts";

describe("terminal run index", () => {
	it("skips markers that ended before endedAfter without reading them", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-terminal-index-"));
		try {
			const sessionId = "session-ended-after";
			const writeRun = (runId: string, endedAt: number) => {
				const status = { runId, sessionId, mode: "workflow", state: "failed", startedAt: endedAt - 1, endedAt } satisfies Partial<AsyncStatus>;
				fs.mkdirSync(path.join(root, runId), { recursive: true });
				fs.writeFileSync(path.join(root, runId, "status.json"), JSON.stringify(status));
				updateTerminalRunIndex(path.join(root, runId), status as AsyncStatus);
			};
			writeRun("recent", 5_000);
			writeRun("old", 1_000);
			// An unreadable marker is removed when read, so its survival proves it was not read.
			const sessionDir = path.join(root, TERMINAL_RUN_INDEX_DIR, encodeIndexSegment(sessionId));
			const oldMarker = fs.readdirSync(sessionDir).find((name) => name.endsWith(`-${encodeIndexSegment("old")}.json`))!;
			fs.writeFileSync(path.join(sessionDir, oldMarker), "{not json");

			assert.deepEqual(readRecentTerminalRunIndex(root, { sessionId, endedAfter: 2_000 }), ["recent"]);
			assert.equal(fs.existsSync(path.join(sessionDir, oldMarker)), true, "the old marker was not read");
			assert.deepEqual(readRecentTerminalRunIndex(root, { sessionId, endedAfter: 5_000 }), ["recent"], "a run that ended exactly then is kept");
			assert.deepEqual(readRecentTerminalRunIndex(root, { sessionId }), ["recent"]);
			assert.equal(fs.existsSync(path.join(sessionDir, oldMarker)), false, "without endedAfter it is read, and removed as invalid");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	it("lists only top-level workflows within the limit and keeps no duplicate markers", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-terminal-index-mode-"));
		try {
			const sessionId = "session-mode";
			const writeRun = (runId: string, mode: AsyncStatus["mode"], endedAt: number, statusSessionId = sessionId, parentWorkflowRunId?: string) => {
				const status = { runId, sessionId, mode, state: "complete", startedAt: endedAt - 1, endedAt, ...(parentWorkflowRunId ? { parentWorkflowRunId } : {}) } satisfies Partial<AsyncStatus>;
				const dir = path.join(root, runId);
				fs.mkdirSync(dir, { recursive: true });
				fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ ...status, sessionId: statusSessionId }));
				updateTerminalRunIndex(dir, status as AsyncStatus);
			};
			writeRun("older-workflow", "workflow", 1_000);
			writeRun("single", "single", 2_000);
			writeRun("workflow", "workflow", 3_000);
			// The later marker names the same single run. Both markers must still be validated/deduplicated.
			writeRun("single", "single", 4_000);
			writeRun("stale", "single", 5_000, "other-session");
			writeRun("nested-workflow", "workflow", 6_000, sessionId, "workflow");
			const sessionDir = path.join(root, TERMINAL_RUN_INDEX_DIR, encodeIndexSegment(sessionId));
			assert.deepEqual(readRecentTerminalRunIndex(root, { sessionId, topLevelWorkflows: true, limit: 2 }), ["workflow", "older-workflow"], "the limit counts only top-level workflows");
			assert.equal(fs.readdirSync(sessionDir).length, 6, "markers of other runs were not read");
			assert.deepEqual(readRecentTerminalRunIndex(root, { sessionId }), ["nested-workflow", "single", "workflow", "older-workflow"]);
			assert.equal(fs.readdirSync(sessionDir).length, 4, "stale and duplicate markers were removed, valid single marker retained");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

});
