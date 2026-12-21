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
import { localMachineAccess } from "../../src/runs/shared/local-machine-access.ts";
import { recordSessionReplacement, recordSessionStart } from "../../src/shared/session-succession.ts";
import { inheritedRexFork } from "../../src/runs/shared/rex-machine.ts";
import { deriveForkPromptCacheKey } from "../../src/runs/shared/child-tool-plan.ts";

const runtime = { runId: "run", agent: "worker", childIndex: 0, fanoutChild: false, depth: 1, maxDepth: 1, inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false, fast: false };
const rexLocal = { provider: "rex" as const, id: "local" as const, session: "session:s1", cwd: "/repo" };
const rexSsh = { provider: "rex" as const, id: "gpu", target: "gpu.example", cwd: "/repo" };

function placed(machine: ChildSessionLaunch["machine"], sessionFile: string, restoresOwnSession?: boolean): ChildSessionLaunch {
	return { cwd: "/repo", machine, remoteResources: { agent: "worker" }, storage: { kind: "file", sessionFile }, ...(restoresOwnSession ? { restoresOwnSession } : {}), extensionPaths: [], ambientExtensions: true, hooks: [], noSkills: true, noContextFiles: true, tools: ["read"], runtime } as ChildSessionLaunch;
}

function tempDir(): string { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "placed-resume-"))); }

describe("pane-placed children save and restore their own transcript", () => {
	it("keeps the original fork identity separate from the session taking over the child", () => {
		const dir = tempDir(), original = path.join(dir, "a.jsonl"), supervisor = path.join(dir, "b.jsonl"), file = path.join(dir, "branch.jsonl");
		try {
			const save = (file: string, id: string, parentSession?: string) => fs.writeFileSync(file, JSON.stringify({ type: "session", id, parentSession, timestamp: new Date().toISOString() }) + "\n");
			save(original, "A"); save(supervisor, "B"); save(file, "child", original);
			assert.equal(inheritedRexFork(supervisor, file), undefined);
			recordSessionReplacement(supervisor, original);
			const inheritedFork = inheritedRexFork(supervisor, file);
			assert.deepEqual(inheritedFork, { parentFile: original, parentId: "A", childId: "child" });
			const launch = buildRunnerChildLaunch({ agent: "worker", task: "continue", machine: { ...rexLocal, parentWindowId: "window:parent" }, context: "fork", restoresOwnSession: true, inheritedFork, parentSessionFile: supervisor, parentSessionId: "B", sessionFile: file, tools: ["read"], inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false }, { cwd: "/repo", id: "new-run", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} }).session;
			assert.equal(launch.runtime.parentSessionId, "B");
			assert.equal(launch.parentSessionFile, supervisor);
			assert.equal(launch.forkParentId, "A");
			assert.equal(launch.runtime.forkCacheKey, deriveForkPromptCacheKey("A"));
			assert.equal(serializeHerdrPiLaunch(launch).forkId, "child");
			save(file, "other", original);
			assert.throws(() => serializeHerdrPiLaunch(launch), /fork/u);
			save(file, "child", supervisor);
			assert.throws(() => serializeHerdrPiLaunch(launch), /fork/u);
			save(file, "child", original); save(original, "replaced");
			assert.throws(() => serializeHerdrPiLaunch(launch), /fork/u);
			recordSessionStart(original, true);
			assert.equal(inheritedRexFork(supervisor, file), undefined);
		} finally { recordSessionStart(supervisor, true); fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("admits only the current run's fork in a local Rex floating layer", () => {
		const dir = tempDir();
		try {
			const parentSessionFile = path.join(dir, "parent.jsonl"), sessionFile = path.join(dir, "run-own", "child.jsonl");
			fs.mkdirSync(path.dirname(sessionFile));
			fs.writeFileSync(parentSessionFile, '{"type":"session","id":"parent"}\n');
			const header = { type: "session", id: "child", parentSession: parentSessionFile, timestamp: new Date().toISOString(), cwd: rexLocal.cwd };
			fs.writeFileSync(sessionFile, JSON.stringify(header) + "\n");
			const launch = buildRunnerChildLaunch({ agent: "worker", task: "inspect", machine: { ...rexLocal, parentWindowId: "window:parent" }, context: "fork", parentSessionFile, parentSessionId: "parent", sessionFile, tools: ["read"], inheritProjectContext: true, inheritGlobalContext: true, inheritSkills: false }, { cwd: "/repo", id: "run-own", flatIndex: 0 }, { sessionEnabled: true, watchdogStatus() {} }).session;
			assert.deepEqual(serializeHerdrPiLaunch(launch).args.slice(-2), ["--session", sessionFile]);
			const resumed = { ...launch, restoresOwnSession: true, runtime: { ...launch.runtime, runId: "revival" } };
			assert.equal(serializeHerdrPiLaunch(resumed).forkId, header.id);
			assert.equal(serializeHerdrPiLaunch({ ...resumed, machine: rexLocal }).forkId, undefined);
			assert.throws(() => serializeHerdrPiLaunch({ ...resumed, machine: rexSsh }), /restore|resume/u);
			for (const machine of [rexLocal, rexSsh]) assert.throws(() => serializeHerdrPiLaunch({ ...launch, machine }), /fork/u);
			assert.throws(() => serializeHerdrPiLaunch({ ...launch, storage: { kind: "file", sessionFile: parentSessionFile } }), /fork/u);
			assert.throws(() => serializeHerdrPiLaunch({ ...launch, runtime: { ...launch.runtime, runId: "other" } }), /fork/u);
			fs.writeFileSync(sessionFile, JSON.stringify({ ...header, parentSession: "other" }) + "\n");
			assert.throws(() => serializeHerdrPiLaunch(resumed), /fork/u);
			assert.throws(() => serializeHerdrPiLaunch(launch), /fork/u);
			fs.unlinkSync(sessionFile);
			assert.throws(() => serializeHerdrPiLaunch(launch), /fork/u);
			if (process.platform !== "win32") {
				fs.symlinkSync(parentSessionFile, sessionFile);
				assert.throws(() => serializeHerdrPiLaunch(launch), /fork/u);
			}
			assert.equal(fs.readFileSync(parentSessionFile, "utf8"), '{"type":"session","id":"parent"}\n');
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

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

describe("closing a recorded pane reconnects the way its owner did", { skip: process.platform === "win32" ? "Rex placement is POSIX-only" : undefined }, () => {
	/** Logs every call; `block close` marks the block gone, so a later `block inspect` exits 3. */
	const FAKE_REX = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_REX_DIR/calls"
while [ $# -gt 0 ]; do case "$1" in --autostart=*) shift;; -S) shift 2;; *) break;; esac; done
case "$1 $2" in
  "session inspect") printf '{"session_id":"%s"}\\n' "$3"; exit 0;;
  "block inspect") [ -f "$FAKE_REX_DIR/closed-$5" ] && exit 3; exit 0;;
  "block close") : > "$FAKE_REX_DIR/closed-$5"; exit 0;;
esac
exit 1
`;
	const setup = () => {
		const dir = tempDir();
		fs.writeFileSync(path.join(dir, "rex"), FAKE_REX, { mode: 0o755 });
		const journalDir = path.join(dir, "journal");
		fs.mkdirSync(journalDir);
		return { dir, journalDir, calls: () => { try { return fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n"); } catch { return []; } } };
	};
	const record = (journalDir: string, machine: object, session: string | null, paneId: string) => fs.writeFileSync(path.join(journalDir, "r_1.json"), JSON.stringify({ version: 1, identity: { runId: "r_1", machineId: "gpu", target: "gpu.example", session, workspaceId: session ?? "none", tabId: "window:w1", paneId, terminalId: paneId, agentName: "pi-r", nativeSessionId: "native", cwd: "/repo", runtimeDir: "/tmp/rt" }, machine, sourceRunId: "run-a", state: "ready", updatedAt: 1 }));
	// The SSH transport to the Rex machine runs here instead, finding the fake rex through REX_BIN_DIR, as in rex-ssh-machine.test.ts.
	const sshAccess = (dir: string) => localMachineAccess({ env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, REX_BIN_DIR: dir, FAKE_REX_DIR: dir } });

	it("Rex SSH: closes the pane in the Rex session recorded at launch", async () => {
		const { dir, journalDir, calls } = setup();
		try {
			record(journalDir, rexSsh, "session:remote-1", "block:r1");
			const result = await closePlacedRunPanes({ sourceRunId: "run-a" }, { journalDir, sshAccess: sshAccess(dir) });
			assert.deepEqual(result, { closed: 1, failures: [] });
			assert.ok(calls().includes("--autostart=false session inspect session:remote-1 --json"), calls().join("\n"));
			assert.ok(calls().includes("--autostart=false block close -s session:remote-1 block:r1"), calls().join("\n"));
			assert.equal(JSON.parse(fs.readFileSync(path.join(journalDir, "r_1.json"), "utf8")).state, "closed");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("Rex SSH: a record without a session still fails closed and leaves the pane open", async () => {
		const { dir, journalDir, calls } = setup();
		try {
			record(journalDir, rexSsh, null, "block:r1");
			const result = await closePlacedRunPanes({ sourceRunId: "run-a" }, { journalDir, sshAccess: sshAccess(dir) });
			assert.equal(result.closed, 0);
			assert.match(result.failures[0] ?? "", /Rex machine 'gpu' has no recorded session; a placed run never picks one by label after launch\./u);
			assert.deepEqual(calls().filter((call) => call.includes("block close") || call.includes(" ls")), [], "no session is picked by label");
			assert.equal(openPlacedRunPanes({ sourceRunId: "run-a" }, journalDir).length, 1);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("Rex on this machine: the machine reference carries the session", async () => {
		const { dir, journalDir, calls } = setup();
		const previous = { REX_BIN_DIR: process.env.REX_BIN_DIR, FAKE_REX_DIR: process.env.FAKE_REX_DIR };
		Object.assign(process.env, { REX_BIN_DIR: dir, FAKE_REX_DIR: dir });
		try {
			record(journalDir, rexLocal, rexLocal.session, "block:l1");
			assert.deepEqual(await closePlacedRunPanes({ sourceRunId: "run-a" }, { journalDir }), { closed: 1, failures: [] });
			assert.ok(calls().includes("--autostart=false block close -s session:s1 block:l1"), calls().join("\n"));
		} finally {
			for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
