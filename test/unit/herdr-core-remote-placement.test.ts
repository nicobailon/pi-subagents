import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { HerdrCorePlacedRunOwner, herdrCoreHost, prepareHerdrCoreRemoteMachine, type HerdrCoreConnection } from "../../src/runs/shared/herdr-core-host.ts";
import { formatHerdrMachineRunnerUnsupported, parseHerdrCoreMachineCatalog, resolveMachinePlacement } from "../../src/runs/shared/herdr-machine.ts";
import type { PlacementCommandResult, PlacementMachineAccess } from "../../src/runs/shared/placement-host.ts";
import type { HerdrCoreRemoteMachineReference } from "../../src/shared/types.ts";

const CATALOG = {
	machines: [
		{ id: "b957", name: "w1", target: "w1", host: "dev-w1", state: "connected", temporary: false, via: false },
		{ id: "aaaa", name: "down", target: "down", state: "disconnected", temporary: false, via: false },
		{ id: "bbbb", name: "hop", target: "hop", state: "connected", temporary: false, via: true },
		{ id: "cccc", name: "temp", target: "temp", state: "connected", temporary: true, via: false },
	],
};

const remote: HerdrCoreRemoteMachineReference = { provider: "herdr-core", id: "b957", on: "w1", target: "w1", host: "dev-w1", socket: "/tmp/hc.sock", parentTerminal: "t1", cwd: "/local/home/me/repo", piBinary: "/home/me/.local/bin/pi" };
const labels = { "pi-subagents.run": "run", "pi-subagents.agent": "pi-run" };

/** A fake `hc`: `machine ls --json` prints the catalog, `--json get <id>` confirms a live parent terminal. */
function fakeHc(dir: string, catalog: unknown = CATALOG): string {
	const hc = path.join(dir, "hc");
	fs.writeFileSync(path.join(dir, "catalog.json"), JSON.stringify(catalog));
	fs.writeFileSync(hc, `#!/bin/sh\ncase "$*" in "machine ls --json") cat '${path.join(dir, "catalog.json")}';; "--json get "*) printf '{"address":"%s","state":"live"}' "$3";; *) exit 9;; esac\n`, { mode: 0o755 });
	return hc;
}

function coreEnv(dir: string): NodeJS.ProcessEnv {
	return { PATH: process.env.PATH ?? "/usr/bin:/bin", HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: path.join(dir, "core.sock") };
}

function connection(calls: Array<{ method: string; params: Record<string, unknown> }>, terminal: Record<string, unknown>): HerdrCoreConnection {
	return {
		parentTerminal: "t1",
		client: {
			async call(method, params = {}) { calls.push({ method, params }); return terminal as never; },
			async subscribe() { return () => {}; },
		},
		async forwardRemoteSocket(socketPath) { return { socketPath, async close() {} }; },
		async close() {},
	};
}

/** A fake ssh access: each runAsync reply is chosen by what the command runs. */
function fakeSsh(replies: { probe?: PlacementCommandResult; mktemp?: PlacementCommandResult }, commands: string[] = []): PlacementMachineAccess {
	return {
		shellCommand: (script, args = []) => JSON.stringify([script, ...args]),
		run(command) { commands.push(command); return { status: 0, stdout: "", stderr: "" }; },
		async runAsync(command) {
			commands.push(command);
			if (command.includes("mktemp")) return replies.mktemp ?? { status: 0, stdout: "/tmp/pi-subagents-herdr-abc-XXXX\n", stderr: "" };
			return replies.probe ?? { status: 0, stdout: "cwd=/local/home/me/repo\nhost=dev-w1.example.com\npi=/home/me/.local/bin/pi\n", stderr: "" };
		},
		openSockets: () => ({ async forwardRemoteSocket(socketPath) { return { socketPath, async close() {} }; }, async close() {} }),
	};
}

describe("Herdr Core remote machines", { skip: process.platform === "win32" }, () => {
	it("parses hc machine ls --json and drops entries without an id, name or target", () => {
		const entries = parseHerdrCoreMachineCatalog(JSON.stringify({ machines: [...CATALOG.machines, { id: "x" }, null] }));
		assert.deepEqual(entries.map((entry) => entry.name), ["w1", "down", "hop", "temp"]);
		assert.deepEqual(entries[0], { id: "b957", name: "w1", target: "w1", host: "dev-w1", state: "connected", via: false, temporary: false });
		assert.throws(() => parseHerdrCoreMachineCatalog("[]"), /no machine list/u);
	});

	it("resolves a connected hc machine by name or id inside Herdr Core, with the user piBinary and the repo root", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-remote-")));
		try {
			const hc = fakeHc(dir), env = coreEnv(dir);
			const expected = { machine: { provider: "herdr-core", id: "b957", on: "w1", target: "w1", host: "dev-w1", socket: path.join(dir, "core.sock"), parentTerminal: "t1", cwd: "~/repo/sub", piBinary: "/opt/pi" } };
			assert.deepEqual(resolveMachinePlacement({ machine: "w1", cwd: dir, stepCwd: "sub", env, settings: { cwd: "~/repo", piBinary: "/opt/pi" }, hcBin: hc }), expected);
			assert.deepEqual(resolveMachinePlacement({ machine: "b957", cwd: dir, stepCwd: "sub", env, settings: { cwd: "~/repo", piBinary: "/opt/pi" }, hcBin: hc }), expected);
			const plain = resolveMachinePlacement({ machine: "w1", cwd: dir, stepCwd: "/srv/app", env, settings: {}, hcBin: hc }).machine;
			assert.equal(plain.cwd, "/srv/app");
			assert.equal("piBinary" in plain, false, "without piBinary the launch probes the login shell's pi");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("refuses an hc machine that is not connected, is reached via another machine, or is temporary", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-remote-")));
		try {
			const hc = fakeHc(dir), env = coreEnv(dir), settings = { cwd: "/repo" };
			assert.throws(() => resolveMachinePlacement({ machine: "down", cwd: dir, env, settings, hcBin: hc }), /is disconnected, not connected/u);
			assert.throws(() => resolveMachinePlacement({ machine: "hop", cwd: dir, env, settings, hcBin: hc }), /reached through another machine/u);
			assert.throws(() => resolveMachinePlacement({ machine: "temp", cwd: dir, env, settings, hcBin: hc }), /is temporary/u);
			assert.throws(() => resolveMachinePlacement({ machine: "w1", cwd: dir, env, settings: {}, hcBin: hc }), /No root for w1/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("keeps the Herdr saved-machine meaning for names hc does not list, and outside Herdr Core", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-remote-")));
		try {
			const hc = fakeHc(dir), catalogJson = JSON.stringify([{ id: "p1", label: "w1", target: "w1-herdr" }, { id: "p2", label: "other", target: "other-host" }]);
			assert.equal(resolveMachinePlacement({ machine: "other", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin: hc, catalogJson }).machine.provider, "herdr");
			assert.equal(resolveMachinePlacement({ machine: "w1", cwd: dir, env: { ...coreEnv(dir), HERDR_ENV: "1", HERDR_PANE_ID: "p" }, settings: { cwd: "/repo" }, hcBin: hc, catalogJson }).machine.provider, "herdr", "a Herdr pane wins over Herdr Core");
			assert.equal(resolveMachinePlacement({ machine: "w1", cwd: dir, env: { PATH: process.env.PATH }, settings: { cwd: "/repo" }, hcBin: hc, catalogJson }).machine.provider, "herdr");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("accepts only native Pi without managed worktrees on an hc machine", (t) => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-remote-")));
		const saved = { PATH: process.env.PATH, HC_TERMINAL_ID: process.env.HC_TERMINAL_ID, HERDR_ENV: process.env.HERDR_ENV };
		t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } fs.rmSync(dir, { recursive: true, force: true }); });
		fakeHc(dir);
		process.env.PATH = `${dir}:${saved.PATH ?? "/usr/bin:/bin"}`; process.env.HC_TERMINAL_ID = "t1"; delete process.env.HERDR_ENV;
		assert.match(formatHerdrMachineRunnerUnsupported({ machine: "w1", agentName: "claude-code", runnerType: "external-cli", adapter: "claude-code" }) ?? "", /Herdr Core machines run native Pi children only/u);
		assert.match(formatHerdrMachineRunnerUnsupported({ machine: "w1", agentName: "worker", worktree: true }) ?? "", /managed worktrees cannot be combined/u);
		assert.equal(formatHerdrMachineRunnerUnsupported({ machine: "w1", agentName: "worker", runnerType: "pi" }), undefined);
		assert.equal(formatHerdrMachineRunnerUnsupported({ machine: "not-in-hc", agentName: "claude-code", runnerType: "external-cli", adapter: "claude-code" }), undefined, "a name hc does not list keeps the Herdr saved-machine rules");
	});

	it("launches the remote Pi with on and caller and never parent", async () => {
		const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
		const core = connection(calls, { address: "w1/t7", parent: "t1", state: "live", labels });
		const launched = await herdrCoreHost.launch(core, remote, "run", "/tmp/run", { kind: "pi", name: "pi-run", args: ["--no-skills"], environment: { PI_SUBAGENTS_HERDR_MODE: "1" } }, async () => {});
		assert.deepEqual(launched, { owned: { workspaceId: "w1/t7", tabId: "w1/t7", paneId: "w1/t7" }, terminalId: "w1/t7" });
		assert.deepEqual(calls[0], { method: "terminal.run", params: { argv: ["/home/me/.local/bin/pi", "--no-skills"], cwd: "/local/home/me/repo", env: { PI_SUBAGENTS_HERDR_MODE: "1" }, name: "pi-run", on: "w1", caller: "t1", no_notify: true, labels } });
		assert.equal("parent" in calls[0]!.params, false);
		assert.equal("outlive_parent" in calls[0]!.params, false, "a placed child always ends with its parent");
	});

	it("refuses a remote child that hc started elsewhere, under another parent, or without a resolved Pi", async () => {
		const launch = (terminal: Record<string, unknown>, machine = remote) => herdrCoreHost.launch(connection([], terminal), machine, "run", "/tmp/run", { kind: "pi", name: "pi-run", args: [] }, async () => { throw new Error("onTerminal must not run"); });
		await assert.rejects(launch({ address: "w2/t7", parent: "t1", state: "live", labels }), /at w2\/t7, not on machine 'w1'/u);
		await assert.rejects(launch({ address: "t7", parent: "t1", state: "live", labels }), /not on machine 'w1'/u);
		await assert.rejects(launch({ address: "w1/t7", parent: "t9", state: "live", labels }), /invalid child terminal identity/u);
		const { piBinary: _pi, ...unresolved } = remote;
		await assert.rejects(launch({ address: "w1/t7", parent: "t1", state: "live", labels }, unresolved), /no resolved Pi executable/u);
	});

	it("refuses to kill a remote terminal whose parent or labels changed", async () => {
		const ownership = { runId: "run", terminalId: "w1/t7", agentName: "pi-run" }, owned = { workspaceId: "w1/t7", tabId: "w1/t7", paneId: "w1/t7" };
		const killed: Array<{ method: string; params: Record<string, unknown> }> = [];
		await herdrCoreHost.closeOwnedPane(connection(killed, { address: "w1/t7", parent: "t1", state: "live", labels }), owned, ownership);
		assert.deepEqual(killed, [{ method: "terminal.get", params: { terminal: "w1/t7" } }, { method: "terminal.kill", params: { terminal: "w1/t7" } }]);
		for (const terminal of [{ address: "w1/t7", parent: "t9", state: "live", labels }, { address: "w1/t7", parent: "t1", state: "live", labels: { ...labels, "pi-subagents.run": "other" } }, { address: "w1/t8", parent: "t1", state: "live", labels }]) {
			const refused: Array<{ method: string; params: Record<string, unknown> }> = [];
			await assert.rejects(herdrCoreHost.closeOwnedPane(connection(refused, terminal), owned, ownership), /ownership changed/u);
			assert.deepEqual(refused.map((call) => call.method), ["terminal.get"]);
		}
	});

	it("probes the physical cwd, host and Pi over ssh before launch", async () => {
		const commands: string[] = [];
		const { piBinary: _pi, ...unresolved } = remote;
		const placed = await prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 0, stdout: "cwd=/local/home/me/repo\nhost=DEV-W1.eu-west-1.example.com\npi=/home/me/.local/share/mise/shims/pi\n", stderr: "" } }, commands), { ...unresolved, cwd: "~/repo" });
		assert.equal(placed.cwd, "/local/home/me/repo");
		assert.equal(placed.piBinary, "/home/me/.local/share/mise/shims/pi");
		assert.deepEqual(JSON.parse(commands[0]!).slice(1), ["~/repo", ""], "no configured piBinary asks the login shell");
		await prepareHerdrCoreRemoteMachine(fakeSsh({}, commands), remote);
		assert.deepEqual(JSON.parse(commands[1]!).slice(1), ["/local/home/me/repo", "/home/me/.local/bin/pi"]);
		await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 3, stdout: "", stderr: "" } }), remote), /Nothing at \/local\/home\/me\/repo on w1/u);
		await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 4, stdout: "", stderr: "" } }), unresolved), /login shell has no pi on PATH/u);
		await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 4, stdout: "", stderr: "" } }), remote), /piBinary \(\/home\/me\/.local\/bin\/pi\) is not an executable file/u);
		await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 0, stdout: "cwd=/r\nhost=other-box\npi=/p\n", stderr: "" } }), remote), /reached host other-box, but Herdr Core reports machine 'w1' as dev-w1/u);
	});

	it("creates the owner on the remote: probed machine, remote runtime directory, remote cleanup", async () => {
		const commands: string[] = [];
		const owner = await HerdrCorePlacedRunOwner.create({ ...remote, cwd: "~/repo" }, "run_1", { sshAccess: fakeSsh({}, commands) });
		assert.equal(owner.runtimeDir, "/tmp/pi-subagents-herdr-abc-XXXX");
		assert.equal(owner.machine.cwd, "/local/home/me/repo");
		assert.match(JSON.parse(commands[1]!)[0], /^TMPDIR=\/tmp; export TMPDIR; umask 077; mktemp -d/u);
		await owner.cleanup();
		assert.match(commands.at(-1)!, /rm -rf/u);
		assert.equal(JSON.parse(commands.at(-1)!).at(-1), "/tmp/pi-subagents-herdr-abc-XXXX");
	});
});
