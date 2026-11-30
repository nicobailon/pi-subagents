import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import { serializeHerdrPiLaunch } from "../../src/runs/shared/herdr-placed-run.ts";
import { closePlacedRunPanes, openPlacedRunPanes } from "../../src/runs/shared/placed-run-panes.ts";
import { revivedChildLabel } from "../../src/runs/foreground/subagent-executor.ts";
import type { PlacementPaneHost, PlacementSockets } from "../../src/runs/shared/placement-host.ts";

const runtime = { runId: "run", agent: "worker", childIndex: 0, fanoutChild: false, depth: 1, maxDepth: 1, inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false };
const rexLocal = { provider: "rex" as const, id: "local" as const, session: "session:s1", cwd: "/repo" };
const rexSsh = { provider: "rex" as const, id: "gpu", target: "gpu.example", cwd: "/repo" };

function placed(machine: ChildSessionLaunch["machine"], sessionFile: string): ChildSessionLaunch {
	return { cwd: "/repo", machine, remoteResources: { agent: "worker" }, storage: { kind: "file", sessionFile }, extensionPaths: [], ambientExtensions: true, hooks: [], noSkills: true, noContextFiles: true, tools: ["read"], runtime } as ChildSessionLaunch;
}

function tempDir(): string { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "placed-resume-"))); }

describe("pane-placed children save and restore their own transcript", () => {
	it("hands a pane on this machine its session file, fresh or existing", () => {
		const dir = tempDir();
		try {
			const sessionFile = path.join(dir, "run-0", "session.jsonl");
			const fresh = serializeHerdrPiLaunch(placed(rexLocal, sessionFile));
			assert.deepEqual(fresh.args.slice(-2), ["--session", sessionFile], "a fresh child saves where the run records it");
			assert.equal(fresh.sessionFile, sessionFile);
			fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
			fs.writeFileSync(sessionFile, "{}\n");
			const restored = serializeHerdrPiLaunch(placed(rexLocal, sessionFile));
			assert.deepEqual(restored.args.slice(-2), ["--session", sessionFile], "an existing transcript is restored in the new pane");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("keeps refusing a restore on another machine, and gives it no local path", () => {
		const dir = tempDir();
		try {
			const sessionFile = path.join(dir, "session.jsonl");
			const fresh = serializeHerdrPiLaunch(placed(rexSsh, sessionFile));
			assert.equal(fresh.args.includes("--session"), false, "a remote pane cannot reach the local file");
			assert.equal(fresh.sessionFile, undefined);
			fs.writeFileSync(sessionFile, "{}\n");
			assert.throws(() => serializeHerdrPiLaunch(placed(rexSsh, sessionFile)), /does not support fork, resume, or revival/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});
});

describe("closing a finished placed run's panes", () => {
	const record = (journalDir: string, name: string, sourceRunId: string, paneId: string, state = "ready") =>
		fs.writeFileSync(path.join(journalDir, `${name}.json`), JSON.stringify({ version: 1, identity: { runId: name, machineId: "local", target: "local", session: "session:s1", workspaceId: "session:s1", tabId: `window:${paneId}`, paneId, terminalId: paneId, agentName: `pi-${name}`, nativeSessionId: "native", cwd: "/repo", runtimeDir: "/tmp/rt" }, machine: rexLocal, sourceRunId, state, updatedAt: 1 }));
	const fakeHost = (closed: string[], failFor?: string) => async () => ({
		connect: async () => ({ close: async () => {} }),
		closeOwnedPane: async (_connection: unknown, owned: { paneId: string }) => { if (owned.paneId === failFor) throw new Error("server unreachable"); closed.push(owned.paneId); },
	}) as unknown as PlacementPaneHost<PlacementSockets>;

	it("closes only that run's open panes and marks them closed", async () => {
		const journalDir = tempDir();
		try {
			record(journalDir, "a_1", "run-a", "block:a1");
			record(journalDir, "a_2", "run-a", "block:a2", "closed");
			record(journalDir, "b_1", "run-b", "block:b1");
			fs.writeFileSync(path.join(journalDir, "legacy.json"), JSON.stringify({ version: 1, identity: { runId: "legacy" }, state: "ready" }));
			assert.deepEqual(openPlacedRunPanes("run-a", journalDir).map((pane) => pane.identity.paneId), ["block:a1"]);
			const closed: string[] = [];
			const result = await closePlacedRunPanes("run-a", { journalDir, hostFor: fakeHost(closed) });
			assert.deepEqual(result, { closed: 1, failures: [] });
			assert.deepEqual(closed, ["block:a1"]);
			assert.equal(JSON.parse(fs.readFileSync(path.join(journalDir, "a_1.json"), "utf8")).state, "closed");
			assert.deepEqual(openPlacedRunPanes("run-a", journalDir), [], "nothing left to close");
			assert.deepEqual(openPlacedRunPanes("run-b", journalDir).map((pane) => pane.identity.paneId), ["block:b1"], "other runs untouched");
		} finally { fs.rmSync(journalDir, { recursive: true, force: true }); }
	});

	it("reports a pane it could not close and leaves it open in the journal", async () => {
		const journalDir = tempDir();
		try {
			record(journalDir, "a_1", "run-a", "block:a1");
			const result = await closePlacedRunPanes("run-a", { journalDir, hostFor: fakeHost([], "block:a1") });
			assert.equal(result.closed, 0);
			assert.match(result.failures[0] ?? "", /block:a1: server unreachable/u);
			assert.equal(openPlacedRunPanes("run-a", journalDir).length, 1, "still open, so a resume keeps refusing");
		} finally { fs.rmSync(journalDir, { recursive: true, force: true }); }
	});
});

describe("a revived child keeps its name", () => {
	it("reuses the source child's label, without the agent prefix", () => {
		assert.equal(revivedChildLabel({ agent: "delegate", sessionName: "delegate: memory test" }), "memory test");
		assert.equal(revivedChildLabel({ agent: "worker", sessionName: "Map the tests" }), "Map the tests", "a workflow label has no prefix");
		assert.equal(revivedChildLabel({ agent: "worker", sessionName: "  " }), undefined);
		assert.equal(revivedChildLabel({ agent: "worker" }), undefined, "no name: the revival names itself");
	});
});
