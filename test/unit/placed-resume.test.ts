import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import { serializeHerdrPiLaunch } from "../../src/runs/shared/herdr-placed-run.ts";
import { buildRunnerChildLaunch } from "../../src/runs/background/runner-child-launch.ts";
import { closePlacedRunPanes, openPlacedRunPanes, paneConfirmedGone, type PlacedRunPaneRecord } from "../../src/runs/shared/placed-run-panes.ts";
import { revivedChildLabel } from "../../src/runs/foreground/subagent-executor.ts";
import type { PlacementPaneHost, PlacementSockets } from "../../src/runs/shared/placement-host.ts";

const runtime = { runId: "run", agent: "worker", childIndex: 0, fanoutChild: false, depth: 1, maxDepth: 1, inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false };
const rexLocal = { provider: "rex" as const, id: "local" as const, session: "session:s1", cwd: "/repo" };
const rexSsh = { provider: "rex" as const, id: "gpu", target: "gpu.example", cwd: "/repo" };

function placed(machine: ChildSessionLaunch["machine"], sessionFile: string, restoresOwnSession?: boolean): ChildSessionLaunch {
	return { cwd: "/repo", machine, remoteResources: { agent: "worker" }, storage: { kind: "file", sessionFile }, ...(restoresOwnSession ? { restoresOwnSession } : {}), extensionPaths: [], ambientExtensions: true, hooks: [], noSkills: true, noContextFiles: true, tools: ["read"], runtime } as ChildSessionLaunch;
}

function tempDir(): string { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "placed-resume-"))); }

describe("pane-placed children save and restore their own transcript", () => {
	it("hands a pane on this machine its session file, fresh or its own saved one", () => {
		const dir = tempDir();
		try {
			const sessionFile = path.join(dir, "run-0", "session.jsonl");
			const fresh = serializeHerdrPiLaunch(placed(rexLocal, sessionFile));
			assert.deepEqual(fresh.args.slice(-2), ["--session", sessionFile], "a fresh child saves where the run records it");
			assert.equal(fresh.sessionFile, sessionFile);
			fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
			fs.writeFileSync(sessionFile, "{}\n");
			const restored = serializeHerdrPiLaunch(placed(rexLocal, sessionFile, true));
			assert.deepEqual(restored.args.slice(-2), ["--session", sessionFile], "the child's own saved transcript is restored in the new pane");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("refuses a fork on this machine: an existing transcript that is not the child's own", () => {
		const dir = tempDir();
		try {
			const forkFile = path.join(dir, "fork.jsonl");
			fs.writeFileSync(forkFile, "{}\n");
			assert.throws(() => serializeHerdrPiLaunch(placed(rexLocal, forkFile)), /^Error: A placed Pi child does not support forked context; use fresh context\.$/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("the runner marks only a resume or an abort-recovery retry as restoring the child's own session", () => {
		const dir = tempDir();
		try {
			const sessionFile = path.join(dir, "session.jsonl");
			fs.writeFileSync(sessionFile, "{}\n");
			const build = (step: { restoresOwnSession?: boolean; context?: "fork" }, retryOfOwnSession?: boolean) => buildRunnerChildLaunch({ agent: "worker", task: "inspect", machine: rexLocal, cwd: rexLocal.cwd, sessionFile, tools: ["read"], inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, ...step }, { cwd: "/repo", id: "run-own", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {}, ...(retryOfOwnSession ? { retryOfOwnSession } : {}) }).session;
			assert.deepEqual(serializeHerdrPiLaunch(build({ restoresOwnSession: true })).args.slice(-2), ["--session", sessionFile], "a resume reopens it");
			assert.deepEqual(serializeHerdrPiLaunch(build({ context: "fork" }, true)).args.slice(-2), ["--session", sessionFile], "a retry resumes what its first attempt saved");
			assert.throws(() => serializeHerdrPiLaunch(build({ context: "fork" })), /does not support forked context/u, "a fork's first launch does not");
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
			assert.throws(() => serializeHerdrPiLaunch(placed(rexSsh, sessionFile, true)), /does not support fork, resume, or revival/u, "a resume cannot reach a file on this machine either");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});
});

describe("closing a finished placed run's panes", () => {
	const record = (journalDir: string, name: string, sourceRunId: string, paneId: string, extra: { state?: string; sessionFile?: string } = {}) =>
		fs.writeFileSync(path.join(journalDir, `${name}.json`), JSON.stringify({ version: 1, identity: { runId: name, machineId: "local", target: "local", session: "session:s1", workspaceId: "session:s1", tabId: `window:${paneId}`, paneId, terminalId: paneId, agentName: `pi-${name}`, nativeSessionId: "native", cwd: "/repo", runtimeDir: "/tmp/rt" }, machine: rexLocal, sourceRunId, ...(extra.sessionFile ? { sessionFile: extra.sessionFile } : {}), state: extra.state ?? "ready", updatedAt: 1 }));
	const fakeHost = (closed: string[], failFor?: string) => async () => ({
		connect: async () => ({ close: async () => {} }),
		closeOwnedPane: async (_connection: unknown, owned: { paneId: string }) => { if (owned.paneId === failFor) throw new Error("server unreachable"); closed.push(owned.paneId); },
	}) as unknown as PlacementPaneHost<PlacementSockets>;
	const notGone = async () => false;

	it("closes only that run's open panes and marks them closed", async () => {
		const journalDir = tempDir();
		try {
			record(journalDir, "a_1", "run-a", "block:a1");
			record(journalDir, "a_2", "run-a", "block:a2", { state: "closed" });
			record(journalDir, "b_1", "run-b", "block:b1");
			fs.writeFileSync(path.join(journalDir, "legacy.json"), JSON.stringify({ version: 1, identity: { runId: "legacy" }, state: "ready" }));
			assert.deepEqual(openPlacedRunPanes({ sourceRunId: "run-a" }, journalDir).map((pane) => pane.identity.paneId), ["block:a1"], "an older record without a run is skipped");
			const closed: string[] = [];
			const result = await closePlacedRunPanes({ sourceRunId: "run-a" }, { journalDir, hostFor: fakeHost(closed), confirmGone: notGone });
			assert.deepEqual(result, { closed: 1, failures: [] });
			assert.deepEqual(closed, ["block:a1"]);
			assert.equal(JSON.parse(fs.readFileSync(path.join(journalDir, "a_1.json"), "utf8")).state, "closed");
			assert.deepEqual(openPlacedRunPanes({ sourceRunId: "run-a" }, journalDir), [], "nothing left to close");
			assert.deepEqual(openPlacedRunPanes({ sourceRunId: "run-b" }, journalDir).map((pane) => pane.identity.paneId), ["block:b1"], "other runs untouched");
		} finally { fs.rmSync(journalDir, { recursive: true, force: true }); }
	});

	it("also closes the pane of an earlier resume that writes the same transcript", async () => {
		const journalDir = tempDir();
		try {
			const transcript = path.join(journalDir, "session.jsonl");
			fs.writeFileSync(transcript, "{}\n");
			record(journalDir, "a_1", "run-a", "block:a1", { state: "closed", sessionFile: transcript });
			record(journalDir, "b_1", "run-b", "block:b1", { sessionFile: transcript });
			record(journalDir, "c_1", "run-c", "block:c1", { sessionFile: path.join(journalDir, "other.jsonl") });
			const closed: string[] = [];
			await closePlacedRunPanes({ sourceRunId: "run-a", sessionFile: transcript }, { journalDir, hostFor: fakeHost(closed), confirmGone: notGone });
			assert.deepEqual(closed, ["block:b1"], "resuming A again closes B's pane, which writes A's transcript");
		} finally { fs.rmSync(journalDir, { recursive: true, force: true }); }
	});

	it("counts a pane the host confirms gone as closed, and reports one it cannot close", async () => {
		const journalDir = tempDir();
		try {
			record(journalDir, "a_1", "run-a", "block:a1");
			const gone = await closePlacedRunPanes({ sourceRunId: "run-a" }, { journalDir, hostFor: fakeHost([], "block:a1"), confirmGone: async () => true });
			assert.deepEqual(gone, { closed: 1, failures: [] }, "the user closed it already");
			record(journalDir, "a_2", "run-a", "block:a2");
			const stuck = await closePlacedRunPanes({ sourceRunId: "run-a" }, { journalDir, hostFor: fakeHost([], "block:a2"), confirmGone: notGone });
			assert.equal(stuck.closed, 0);
			assert.match(stuck.failures[0] ?? "", /block:a2: server unreachable/u);
			assert.equal(openPlacedRunPanes({ sourceRunId: "run-a" }, journalDir).length, 1, "still open, so a resume keeps refusing");
		} finally { fs.rmSync(journalDir, { recursive: true, force: true }); }
	});

	it("refuses to guess when the journal cannot be read", () => {
		const journalDir = tempDir();
		try {
			assert.deepEqual(openPlacedRunPanes({ sourceRunId: "run-a" }, path.join(journalDir, "missing")), [], "no journal yet: no panes");
			fs.writeFileSync(path.join(journalDir, "bad.json"), "{not json");
			assert.throws(() => openPlacedRunPanes({ sourceRunId: "run-a" }, journalDir), /Cannot read placed-run journal record/u);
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

describe("confirming a pane is gone after a failed close", () => {
	const recordFor = (provider: "herdr" | "herdr-core" | "rex"): PlacedRunPaneRecord => ({ file: "/x", identity: { runId: "r", machineId: "local", target: "local", session: null, workspaceId: "w", tabId: "t", paneId: "p1", terminalId: "term1", agentName: "pi-r", nativeSessionId: "n", cwd: "/repo", runtimeDir: "/rt" }, machine: { provider, id: "local" } as never, sourceRunId: "r", state: "ready" });
	const host = (panes: () => Promise<unknown>) => ({ panes }) as unknown as PlacementPaneHost<PlacementSockets>;
	const connection = {} as PlacementSockets;

	it("Herdr: gone when the session snapshot no longer lists the agent", async () => {
		assert.equal(await paneConfirmedGone(host(async () => ({ agents: [{ terminal_id: "other" }] })), connection, recordFor("herdr")), true);
		assert.equal(await paneConfirmedGone(host(async () => ({ agents: [{ terminal_id: "term1" }] })), connection, recordFor("herdr")), false);
	});

	it("Herdr Core: gone when the terminal is not live or does not exist; a lost connection is not a confirmation", async () => {
		assert.equal(await paneConfirmedGone(host(async () => ({ terminals: [{ address: "term1", state: "exited" }] })), connection, recordFor("herdr-core")), true);
		assert.equal(await paneConfirmedGone(host(async () => ({ terminals: [{ address: "term1", state: "live" }] })), connection, recordFor("herdr-core")), false);
		assert.equal(await paneConfirmedGone(host(async () => { throw Object.assign(new Error("terminal term1 not found"), { code: "not_found" }); }), connection, recordFor("herdr-core")), true);
		assert.equal(await paneConfirmedGone(host(async () => { throw new Error("socket closed"); }), connection, recordFor("herdr-core")), false);
	});

	it("Rex: its own close already handles a gone block, so a later failure is never read as gone", async () => {
		assert.equal(await paneConfirmedGone(host(async () => { throw new Error("block not found"); }), connection, recordFor("rex")), false);
	});
});

