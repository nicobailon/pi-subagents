/**
 * Resuming a child placed in a pane on this machine: the resume reopens that child's own saved session, and it
 * never closes the pane of a revival that still holds the transcript's lease.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { makeAgent, makeMinimalCtx } from "../support/helpers.ts";
import { placedRunJournalDir } from "../../src/runs/shared/placed-run-owner.ts";
import { acquireSessionLease } from "../../src/runs/shared/session-lease.ts";
import {
	installAsyncExecutionHooks, available, isAsyncAvailable, ASYNC_DIR, tempDir, mockPi, readAsyncPayload, makeAsyncExecutor, type MockPiCallRecord,
} from "../support/async-execution-fixture.ts";

const REX_SESSION = "session:placed-resume";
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
const ENV_NAMES = ["REX_BIN_DIR", "REX_SESSION", "REX_SERVER", "REX_BLOCK", "FAKE_REX_DIR", "HERDR_ENV", "HERDR_PANE_ID", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"] as const;

describe("resuming a pane-placed child", { skip: !available ? "pi packages not available" : process.platform === "win32" ? "Rex placement is POSIX-only" : undefined }, () => {
	installAsyncExecutionHooks();

	let rexDir: string;
	let previousEnv: Array<string | undefined>;
	const journalFiles: string[] = [];
	beforeEach(() => {
		rexDir = path.join(tempDir, "fake-rex");
		fs.mkdirSync(rexDir);
		fs.writeFileSync(path.join(rexDir, "rex"), FAKE_REX, { mode: 0o755 });
		previousEnv = ENV_NAMES.map((name) => process.env[name]);
		for (const name of ENV_NAMES) delete process.env[name];
		Object.assign(process.env, { REX_BIN_DIR: rexDir, REX_SESSION, FAKE_REX_DIR: rexDir });
	});
	afterEach(() => {
		ENV_NAMES.forEach((name, index) => { const value = previousEnv[index]; if (value === undefined) delete process.env[name]; else process.env[name] = value; });
		for (const file of journalFiles.splice(0)) fs.rmSync(file, { force: true });
	});

	const rexCalls = () => { try { return fs.readFileSync(path.join(rexDir, "calls"), "utf8").trim().split("\n").filter(Boolean); } catch { return []; } };
	const calls = () => fs.readdirSync(mockPi.dir).filter((name) => name.startsWith("call-") && name.endsWith(".json")).sort()
		.map((name) => JSON.parse(fs.readFileSync(path.join(mockPi.dir, name), "utf8")) as MockPiCallRecord & { launch?: { storage?: { kind: string; sessionFile?: string }; machine?: { provider?: string; id?: string }; restoresOwnSession?: boolean } });

	// A resume needs a saved session file, so the source run is a fork with a pre-created one.
	const forkCtx = (name: string) => {
		const parentSessionFile = path.join(tempDir, `${name}-parent.jsonl`);
		const sessionFile = path.join(tempDir, `${name}-child.jsonl`);
		const header = JSON.stringify({ type: "session", version: 1, id: name, cwd: fs.realpathSync(tempDir) });
		fs.writeFileSync(parentSessionFile, `${header}\n`);
		fs.writeFileSync(sessionFile, `${header}\n`);
		return { sessionFile, ctx: { ...makeMinimalCtx(tempDir), sessionManager: { getSessionId: () => `${name}-session`, getSessionFile: () => parentSessionFile, getLeafId: () => "leaf", openSession: () => ({ createBranchedSession: () => sessionFile }) } } };
	};

	const launchSource = async (name: string) => {
		const { sessionFile, ctx } = forkCtx(name);
		mockPi.onCall({ output: "first run" });
		const launch = await makeAsyncExecutor([makeAgent("worker")])
			.execute(`${name}-launch`, { agent: "worker", task: "Work", async: true, context: "fork", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(launch.isError, undefined, launch.content[0]?.text);
		const sourceId = launch.details.asyncId!;
		assert.equal((await readAsyncPayload(sourceId)).success, true);
		return { sourceId, sessionFile, ctx };
	};

	/** The journal record a revival's pane writes (PlacedRunOwner.journal): its own run id, on the source's transcript. */
	const recordPane = (runId: string, paneId: string, sessionFile: string, onMachine?: { machine: object; session: string }) => {
		const journalDir = placedRunJournalDir();
		fs.mkdirSync(journalDir, { recursive: true });
		const file = path.join(journalDir, `${runId}_pane.json`);
		journalFiles.push(file);
		const session = onMachine?.session ?? REX_SESSION;
		fs.writeFileSync(file, JSON.stringify({ version: 1, identity: { runId: `${runId}_pane`, machineId: "local", target: "local", session, workspaceId: session, tabId: "window:w1", paneId, terminalId: paneId, agentName: `pi-${runId}`, nativeSessionId: "native", cwd: tempDir, runtimeDir: "/tmp/rt" }, machine: onMachine?.machine ?? { provider: "rex", id: "local", session: REX_SESSION, cwd: tempDir }, sourceRunId: runId, sessionFile, state: "ready", updatedAt: 1 }));
		return file;
	};

	it("dismiss and resume reconnect to a Rex SSH child's pane with the session recorded at launch", { timeout: 30_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const { sourceId, sessionFile, ctx } = await launchSource("rex-ssh");
		// The target has characters ssh rejects before any network use, so the reconnect gets past the session and
		// stops at the SSH step; without the recorded session it stopped before that, at "has no recorded session".
		const machine = { provider: "rex", id: "gpu", target: "no such host!", cwd: "/repo" };
		recordPane(sourceId, "block:r1", sessionFile, { machine, session: "session:remote-1" });
		const executor = makeAsyncExecutor([makeAgent("worker")]);
		const dismissed = await executor.execute("rex-ssh-dismiss", { action: "dismiss", id: sourceId }, new AbortController().signal, undefined, ctx);
		const resumed = await executor.execute("rex-ssh-resume", { action: "resume", id: sourceId, message: "Again", acceptance: false }, new AbortController().signal, undefined, ctx);
		for (const [caller, result] of [["dismiss", dismissed], ["resume", resumed]] as const) {
			assert.equal(result.isError, true, caller);
			const text = result.content[0]?.text ?? "";
			assert.doesNotMatch(text, /has no recorded session/u, `${caller}: ${text}`);
			assert.match(text, /pane block:r1: (The Rex CLI was not found on gpu|Could not look for the Rex CLI on gpu)/u, `${caller}: ${text}`);
		}
	});

	it("refuses to resume while a revival holds the transcript, and leaves that revival's pane open", { timeout: 30_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const { sourceId, sessionFile, ctx } = await launchSource("lease-held");
		// Revival B of the source is still working in its pane: it holds the transcript's lease.
		const lease = acquireSessionLease({ sessionFile, runId: "revival-b", sourceRunId: sourceId });
		const paneRecord = recordPane("revival-b", "block:b1", sessionFile);
		const callsBefore = calls().length;
		try {
			const refused = await makeAsyncExecutor([makeAgent("worker")])
				.execute("lease-held-resume", { action: "resume", id: sourceId, message: "Again", acceptance: false }, new AbortController().signal, undefined, ctx);
			assert.equal(refused.isError, true);
			assert.match(refused.content[0]?.text ?? "", new RegExp(`^Cannot resume run '${sourceId}': Direct revival of session '.*' is already owned by run 'revival-b'`));
			assert.deepEqual(rexCalls().filter((call) => call.includes("block close")), [], "the running revival's pane was not closed");
			assert.equal(JSON.parse(fs.readFileSync(paneRecord, "utf8")).state, "ready");
			assert.equal(calls().length, callsBefore, "the refused resume started no child");
		} finally {
			lease.release();
		}

		// Once B has finished and released the lease, its idle pane is closed and the resume goes ahead.
		mockPi.onCall({ output: "resumed" });
		const resumed = await makeAsyncExecutor([makeAgent("worker")])
			.execute("lease-free-resume", { action: "resume", id: sourceId, message: "Again", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(resumed.isError, undefined, resumed.content[0]?.text);
		assert.equal(rexCalls().filter((call) => call.includes("block close")).length, 1, "B's idle pane is closed first");
		assert.equal(JSON.parse(fs.readFileSync(paneRecord, "utf8")).state, "closed");
		assert.equal((await readAsyncPayload(resumed.details.asyncId!)).success, true);
	});

	it("waits for the run being resumed to release the transcript before it closes that run's pane", { timeout: 30_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async (t) => {
		const { sourceId, sessionFile, ctx } = await launchSource("lease-closing");
		// The source, itself a revival, has reported its result but still holds the lease while it shuts its child down.
		const lease = acquireSessionLease({ sessionFile, runId: sourceId, sourceRunId: "first-run" });
		const paneRecord = recordPane(sourceId, "block:s1", sessionFile);
		const ownerFile = path.join(lease.leaseDir, "owner.json");
		const realReadFileSync = fsDefault.readFileSync;
		let closesBeforeRelease: string[] | undefined;
		// The source releases the lease right after the resume's first look at it.
		t.mock.method(fsDefault, "readFileSync", function (this: unknown, ...args: Parameters<typeof fsDefault.readFileSync>) {
			const content = realReadFileSync.apply(this, args);
			if (args[0] === ownerFile && !closesBeforeRelease) {
				closesBeforeRelease = rexCalls().filter((call) => call.includes("block close"));
				setImmediate(() => lease.release());
			}
			return content;
		} as typeof fsDefault.readFileSync);
		syncBuiltinESMExports();
		try {
			mockPi.onCall({ output: "resumed" });
			const resumed = await makeAsyncExecutor([makeAgent("worker")])
				.execute("lease-closing-resume", { action: "resume", id: sourceId, message: "Again", acceptance: false }, new AbortController().signal, undefined, ctx);
			assert.equal(resumed.isError, undefined, resumed.content[0]?.text);
			assert.deepEqual(closesBeforeRelease, [], "the pane stayed open while its run held the lease");
			assert.equal(rexCalls().filter((call) => call.includes("block close")).length, 1, "the pane is closed once the lease is free");
			assert.equal(JSON.parse(fs.readFileSync(paneRecord, "utf8")).state, "closed");
			assert.equal((await readAsyncPayload(resumed.details.asyncId!)).success, true);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			lease.release();
		}
	});

	it("stops waiting for the run being resumed when the call is canceled, and neither closes its pane nor starts the resume", { timeout: 30_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async (t) => {
		const { sourceId, sessionFile, ctx } = await launchSource("lease-canceled");
		const lease = acquireSessionLease({ sessionFile, runId: sourceId, sourceRunId: "first-run" });
		const paneRecord = recordPane(sourceId, "block:c1", sessionFile);
		const ownerFile = path.join(lease.leaseDir, "owner.json");
		const realReadFileSync = fsDefault.readFileSync;
		const controller = new AbortController();
		let looks = 0;
		// The user presses Esc right after the resume's first look at the lease; the run releases it a moment later.
		t.mock.method(fsDefault, "readFileSync", function (this: unknown, ...args: Parameters<typeof fsDefault.readFileSync>) {
			const content = realReadFileSync.apply(this, args);
			if (args[0] === ownerFile) {
				looks += 1;
				if (looks === 1) controller.abort();
				if (looks === 2) setImmediate(() => lease.release());
			}
			return content;
		} as typeof fsDefault.readFileSync);
		syncBuiltinESMExports();
		const callsBefore = calls().length;
		try {
			const canceled = await makeAsyncExecutor([makeAgent("worker")])
				.execute("lease-canceled-resume", { action: "resume", id: sourceId, message: "Again", acceptance: false }, controller.signal, undefined, ctx);
			assert.equal(canceled.isError, true);
			assert.equal(canceled.content[0]?.text, "Subagent setup canceled before child launch.");
			assert.deepEqual(rexCalls().filter((call) => call.includes("block close")), [], "the pane was not closed");
			assert.equal(JSON.parse(fs.readFileSync(paneRecord, "utf8")).state, "ready");
			assert.equal(calls().length, callsBefore, "the canceled resume started no child");
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			lease.release();
		}
	});

	it("refuses to start a resume canceled while its runner waits for the resumed run's lease, with no pane involved", { timeout: 30_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const { sourceId, sessionFile, ctx } = await launchSource("handshake-canceled");
		const lease = acquireSessionLease({ sessionFile, runId: sourceId, sourceRunId: "first-run" });
		const runsBefore = new Set(fs.readdirSync(ASYNC_DIR));
		const callsBefore = calls().length;
		const controller = new AbortController();
		try {
			const resuming = makeAsyncExecutor([makeAgent("worker")])
				.execute("handshake-canceled-resume", { action: "resume", id: sourceId, message: "Again", acceptance: false }, controller.signal, undefined, ctx);
			// The new runner is spawned once Pi wrote its run's first status; it then waits for the source's lease.
			const spawned = () => fs.readdirSync(ASYNC_DIR).some((name) => !runsBefore.has(name) && fs.existsSync(path.join(ASYNC_DIR, name, "status.json")));
			while (!spawned()) await new Promise((resolve) => setTimeout(resolve, 10));
			controller.abort();
			lease.release();
			const canceled = await resuming;
			assert.equal(canceled.isError, true);
			assert.match(canceled.content[0]?.text ?? "", /Subagent setup canceled before child launch\./);
			assert.equal(calls().length, callsBefore, "the canceled resume ran no child");
		} finally {
			lease.release();
		}
	});

	it("reopens the child's own saved session in a pane on this machine; the fork it started from does not claim to", { timeout: 30_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const { sourceId, sessionFile, ctx } = await launchSource("own-session");
		mockPi.onCall({ output: "resumed in a pane" });
		const resumed = await makeAsyncExecutor([makeAgent("worker")])
			.execute("own-session-resume", { action: "resume", id: sourceId, message: "Continue", machine: "local", acceptance: false }, new AbortController().signal, undefined, ctx);
		assert.equal(resumed.isError, undefined, resumed.content[0]?.text);
		assert.equal((await readAsyncPayload(resumed.details.asyncId!)).success, true);
		const [fork, resume] = calls().map((call) => call.launch);
		assert.equal(fork?.restoresOwnSession, undefined, "a fork's branched transcript is not the child's own session");
		assert.equal(fork?.machine, undefined);
		assert.deepEqual(resume?.machine && { provider: resume.machine.provider, id: resume.machine.id }, { provider: "rex", id: "local" });
		assert.equal(resume?.storage?.kind, "file");
		assert.equal(fs.realpathSync(resume!.storage!.sessionFile!), fs.realpathSync(sessionFile));
		assert.equal(resume?.restoresOwnSession, true, "the resume restores the child's own session, so the pane may reopen it");
	});

	it("dismiss offers resume only to a run that can be resumed: never to a stopped one", { timeout: 30_000, skip: !isAsyncAvailable() ? "jiti not available" : undefined }, async () => {
		const sessionId = "session-123"; // makeMinimalCtx's session, which owns these runs
		const executor = makeAsyncExecutor([makeAgent("worker")]);
		const dismiss = async (id: string) => {
			const result = await executor.execute(`dismiss-${id}`, { action: "dismiss", id }, new AbortController().signal, undefined, makeMinimalCtx(tempDir));
			assert.equal(result.isError, undefined, result.content[0]?.text);
			return result.content[0]?.text ?? "";
		};
		const writeRun = (id: string, state: string, stepStatus: string) => {
			fs.mkdirSync(path.join(ASYNC_DIR, id), { recursive: true });
			fs.writeFileSync(path.join(ASYNC_DIR, id, "status.json"), JSON.stringify({ runId: id, sessionId, mode: "single", state, startedAt: 100, lastUpdate: 200, cwd: tempDir, steps: [{ agent: "worker", status: stepStatus }] }));
			return id;
		};
		const suffix = Date.now().toString(36);
		const complete = writeRun(`dismiss-complete-${suffix}`, "complete", "complete");
		const stopped = writeRun(`dismiss-stopped-${suffix}`, "stopped", "stopped");
		const stoppedChild = writeRun(`dismiss-stopped-child-${suffix}`, "failed", "stopped");
		try {
			assert.equal(await dismiss(complete), `Run '${complete}' has no open pane to close, so there is nothing to dismiss. It stays resumable: subagent_resume({id:"${complete}", message}).`);
			assert.equal(await dismiss(stopped), `Run '${stopped}' has no open pane to close, so there is nothing to dismiss.`);
			assert.equal(await dismiss(stoppedChild), `Run '${stoppedChild}' has no open pane to close, so there is nothing to dismiss.`, "its only child was stopped");

			// A stopped placed run's tab is closed, but its journal record still reads open, so dismiss reaches the pane reply.
			recordPane(complete, "block:c1", path.join(tempDir, "complete.jsonl"));
			recordPane(stopped, "block:s1", path.join(tempDir, "stopped.jsonl"));
			assert.equal(await dismiss(complete), `Closed the pane of run '${complete}'. Its session is kept: subagent_resume({id:"${complete}", message}) continues it with its context.`);
			assert.equal(await dismiss(stopped), `Closed the pane of run '${stopped}'.`);
		} finally {
			for (const id of [complete, stopped, stoppedChild]) fs.rmSync(path.join(ASYNC_DIR, id), { recursive: true, force: true });
		}
	});
});
