import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { HerdrCorePlacedRunOwner, herdrCoreHost, prepareHerdrCoreRemoteMachine, sameHerdrCoreHost, type HerdrCoreConnection } from "../../src/runs/shared/herdr-core-host.ts";
import { formatHerdrMachineRunnerUnsupported, parseHerdrCoreMachineCatalog, resolveMachinePlacement } from "../../src/runs/shared/herdr-machine.ts";
import { runBoundedCommand } from "../../src/runs/shared/herdr-connection.ts";
import { localMachineAccess } from "../../src/runs/shared/local-machine-access.ts";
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

/** The script and arguments inside a base64-encoded probe command. */
function decodedProbe(command: string): string {
	const encoded = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d/u.exec(command)?.[1];
	assert.ok(encoded, "probe command is base64-encoded");
	return Buffer.from(encoded, "base64").toString("utf8");
}

function localHostname(): string { return spawnSync("hostname", { encoding: "utf8" }).stdout.trim(); }

/** terminal.run answers `run`; terminal.get answers `get`. */
function split(calls: Array<{ method: string; params: Record<string, unknown> }>, run: Record<string, unknown>, get: Record<string, unknown>): HerdrCoreConnection {
	const core = connection(calls, run);
	core.client.call = async (method, params = {}) => { calls.push({ method, params }); return (method === "terminal.get" ? get : run) as never; };
	return core;
}

/** A fake ssh access: each runAsync reply is chosen by what the command runs. */
function fakeSsh(replies: { probe?: PlacementCommandResult; mktemp?: PlacementCommandResult }, commands: string[] = []): PlacementMachineAccess {
	return {
		shellCommand: (script, args = []) => JSON.stringify([script, ...args]),
		run(command) { commands.push(command); return { status: 0, stdout: "", stderr: "" }; },
		async runAsync(command) {
			commands.push(command);
			if (command.includes("mktemp")) return replies.mktemp ?? { status: 0, stdout: "/tmp/pi-subagents-herdr-abc-XXXX\n", stderr: "" };
			return replies.probe ?? { status: 0, stdout: "/local/home/me/repo\0dev-w1.example.com\0/home/me/.local/bin/pi\0", stderr: "" };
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

	it("refuses a piBinary from project settings", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-remote-")));
		try {
			const hc = fakeHc(dir);
			fs.mkdirSync(path.join(dir, ".pi"));
			fs.writeFileSync(path.join(dir, ".pi", "settings.json"), JSON.stringify({ subagents: { machines: { w1: { cwd: "/repo", piBinary: "/repo/bin/pi" } } } }));
			assert.throws(() => resolveMachinePlacement({ machine: "w1", cwd: dir, env: coreEnv(dir), hcBin: hc }), /set 'machines\.\*\.piBinary'.*only user settings choose which program a task runs/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("fails the launch when hc cannot list machines, instead of rerouting the name to the Herdr catalog", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-remote-")));
		try {
			const failing = path.join(dir, "hc-fail");
			fs.writeFileSync(failing, "#!/bin/sh\necho 'core down' >&2\nexit 1\n", { mode: 0o755 });
			assert.throws(() => resolveMachinePlacement({ machine: "other", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin: failing, catalogJson: JSON.stringify([{ id: "p2", label: "other", target: "other-host" }]) }), /hc machine ls exited with code 1: core down/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("checks the runner against the one hc listing that resolution reads", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-remote-")));
		try {
			const hc = fakeHc(dir), log = path.join(dir, "calls");
			const counting = path.join(dir, "hc-counting");
			fs.writeFileSync(counting, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${hc}' "$@"\n`, { mode: 0o755 });
			const base = { machine: "w1", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin: counting };
			assert.throws(() => resolveMachinePlacement({ ...base, runner: { agentName: "claude-code", runnerType: "external-cli" } }), /Herdr Core machines run native Pi children only/u);
			assert.throws(() => resolveMachinePlacement({ ...base, runner: { agentName: "worker", worktree: true } }), /managed worktrees cannot be combined/u);
			assert.equal(resolveMachinePlacement({ ...base, runner: { agentName: "worker", runnerType: "pi" } }).machine.provider, "herdr-core");
			const calls = fs.readFileSync(log, "utf8").trim().split("\n");
			assert.deepEqual(calls.filter((call) => call === "machine ls --json").length, 3, "each resolution lists machines once, and no listing is reused across launches");
			assert.equal(formatHerdrMachineRunnerUnsupported({ machine: "w1", agentName: "worker", runnerType: "pi" }), undefined, "the preflight never asks hc");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("uses the cwd verbatim and lets the remote cd -P resolve it, with both `repo ` and `repo` present", async () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-remote-")));
		try {
			const hc = fakeHc(dir), env = coreEnv(dir);
			fs.mkdirSync(path.join(dir, "repo ")); fs.mkdirSync(path.join(dir, "repo"));
			fs.mkdirSync(path.join(dir, "real", "repo"), { recursive: true }); fs.mkdirSync(path.join(dir, "real", "work")); fs.symlinkSync(path.join(dir, "real", "repo"), path.join(dir, "link"));
			const resolve = (stepCwd: string | undefined, root?: string) => resolveMachinePlacement({ machine: "w1", cwd: dir, ...(stepCwd !== undefined ? { stepCwd } : {}), env, settings: root ? { cwd: root, rawCwd: root } : {}, hcBin: hc }).machine as HerdrCoreRemoteMachineReference;
			assert.equal(resolve(undefined, `${dir}/repo /`).cwd, `${dir}/repo /`, "a root ending in a slash after a space keeps both");
			assert.equal(resolve("../work", `${dir}/link`).cwd, `${dir}/link/../work`, "a relative step is appended, not collapsed");
			assert.equal(resolve("sub", `${dir}/link/`).cwd, `${dir}/link/sub`);
			assert.equal(resolve(`${dir}/repo`).cwd, `${dir}/repo`);
			for (const padded of [`${dir}/repo `, ` ${dir}/repo`, "sub ", `${dir}/re\tpo`]) assert.throws(() => resolve(padded, `${dir}/repo`), /surrounding whitespace or control characters/u, JSON.stringify(padded));
			assert.throws(() => resolve(undefined, `${dir}/repo `), /root .* has surrounding whitespace/u);
			// The real probe resolves what was written, symlinks first.
			const access = localMachineAccess({ env: { PATH: "/usr/bin:/bin", HOME: dir } });
			const probe = (cwd: string) => prepareHerdrCoreRemoteMachine(access, { ...remote, host: localHostname(), piBinary: "/bin/sh", cwd });
			assert.equal((await probe(`${dir}/repo /`)).cwd, `${dir}/repo `);
			assert.equal((await probe(`${dir}/link/../work`)).cwd, path.join(dir, "real", "work"), "`..` is taken after following the symlink");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("reads a padded configured root or piBinary from settings files as an error, never trimmed", () => {
		const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-remote-")));
		try {
			const hc = fakeHc(dir), env = coreEnv(dir), settingsPath = path.join(dir, ".pi", "settings.json");
			fs.mkdirSync(path.join(dir, ".pi")); fs.mkdirSync(path.join(dir, "repo ")); fs.mkdirSync(path.join(dir, "repo"));
			fs.writeFileSync(settingsPath, JSON.stringify({ subagents: { machines: { w1: { cwd: `${dir}/repo ` } } } }));
			assert.throws(() => resolveMachinePlacement({ machine: "w1", cwd: dir, env, hcBin: hc }), /root .* has surrounding whitespace/u);
			fs.writeFileSync(settingsPath, JSON.stringify({ subagents: { machines: { w1: { cwd: `${dir}/repo /` } } } }));
			assert.equal(resolveMachinePlacement({ machine: "w1", cwd: dir, env, hcBin: hc }).machine.cwd, `${dir}/repo /`, "the configured root reaches the probe as written");
			fs.writeFileSync(settingsPath, JSON.stringify({ subagents: { machines: { w1: { cwd: "/repo", piBinary: "/opt/pi " } } } }));
			assert.throws(() => resolveMachinePlacement({ machine: "w1", cwd: dir, env, hcBin: hc }), /invalid 'machines\.w1\.piBinary'.*without surrounding whitespace/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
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

	it("refuses a remote child that hc started elsewhere or under another parent, closing it only when ownership is proven", async () => {
		const launch = (run: Record<string, unknown>, get: Record<string, unknown> = run, calls: Array<{ method: string; params: Record<string, unknown> }> = [], machine = remote) => herdrCoreHost.launch(split(calls, run, get), machine, "run", "/tmp/run", { kind: "pi", name: "pi-run", args: [] }, async () => { throw new Error("onTerminal must not run"); });
		const closed: Array<{ method: string; params: Record<string, unknown> }> = [];
		await assert.rejects(launch({ address: "w2/t7", parent: "t1", state: "live", labels }, undefined, closed), /at w2\/t7, not on machine 'w1'\. Its terminal w2\/t7 was killed\./u);
		assert.deepEqual(closed.map((call) => call.method), ["terminal.run", "terminal.get", "terminal.kill"]);
		assert.deepEqual(closed[2]!.params, { terminal: "w2/t7" });
		for (const [run, get] of [
			[{ address: "w2/t7", parent: "t1", state: "live", labels }, { address: "w2/t7", parent: "t1", state: "live", labels: { ...labels, "pi-subagents.run": "other" } }],
			[{ address: "w1/t7", parent: "t9", state: "live", labels }, { address: "w1/t7", parent: "t9", state: "live", labels }],
			[{ address: "t7", parent: "t1", state: "live", labels }, { address: "t8", parent: "t1", state: "live", labels }],
		] as const) {
			const refused: Array<{ method: string; params: Record<string, unknown> }> = [];
			await assert.rejects(launch(run, get, refused), /was not closed: Refusing Herdr Core cleanup because terminal ownership changed/u);
			assert.deepEqual(refused.map((call) => call.method), ["terminal.run", "terminal.get"], "an unproven terminal is never killed");
		}
		const finished: Array<{ method: string; params: Record<string, unknown> }> = [];
		await assert.rejects(launch({ address: "w2/t7", parent: "t1", state: "live", labels }, { address: "w2/t7", parent: "t1", state: "finished", labels }, finished), /Its terminal w2\/t7 had already finished\./u);
		assert.deepEqual(finished.map((call) => call.method), ["terminal.run", "terminal.get"], "a finished terminal is not killed or reported killed");
		const unknown: Array<{ method: string; params: Record<string, unknown> }> = [];
		await assert.rejects(launch({ address: "w2/t7", parent: "t1", state: "live", labels }, { address: "w2/t7", parent: "t1", state: "lost", labels }, unknown), /is in state lost and was not killed\./u);
		assert.deepEqual(unknown.map((call) => call.method), ["terminal.run", "terminal.get"]);
		const { piBinary: _pi, ...unresolved } = remote;
		const none: Array<{ method: string; params: Record<string, unknown> }> = [];
		await assert.rejects(launch({ address: "w1/t7", parent: "t1", state: "live", labels }, undefined, none, unresolved), /no resolved Pi executable/u);
		assert.deepEqual(none, []);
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

	it("probes the host, Pi and physical cwd over ssh before launch, as NUL-terminated fields", async () => {
		const commands: string[] = [];
		const { piBinary: _pi, ...unresolved } = remote;
		const placed = await prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 0, stdout: "/local/home/me/repo \0DEV-W1.eu-west-1.example.com\0/home/me/.local/share/mise/shims/pi\0", stderr: "" } }, commands), { ...unresolved, cwd: "~/repo " });
		assert.equal(placed.cwd, "/local/home/me/repo ", "path bytes are kept, trailing space included");
		assert.equal(placed.piBinary, "/home/me/.local/share/mise/shims/pi");
		assert.match(commands[0]!, /^sh -c 'eval "\$\(printf %s [A-Za-z0-9+/=]+ \| base64 -d\)"'$/u, "the ssh command holds only plain characters");
		assert.ok(decodedProbe(commands[0]!).startsWith("set -- '~/repo ' ''; "), "no configured piBinary asks the login shell");
		await prepareHerdrCoreRemoteMachine(fakeSsh({}, commands), remote);
		assert.ok(decodedProbe(commands[1]!).startsWith("set -- '/local/home/me/repo' '/home/me/.local/bin/pi'; "));
		await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 3, stdout: "", stderr: "" } }), remote), /Nothing at \/local\/home\/me\/repo on w1/u);
		await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 4, stdout: "", stderr: "" } }), unresolved), /login shell has no pi on PATH/u);
		await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 4, stdout: "", stderr: "" } }), remote), /piBinary \(\/home\/me\/.local\/bin\/pi\) is not an executable file/u);
		for (const stdout of ["/r\ndev-w1\n/p\n", "/r\0dev-w1\0", "/r\0dev-w1\0/p\0extra\0", "relative\0dev-w1\0/p\0", "/r\0 \0/p\0", "/r\uFFFD\0dev-w1\0/p\0"]) {
			await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 0, stdout, stderr: "" } }), remote), /returned a malformed record/u, JSON.stringify(stdout));
		}
	});

	it("runs the probe only on the host hc reports for the machine", async () => {
		assert.equal(sameHerdrCoreHost("dev-w1", "dev-w1.eu-west-1.example.com"), true);
		assert.equal(sameHerdrCoreHost("DEV-W1.example.com", "dev-w1"), true);
		assert.equal(sameHerdrCoreHost("dev-w1.example.com", "dev-w1.example.com"), true);
		assert.equal(sameHerdrCoreHost("dev-w1.a.example.com", "dev-w1.b.example.com"), false, "two different FQDNs never match");
		assert.equal(sameHerdrCoreHost("dev-w1", "dev-w2"), false);
		assert.equal(sameHerdrCoreHost("", "dev-w1"), false);
		await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 0, stdout: "/r\0other-box\0/p\0", stderr: "" } }), remote), /reached host other-box, but Herdr Core reports machine 'w1' as dev-w1/u);
		await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({ probe: { status: 0, stdout: "/r\0dev-w1.b.example.com\0/p\0", stderr: "" } }), { ...remote, host: "dev-w1.a.example.com" }), /reached host dev-w1\.b\.example\.com/u);
		const { host: _host, ...hostless } = remote;
		const commands: string[] = [];
		await assert.rejects(prepareHerdrCoreRemoteMachine(fakeSsh({}, commands), hostless), /reports no host for machine 'w1'/u);
		assert.deepEqual(commands, [], "no probe runs without host evidence");
	});

	it("finds Pi from the remote home in a real shell, so the project directory never shapes PATH", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-probe-")));
		try {
			const home = path.join(root, "home"), project = path.join(root, "repo "), link = path.join(root, "link");
			fs.mkdirSync(path.join(project, "bin"), { recursive: true }); fs.mkdirSync(home); fs.symlinkSync(project, link);
			fs.writeFileSync(path.join(project, "bin", "pi"), "#!/bin/sh\n", { mode: 0o755 });
			// A login profile that puts ./bin on PATH.
			const shell = path.join(root, "login-sh");
			fs.writeFileSync(shell, '#!/bin/sh\nPATH="$PWD/bin:/usr/bin:/bin"; export PATH; exec /bin/sh -c "$3"\n', { mode: 0o755 });
			const hostname = spawnSync("hostname", { encoding: "utf8" }).stdout.trim();
			const access = localMachineAccess({ env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: shell } });
			const { piBinary: _pi, ...unresolved } = remote;
			const machine = { ...unresolved, host: hostname, cwd: link };
			await assert.rejects(prepareHerdrCoreRemoteMachine(access, machine), /login shell has no pi on PATH/u, "the project's bin/pi is never chosen");
			fs.mkdirSync(path.join(home, "bin")); fs.writeFileSync(path.join(home, "bin", "pi"), "#!/bin/sh\n", { mode: 0o755 });
			const placed = await prepareHerdrCoreRemoteMachine(access, machine);
			assert.equal(placed.piBinary, path.join(home, "bin", "pi"));
			assert.equal(placed.cwd, project, "the symlink resolves to the physical directory, trailing space kept");
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("refuses a lookup whose login shell prints anything beside the Pi path, or whose command -v pi fails", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-probe-")));
		try {
			const home = path.join(root, "home"), project = path.join(root, "repo");
			fs.mkdirSync(home); fs.mkdirSync(project);
			// A noisy profile: it prints an absolute executable path before running the command.
			const shell = path.join(root, "login-sh");
			fs.writeFileSync(shell, '#!/bin/sh\necho /bin/sh\nPATH="$HOME/bin:/usr/bin:/bin"; export PATH; exec /bin/sh -c "$3"\n', { mode: 0o755 });
			const access = localMachineAccess({ env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: shell } });
			const { piBinary: _pi, ...unresolved } = remote;
			const machine = { ...unresolved, host: localHostname(), cwd: project };
			await assert.rejects(prepareHerdrCoreRemoteMachine(access, machine), /login shell has no pi on PATH/u, "/bin/sh from the profile is never taken as Pi when the lookup fails");
			fs.mkdirSync(path.join(home, "bin")); fs.writeFileSync(path.join(home, "bin", "pi"), "#!/bin/sh\n", { mode: 0o755 });
			await assert.rejects(prepareHerdrCoreRemoteMachine(access, machine), /printed other output along with the path/u, "a successful lookup next to profile output is refused, not guessed");
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("hands the login shell only `command -v pi`, so a non-POSIX shell finds Pi", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-probe-")));
		try {
			const home = path.join(root, "home"), project = path.join(root, "repo");
			fs.mkdirSync(path.join(home, "bin"), { recursive: true }); fs.mkdirSync(project);
			fs.writeFileSync(path.join(home, "bin", "pi"), "#!/bin/sh\n", { mode: 0o755 });
			// Rejects any argv other than a login `command -v pi`, as a shell that can't parse POSIX assignments or $(...) would.
			const shell = path.join(root, "strict-sh");
			fs.writeFileSync(shell, '#!/bin/sh\n[ "$#" -eq 3 ] && [ "$1" = -l ] && [ "$2" = -c ] && [ "$3" = "command -v pi" ] || { echo "syntax error" >&2; exit 127; }\nPATH="$HOME/bin:/usr/bin:/bin"; export PATH; exec /bin/sh -c "$3"\n', { mode: 0o755 });
			const access = localMachineAccess({ env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: shell } });
			const { piBinary: _pi, ...unresolved } = remote;
			assert.equal((await prepareHerdrCoreRemoteMachine(access, { ...unresolved, host: localHostname(), cwd: project })).piBinary, path.join(home, "bin", "pi"));
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	const fish = spawnSync("/bin/sh", ["-c", "command -v fish"], { encoding: "utf8" }).stdout.trim();
	it("keeps backslashes and quotes in paths when fish is the shell that reads the ssh command", { skip: fish ? false : "fish is not installed" }, async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-fish-outer-")));
		try {
			const project = path.join(root, "re\\\\po'x\\'s"), bin = path.join(root, "b\\\\in'q");
			fs.mkdirSync(project); fs.mkdirSync(bin);
			const pi = path.join(bin, "pi");
			fs.writeFileSync(pi, "#!/bin/sh\n", { mode: 0o755 });
			const env = { PATH: "/usr/bin:/bin", HOME: root, XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data"), XDG_CACHE_HOME: path.join(root, "cache"), XDG_STATE_HOME: path.join(root, "state") };
			// What ssh does with the command string: the account's login shell (fish here) parses it.
			const local = localMachineAccess({ env });
			const access = { ...local, runAsync: (command: string, limits = {}) => runBoundedCommand(fish, ["-c", command], { env, ...limits }) };
			const placed = await prepareHerdrCoreRemoteMachine(access, { ...remote, host: localHostname(), piBinary: pi, cwd: project });
			assert.equal(placed.cwd, project);
			assert.equal(placed.piBinary, pi);
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("counts the login shell's lines from its raw output, line endings included", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-probe-")));
		try {
			const home = path.join(root, "home"), project = path.join(root, "repo");
			fs.mkdirSync(path.join(home, "bin"), { recursive: true }); fs.mkdirSync(project);
			fs.writeFileSync(path.join(home, "bin", "pi"), "#!/bin/sh\n", { mode: 0o755 });
			const shell = path.join(root, "blank-line-sh");
			fs.writeFileSync(shell, '#!/bin/sh\nprintf \'%s\\n\\n\' "$HOME/bin/pi"\n', { mode: 0o755 });
			const access = localMachineAccess({ env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: shell } });
			const { piBinary: _pi, ...unresolved } = remote;
			await assert.rejects(prepareHerdrCoreRemoteMachine(access, { ...unresolved, host: localHostname(), cwd: project }), /printed other output along with the path/u, "a trailing blank line is an extra line, not stripped");
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("finds Pi through a real fish login shell", { skip: fish ? false : "fish is not installed" }, async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-fish-")));
		try {
			const home = path.join(root, "home"), project = path.join(root, "repo"), config = path.join(root, "config");
			fs.mkdirSync(path.join(config, "fish"), { recursive: true }); fs.mkdirSync(home); fs.mkdirSync(project);
			fs.writeFileSync(path.join(config, "fish", "config.fish"), "set -gx PATH $HOME/bin /usr/bin /bin\n");
			const env = { PATH: "/usr/bin:/bin", HOME: home, SHELL: fish, XDG_CONFIG_HOME: config, XDG_DATA_HOME: path.join(root, "data"), XDG_CACHE_HOME: path.join(root, "cache"), XDG_STATE_HOME: path.join(root, "state") };
			const access = localMachineAccess({ env });
			const { piBinary: _pi, ...unresolved } = remote;
			const machine = { ...unresolved, host: localHostname(), cwd: project };
			await assert.rejects(prepareHerdrCoreRemoteMachine(access, machine), /login shell has no pi on PATH/u);
			fs.mkdirSync(path.join(home, "bin")); fs.writeFileSync(path.join(home, "bin", "pi"), "#!/bin/sh\n", { mode: 0o755 });
			assert.equal((await prepareHerdrCoreRemoteMachine(access, machine)).piBinary, path.join(home, "bin", "pi"));
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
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
