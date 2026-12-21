import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { localMachineAccess } from "../../src/runs/shared/local-machine-access.ts";
import { placedRunJournalDir } from "../../src/runs/shared/placed-run-owner.ts";
import { REX_BUNDLE_BIN } from "../../src/runs/shared/rex-machine.ts";
import { defaultRexMachine, formatHerdrMachineRunnerUnsupported, resolveMachinePlacement } from "../../src/runs/shared/herdr-machine.ts";
import { closeOwnedRexPane, connectRex, retainCompletedRexPane, rexPaneHost, RexPlacedRunOwner, rexTabTitle } from "../../src/runs/shared/rex-pane-host.ts";
import type { RexMachineReference } from "../../src/shared/types.ts";

// A fake `rex` on disk: it logs its argv, prints <kind>.out when present, and exits with the next scripted code for each command kind.
const FAKE_REX = `#!/bin/sh
d="$FAKE_REX_DIR"; printf '%s\\n' "$*" >> "$d/calls"
printf '%s\\n' "\${REX_SESSION:-unset} \${REX_BLOCK:-unset} \${REX_SERVER:-unset}" >> "$d/selectors"
case "$*" in
  *" session inspect "*) key=session;;
  *" block inspect "*) key=inspect;;
  *" block close "*) key=close;;
  *" window new "*) key=window;;
  *" session.new_layer "*) key=layer;;
  *" session.set_layer_state "*) key=minimize;;
  *) key=other;;
esac
n=$(($(cat "$d/$key.n" 2>/dev/null || echo 0) + 1)); echo "$n" > "$d/$key.n"
code=$(sed -n "\${n}p" "$d/$key" 2>/dev/null); [ -n "$code" ] || code=$(tail -n 1 "$d/$key" 2>/dev/null); [ -n "$code" ] || code=0
if [ -f "$d/$key.out" ]; then cat "$d/$key.out"; elif [ "$key" = session ] && [ "$code" = 0 ]; then printf '{"session_id":"%s"}' "$FAKE_REX_SESSION"; fi
[ "$code" = 0 ] || echo "fake rex exit $code" >&2
exit "$code"
`;
const session = "session:fake-1", machine: RexMachineReference = { provider: "rex", id: "local", session, server: "unix:///tmp/fake-rex.sock", cwd: "/tmp" };
const owned = { workspaceId: session, tabId: "window:w1", paneId: "block:b1" };
function withEnv(values: Record<string, string>): () => void {
	const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
	Object.assign(process.env, values);
	return () => { for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } };
}

describe("Rex pane host exit codes and cleanup", { skip: process.platform === "win32" }, () => {
	let dir: string, bin: string;
	const script = (key: string, codes: number[]) => fs.writeFileSync(path.join(dir, key), `${codes.join("\n")}\n`);
	const calls = () => fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n");
	const connect = () => connectRex(machine, { bin, access: localMachineAccess({ env: { PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_REX_DIR: dir, FAKE_REX_SESSION: session } }) });
	beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-rex-")); bin = path.join(dir, "rex"); fs.writeFileSync(bin, FAKE_REX, { mode: 0o755 }); });
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("connects only when the server confirms the recorded session, with autostart off and an explicit server", async () => {
		await connect();
		assert.deepEqual(calls(), [`--autostart=false -S ${machine.server} session inspect ${session} --json`]);
		fs.rmSync(path.join(dir, "session.n"));
		script("session", [3]); await assert.rejects(connect(), /session session:fake-1 no longer exists/u);
		fs.rmSync(path.join(dir, "session.n"));
		script("session", [4]); await assert.rejects(connect(), /unreachable/u);
	});

	it("closes a present block and reports closed only once block inspect exits 3", async () => {
		const connection = await connect(); script("inspect", [0, 3]); script("close", [0]);
		await closeOwnedRexPane(connection, owned);
		assert.deepEqual(calls().slice(1), [
			`--autostart=false -S ${machine.server} block inspect -s ${session} block:b1`,
			`--autostart=false -S ${machine.server} block close -s ${session} block:b1`,
			`--autostart=false -S ${machine.server} block inspect -s ${session} block:b1`,
		]);
	});

	it("treats an already-gone block as closed without closing anything", async () => {
		const connection = await connect(); script("inspect", [3]);
		await closeOwnedRexPane(connection, owned);
		assert.equal(calls().some((call) => call.includes("block close")), false);
	});

	it("refuses to report closed while the block still exists after close", async () => {
		const connection = await connect(); script("inspect", [0]); script("close", [0]);
		await assert.rejects(closeOwnedRexPane(connection, owned), /still exists after close/u);
	});

	it("never treats an unreachable server (exit 4) as a gone block", async () => {
		const connection = await connect(); script("inspect", [4]);
		await assert.rejects(closeOwnedRexPane(connection, owned), /unreachable/u);
		script("inspect", [0, 4]); fs.rmSync(path.join(dir, "inspect.n")); script("close", [0]);
		await assert.rejects(closeOwnedRexPane(connection, owned), /unreachable/u);
	});

	it("refuses cleanup of a pane recorded in another Rex session", async () => {
		const connection = await connect();
		await assert.rejects(closeOwnedRexPane(connection, { ...owned, workspaceId: "session:other" }), /different Rex session/u);
		assert.equal(calls().length, 1);
	});

	it("recovers only the new matching floating block after both create responses are lost", async () => {
		const parent = { ...machine, parentWindowId: owned.tabId }, label = "subagent-89abcdef";
		const layer = (kind: string, id: string, name = label) => ({ kind, blocks: [{ block_id: id, label: name }] });
		const listing = (...extra: ReturnType<typeof layer>[]) => fs.writeFileSync(path.join(dir, "session.out"), JSON.stringify({ session_id: session, windows: [
			{ window_id: "window:other", layers: [layer("floating", "block:other")] },
			{ window_id: owned.tabId, layers: [layer("tiled", "block:parent"), layer("floating", "block:old"), ...extra] },
		] }));
		listing();
		const connection = await connectRex(parent, { bin, access: localMachineAccess({ env: { PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_REX_DIR: dir, FAKE_REX_SESSION: session } }) });
		const restore = withEnv({ PI_SUBAGENT_PI_BINARY: "/bin/echo" });
		const launch = () => rexPaneHost.launch(connection, parent, "run_0123456789abcdef", dir, { kind: "pi", name: "pi", args: [] }, async () => assert.fail("no parsed response"));
		try {
			fs.writeFileSync(path.join(dir, "layer.out"), "not json");
			listing(layer("floating", owned.paneId), layer("floating", "block:sibling", "another run"), layer("tiled", "block:split"));
			script("inspect", [0, 3]);
			await assert.rejects(launch(), /session.new_layer returned malformed JSON/u);
			const attempts = calls().filter((call) => call.includes(" session.new_layer "));
			assert.equal(attempts.length, 2);
			assert.equal(attempts[0], attempts[1]);
			assert.deepEqual(calls().filter((call) => call.includes(" block close ")), [`--autostart=false -S ${machine.server} block close -s ${session} ${owned.paneId}`]);
			listing(layer("floating", "block:a"), layer("floating", "block:b"));
			await assert.rejects(launch(), (error) => error instanceof AggregateError && /refusing to guess/u.test(error.errors[1].message));
			assert.equal(calls().filter((call) => call.includes(" block close ")).length, 1);
		} finally { restore(); }
	});

	it("creates a minimized floating child in the parent's window and only closes the child if minimization fails", async () => {
		const connection = await connect(), restore = withEnv({ PI_SUBAGENT_PI_BINARY: "/bin/echo" });
		const parent = { ...machine, parentWindowId: owned.tabId };
		const launch = () => rexPaneHost.launch(connection, parent, "run_xyz", "/tmp/unused", { kind: "pi", name: "pi", args: ["two words"] }, async (pane) => { assert.deepEqual(pane, owned); });
		try {
			fs.writeFileSync(path.join(dir, "layer.out"), JSON.stringify({ layer_id: "layer:child", block_ids: [owned.paneId] }));
			assert.deepEqual((await launch()).owned, owned);
			const create = calls().find((call) => call.includes(" session.new_layer "))!;
			const payload = JSON.parse(create.slice(create.indexOf("{")));
			assert.equal(payload.window_id, owned.tabId);
			assert.equal(payload.focus, false);
			assert.deepEqual(payload.layout.block.options.command, ["/usr/bin/env", "/bin/echo", "two words"]);
			assert.match(calls().at(-1)!, /session.set_layer_state .*layer:child.*minimized/u);
			assert.ok(!calls().some((call) => call.includes(" window new ")));
			script("minimize", [1]); script("inspect", [0, 3]);
			await assert.rejects(launch(), /set_layer_state/u);
			assert.deepEqual(calls().filter((call) => call.includes(" block close ")), [`--autostart=false -S ${machine.server} block close -s ${session} ${owned.paneId}`]);
			script("inspect", [0]); script("close", [1]);
			await assert.rejects(launch(), (error) => {
				assert.ok(error instanceof AggregateError);
				assert.equal(error.cause, error.errors[0]);
				assert.match(error.errors[0].message, /session.set_layer_state/u);
				assert.match(error.errors[1].message, /block close/u);
				return true;
			});
		} finally { restore(); }
	});

	it("never repairs a symlink or a writable shared state directory", async () => {
		const connection = await connect(), restore = withEnv({ PI_CODING_AGENT_DIR: dir });
		const state = path.join(dir, "pi-subagents"), target = path.join(dir, "other");
		const finish = () => retainCompletedRexPane(connection, owned, "p", 1, "run");
		try {
			fs.mkdirSync(target);
			fs.chmodSync(target, 0o755);
			fs.symlinkSync(target, state);
			await assert.rejects(finish(), /mode-0700/u);
			assert.equal(fs.statSync(target).mode & 0o777, 0o755);
			fs.unlinkSync(state);
			fs.mkdirSync(state);
			fs.chmodSync(state, 0o777);
			await assert.rejects(finish(), /mode-0700/u);
			assert.equal(fs.statSync(state).mode & 0o777, 0o777);
		} finally { restore(); }
	});

	it("retains the newest completed floats per parent, defers focus and ignores missing and running blocks", async () => {
		const connection = await connect(), restore = withEnv({ PI_CODING_AGENT_DIR: dir });
		const view = (focused: string, ids: string[]) => fs.writeFileSync(path.join(dir, "session.out"), JSON.stringify({ session_id: session, windows: [{ window_id: owned.tabId, focused_block_id: focused, layers: ids.map((block_id) => ({ kind: "floating", blocks: [{ block_id }] })) }] }));
		const journal = (paneId: string) => path.join(placedRunJournalDir(), `${paneId}.json`);
		const finish = (paneId: string, parent = "p", limit = 1) => {
			fs.mkdirSync(placedRunJournalDir(), { recursive: true, mode: 0o700 });
			fs.writeFileSync(journal(paneId), JSON.stringify({ state: "ready", identity: { ...owned, paneId, runId: paneId } }));
			return retainCompletedRexPane(connection, { ...owned, paneId }, parent, limit, paneId);
		};
		const closed = () => calls().filter((call) => call.includes(" block close ")).map((call) => call.split(" ").at(-1));
		try {
			const state = path.join(dir, "pi-subagents");
			fs.mkdirSync(state);
			fs.chmodSync(state, 0o755);
			script("inspect", [0, 3, 0, 3, 0, 3]);
			view("a", ["a", "b", "other", "running"]);
			await finish("a");
			assert.equal(fs.statSync(state).mode & 0o777, 0o700);
			await finish("other", "second"); await finish("b");
			assert.deepEqual(closed(), []);
			view("parent", ["a", "c", "other", "running"]); // b was closed manually
			await finish("c");
			assert.deepEqual(closed(), ["a"]);
			view("parent", ["c", "d", "other", "running"]);
			await finish("d", "p", 0);
			assert.deepEqual(closed(), ["a", "c", "d"]);
			assert.equal(JSON.parse(fs.readFileSync(journal("d"), "utf8")).state, "closed");
			assert.equal(JSON.parse(fs.readFileSync(journal("other"), "utf8")).state, "ready");
		} finally { restore(); }
	});

	it("closes the window a failed or unreadable window new may have opened, found by the run's tab label", async () => {
		const connection = await connect(), restore = withEnv({ PI_SUBAGENT_PI_BINARY: "/bin/echo" }), label = "subagent-89abcdef";
		const listing = (...windows: Array<{ id: string; label: string; block: string }>) => fs.writeFileSync(path.join(dir, "session.out"), JSON.stringify({ session_id: session, windows: windows.map((window) => ({ window_id: window.id, label: window.label, layers: [{ blocks: [{ block_id: window.block }] }] })) }));
		const launch = () => rexPaneHost.launch(connection, machine, "run_0123456789abcdef", "/tmp/unused", { kind: "pi", name: "pi", args: [] }, async () => { throw new Error("onPane must not run for an unparsed window"); });
		try {
			fs.writeFileSync(path.join(dir, "window.out"), "not json"); listing({ id: "window:parent", label: "Window 1", block: "block:parent" }, { id: "window:w9", label, block: "block:b9" });
			script("inspect", [0, 3]); script("close", [0]);
			await assert.rejects(launch(), /window new returned malformed JSON/u);
			const windowNew = calls().find((call) => call.includes(" window new "));
			assert.match(windowNew ?? "", new RegExp(`window new -s ${session} ${label} -c /tmp --focus=false --json -- /usr/bin/env /bin/echo$`, "u"));
			assert.deepEqual(calls().filter((call) => call.includes(" block ")), [`--autostart=false -S ${machine.server} block inspect -s ${session} block:b9`, `--autostart=false -S ${machine.server} block close -s ${session} block:b9`, `--autostart=false -S ${machine.server} block inspect -s ${session} block:b9`]);

			fs.rmSync(path.join(dir, "window.out")); script("window", [1]); listing({ id: "window:parent", label: "Window 1", block: "block:parent" });
			await assert.rejects(launch(), /window new exited with code 1/u);
			assert.equal(calls().filter((call) => call.includes(" block close ")).length, 1);
		} finally { restore(); }
	});

	it("titles a named child's tab with its session name and run-id suffix, and cleans up by that title", async () => {
		const connection = await connect(), restore = withEnv({ PI_SUBAGENT_PI_BINARY: "/bin/echo" }), label = "delegate: fix login retry · 89abcdef";
		fs.writeFileSync(path.join(dir, "session.out"), JSON.stringify({ session_id: session, windows: [{ window_id: "window:w9", label, layers: [{ blocks: [{ block_id: "block:b9" }] }] }] }));
		try {
			fs.writeFileSync(path.join(dir, "window.out"), "not json"); script("inspect", [0, 3]); script("close", [0]);
			await assert.rejects(rexPaneHost.launch(connection, machine, "run_0123456789abcdef", "/tmp/unused", { kind: "pi", name: "pi", title: "delegate: fix login retry", args: [] }, async () => { throw new Error("onPane must not run for an unparsed window"); }), /window new returned malformed JSON/u);
			assert.match(calls().find((call) => call.includes(" window new ")) ?? "", new RegExp(`window new -s ${session} ${label} -c /tmp `, "u"));
			assert.equal(calls().filter((call) => call.includes(" block close ")).length, 1);
		} finally { restore(); }
	});

	it("derives a one-line, bounded tab title and falls back to subagent-<suffix>", () => {
		assert.equal(rexTabTitle(undefined, "run_0123456789abcdef"), "subagent-89abcdef");
		assert.equal(rexTabTitle(" \n\t ", "run_0123456789abcdef"), "subagent-89abcdef");
		assert.equal(rexTabTitle("worker:\n  map\ttests", "run_0123456789abcdef"), "worker: map tests · 89abcdef");
		const long = rexTabTitle("x".repeat(100), "run_0123456789abcdef");
		assert.equal(long, `${"x".repeat(39)}… · 89abcdef`);
	});

	it("keeps the bridge socket path within the macOS 103-byte limit for a 65-character run id", async () => {
		const runId = `${"w".repeat(48)}_0123456789abcdef`, restore = withEnv({ REX_BIN_DIR: dir, FAKE_REX_DIR: dir, FAKE_REX_SESSION: session });
		assert.equal(runId.length, 65);
		let runtimeDir = "";
		try {
			const owner = await RexPlacedRunOwner.create(machine, runId); runtimeDir = owner.runtimeDir;
			try {
				const socketPath = path.join(runtimeDir, "bridge.sock");
				assert.ok(Buffer.byteLength(socketPath) <= 103, socketPath);
				assert.match(path.basename(runtimeDir), /^pi-subagents-herdr-[0-9a-f]{12}-/u);
				const server = net.createServer();
				await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
				await new Promise((resolve) => server.close(resolve));
			} finally { await owner.cleanup(); }
		} finally { restore(); }
		assert.equal(fs.existsSync(runtimeDir), false);
	});
});

describe("machine 'local' resolution", { skip: process.platform === "win32" }, () => {
	let dir: string;
	const script = (codes: number[]) => fs.writeFileSync(path.join(dir, "session"), `${codes.join("\n")}\n`);
	const parentEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", REX_BIN_DIR: dir, FAKE_REX_DIR: dir, FAKE_REX_SESSION: session, ...extra });
	let insideRex: NodeJS.ProcessEnv;
	beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fake-rex-"))); fs.writeFileSync(path.join(dir, "rex"), FAKE_REX, { mode: 0o755 }); fs.mkdirSync(path.join(dir, "repo")); insideRex = parentEnv({ REX_SESSION: session, REX_BLOCK: "block:parent", REX_SERVER: "unix:///tmp/fake-rex.sock" }); });
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("records the parent's confirmed Rex session, server and real launch directory without reading the Herdr catalog", () => {
		const placement = resolveMachinePlacement({ machine: "local", cwd: dir, stepCwd: "repo", env: insideRex, herdrBin: path.join(dir, "no-herdr") });
		assert.deepEqual(placement, { machine: { provider: "rex", id: "local", session, server: "unix:///tmp/fake-rex.sock", cwd: path.join(dir, "repo") } });
		assert.deepEqual(fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n"), [`--autostart=false -S unix:///tmp/fake-rex.sock session inspect ${session} --json`]);
		assert.equal(fs.readFileSync(path.join(dir, "selectors"), "utf8").trim(), "unset unset unset");
	});

	it("opts compatible Pi launches into local placement only in Rex", () => {
		const restore = withEnv({ PI_CODING_AGENT_DIR: dir });
		try {
			const configure = (enabled: unknown) => fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ subagents: { rex: { enabled } } }));
			for (const value of [undefined, false, "true"]) {
				configure(value);
				assert.equal(defaultRexMachine({}, {}, insideRex), undefined);
			}
			configure(true);
			assert.equal(defaultRexMachine({}, { context: "fresh" }, insideRex), "local");
			const permissions = { rules: { edit: "deny" as const } };
			assert.equal(defaultRexMachine({}, { permissions }, insideRex), undefined);
			assert.equal(defaultRexMachine({ permissions: { edit: "ask" } }, {}, insideRex), undefined);
			assert.equal(defaultRexMachine({ permissions: { edit: "allow" } }, { permissions }, insideRex), "local");
			assert.equal(defaultRexMachine({}, { hasRequiredExtensions: true }, insideRex), undefined);
			for (const env of [{}, { ...insideRex, HERDR_ENV: "1", HERDR_PANE_ID: "p" }, { ...insideRex, HC_TERMINAL_ID: "t" }]) {
				assert.equal(defaultRexMachine({}, {}, env), undefined);
			}
			for (const run of [{ context: "fork" }, { worktree: true }, { nested: true }, { fast: true }, { outputSchema: {} }, { toolBudget: {} }]) {
				assert.equal(defaultRexMachine({}, run, insideRex), undefined);
			}
			assert.equal(defaultRexMachine({ runner: { type: "external-cli", command: "codex" } }, {}, insideRex), undefined);
			assert.equal(defaultRexMachine({ runner: { type: "external-job", provider: "remote" } }, {}, insideRex), undefined);
			assert.equal(defaultRexMachine({ launcher: "custom" }, {}, insideRex), undefined);
			assert.equal(defaultRexMachine({ extensions: ["local.ts"] }, {}, insideRex), undefined);
			fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ subagents: { rex: { enabled: true, placement: "floating" } } }));
			assert.equal(defaultRexMachine({}, { context: "fork" }, insideRex), "local");
			assert.equal(defaultRexMachine({}, { context: "fork", permissions }, insideRex), undefined);
			for (const context of ["fresh", "fork"]) {
				assert.equal(defaultRexMachine({ subagentOnlyExtensions: ["./worker.ts"] }, { context }, insideRex), undefined);
				assert.equal(defaultRexMachine({ subagentOnlyExtensions: [] }, { context }, insideRex), "local");
			}
		} finally { restore(); }
	});

	it("resolves floating placement from the parent block, never from the active tab", () => {
		const restore = withEnv({ PI_CODING_AGENT_DIR: dir });
		try {
			const resolve = () => resolveMachinePlacement({ machine: "local", cwd: dir, env: insideRex }).machine;
			const configure = (placement: string) => fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ subagents: { rex: { placement } } }));
			configure("floating");
			fs.writeFileSync(path.join(dir, "inspect.out"), JSON.stringify({ session_id: session, block: { window_id: "window:parent" } }));
			assert.deepEqual(resolve(), { ...machine, cwd: dir, parentWindowId: "window:parent" });
			for (const limit of [-1, 0, 3, -2, 1.5, "3"]) {
				fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ subagents: { rex: { placement: "floating", retainCompleted: limit } } }));
				if (limit === -1 || limit === 0 || limit === 3) assert.deepEqual(resolve(), { ...machine, cwd: dir, parentWindowId: "window:parent", ...(limit === -1 ? {} : { retainCompleted: limit }) });
				else assert.throws(resolve, /rex.retainCompleted/u);
			}
			configure("floating");
			delete insideRex.REX_BLOCK;
			assert.throws(resolve, /REX_BLOCK/u);
			configure("float");
			assert.throws(resolve, /rex.placement/u);
		} finally { restore(); }
	});

	it("finds the session from REX_BLOCK when Rex exports no REX_SESSION, and fails closed for a block the server does not know", () => {
		const blockOnly = parentEnv({ REX_BLOCK: "block:parent", REX_SERVER: "unix:///tmp/fake-rex.sock" });
		fs.writeFileSync(path.join(dir, "inspect.out"), JSON.stringify({ block_id: "block:parent", session_id: session }));
		const placement = resolveMachinePlacement({ machine: "local", cwd: dir, env: blockOnly, herdrBin: path.join(dir, "no-herdr") });
		assert.deepEqual(placement, { machine: { provider: "rex", id: "local", session, server: "unix:///tmp/fake-rex.sock", cwd: dir } });
		assert.deepEqual(fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n"), ["--autostart=false -S unix:///tmp/fake-rex.sock block inspect block:parent --json", `--autostart=false -S unix:///tmp/fake-rex.sock session inspect ${session} --json`]);
		fs.rmSync(path.join(dir, "inspect.out")); fs.writeFileSync(path.join(dir, "inspect"), "3\n");
		assert.throws(() => resolveMachinePlacement({ machine: "local", cwd: dir, env: blockOnly }), /not running inside Rex/u);
	});

	it("reports an unreachable Rex server when only REX_BLOCK is set, not running outside Rex", () => {
		fs.writeFileSync(path.join(dir, "inspect"), "4\n");
		assert.throws(() => resolveMachinePlacement({ machine: "local", cwd: dir, env: parentEnv({ REX_BLOCK: "block:parent", REX_SERVER: "unix:///tmp/fake-rex.sock" }) }), /Machine 'local' needs the Rex server, but it is unreachable\./u);
	});

	it("reports a missing Rex CLI as such when only REX_BLOCK is set, not as running outside Rex", (t) => {
		if (fs.existsSync(path.join(os.homedir(), REX_BUNDLE_BIN))) { t.skip("the Rex app bundle is installed on this machine"); return; }
		assert.throws(() => resolveMachinePlacement({ machine: "local", cwd: dir, env: { PATH: path.join(dir, "no-bin"), REX_BLOCK: "block:parent" } }), /Rex CLI was not found/u);
	});

	it("fails closed outside Rex, for a session the server does not know, and when the server is unreachable", () => {
		assert.throws(() => resolveMachinePlacement({ machine: "local", cwd: dir, env: parentEnv() }), /running in neither Herdr \(HERDR_ENV=1 with HERDR_PANE_ID\), Herdr Core \(HC_TERMINAL_ID\), nor Rex/u);
		assert.equal(fs.existsSync(path.join(dir, "calls")), false);
		script([3]); assert.throws(() => resolveMachinePlacement({ machine: "local", cwd: dir, env: insideRex }), /does not know session/u);
		fs.rmSync(path.join(dir, "session.n")); script([4]); assert.throws(() => resolveMachinePlacement({ machine: "local", cwd: dir, env: insideRex }), /unreachable/u);
		fs.rmSync(path.join(dir, "session.n")); script([0]); assert.throws(() => resolveMachinePlacement({ machine: "local", cwd: dir, env: { ...insideRex, FAKE_REX_SESSION: "session:other" } }), /did not confirm/u);
		assert.throws(() => resolveMachinePlacement({ machine: "local", cwd: dir, stepCwd: "missing", env: insideRex }), /cwd does not exist/u);
	});

	it("rejects external runners and managed worktrees on machine 'local' before launch", () => {
		assert.equal(formatHerdrMachineRunnerUnsupported({ machine: "local", agentName: "worker" }), undefined);
		assert.match(formatHerdrMachineRunnerUnsupported({ machine: "local", agentName: "claude", runnerType: "external-cli", adapter: "claude-code" }) ?? "", /machine 'local' runs native Pi children only/u);
		assert.match(formatHerdrMachineRunnerUnsupported({ machine: "local", agentName: "worker", worktree: true }) ?? "", /managed worktrees/u);
	});
});
