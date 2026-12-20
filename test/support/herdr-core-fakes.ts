import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HerdrCoreConnection } from "../../src/runs/shared/herdr-core-host.ts";
import type { PlacementMachineAccess } from "../../src/runs/shared/placement-host.ts";

export function tempDir(prefix: string): string { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }

/** A Herdr Core connection whose parent is terminal t1; `terminal.run`, `terminal.get` and `terminal.kill` answer `terminal`. */
export function fakeCoreConnection(calls: Array<{ method: string; params: Record<string, unknown> }>, terminal: Record<string, unknown> = { address: "t2", parent: "t1", state: "live", labels: { "pi-subagents.run": "run", "pi-subagents.agent": "pi-run" } }, access?: PlacementMachineAccess): HerdrCoreConnection {
	return {
		parentTerminal: "t1",
		...(access ? { access } : {}),
		client: {
			async call(method, params = {}) { calls.push({ method, params }); if (method === "terminal.run" || method === "terminal.get" || method === "terminal.kill") return terminal as never; return {} as never; },
			async subscribe() { return () => {}; },
			async subscribeParams(_params, _listener, _lost, accepts) { assert.equal(accepts?.({ terminals: [terminal] }), true); return () => {}; },
		},
		async forwardRemoteSocket(socketPath) { return { socketPath, async close() {} }; },
		async close() {},
	};
}
