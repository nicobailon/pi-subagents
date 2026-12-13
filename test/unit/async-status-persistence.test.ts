import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runSubagent } from "../../src/runs/background/subagent-runner.ts";
import { DEFAULT_CONTROL_CONFIG } from "../../src/runs/shared/subagent-control.ts";
import { createFakeChildSessions } from "../support/fake-child-session.ts";

test("a locked coalesced status write is retried without ending the runner", { timeout: 30_000 }, async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-async-status-lock-"));
	const asyncDir = path.join(root, "runs", "status-lock");
	const statusPath = path.join(asyncDir, "status.json");
	const resultPath = path.join(root, "result.json");
	const releasePath = path.join(root, "release-child");
	t.after(() => {
		// Release the fixture even if an uncaught timer error ends the test before the runner returns.
		if (fs.existsSync(root)) fs.writeFileSync(releasePath, "");
	});
	const output = "child progress before lock recovery";
	// A tool result exercises the coalescer without putting the child into final-reply settlement.
	fs.writeFileSync(path.join(root, "pending-child.json"), JSON.stringify({ steps: [
		{ jsonl: [{ type: "message_end", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: output }] } }] },
		{ waitForPath: releasePath, jsonl: [{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } }] },
	] }));
	const originalRename = fs.renameSync;
	const attempts = new Map<string, number>();
	t.mock.method(Atomics, "wait", () => "timed-out");
	fs.renameSync = (from, to) => {
		if (to === statusPath && fs.readFileSync(from, "utf8").includes(output) && !fs.existsSync(releasePath)) {
			const tempPath = String(from);
			attempts.set(tempPath, (attempts.get(tempPath) ?? 0) + 1);
			// Keep the lock through the first deferred retry as well as the original write.
			if (attempts.size <= 2) throw Object.assign(new Error("EPERM: status.json rename is locked"), { code: "EPERM" });
			originalRename(from, to);
			fs.writeFileSync(releasePath, "");
			return;
		}
		originalRename(from, to);
	};
	syncBuiltinESMExports();
	const { factory } = createFakeChildSessions(() => root);
	try {
		await runSubagent({
			id: "status-lock", steps: [{ agent: "worker", task: "write a status update" }],
			resultPath, cwd: root, asyncDir, artifactConfig: { enabled: false },
			share: false, placeholder: "{previous}", sessionId: "status-lock-test", timeoutMs: 10_000,
			controlConfig: { ...DEFAULT_CONTROL_CONFIG, enabled: false },
		}, factory);
		assert.ok(fs.existsSync(releasePath), "the deferred snapshot should land before the child continues");
		assert.deepEqual([...attempts.values()].slice(1), [1, 1], "each deferred retry should try the rename only once");
		assert.equal(JSON.parse(fs.readFileSync(resultPath, "utf8")).success, true);
		assert.equal(JSON.parse(fs.readFileSync(statusPath, "utf8")).state, "complete");
	} finally {
		fs.renameSync = originalRename;
		syncBuiltinESMExports();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
