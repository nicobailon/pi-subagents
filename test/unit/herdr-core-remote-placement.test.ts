import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { HerdrCorePlacedRunOwner, herdrCoreHost, type HerdrCoreConnection } from "../../src/runs/shared/herdr-core-host.ts";
import { formatHerdrMachineRunnerUnsupported, parseHerdrCoreMachineCatalog, resolveMachinePlacement } from "../../src/runs/shared/herdr-machine.ts";
import { localMachineAccess } from "../../src/runs/shared/local-machine-access.ts";
import type { PlacementMachineAccess } from "../../src/runs/shared/placement-host.ts";
import type { HerdrCoreRemoteMachineReference } from "../../src/shared/types.ts";

const CATALOG = {
	machines: [
		{ id: "b957", name: "w1", target: "w1", host: "dev-w1", state: "connected", temporary: false, via: false },
		{ id: "aaaa", name: "down", target: "down", state: "disconnected", temporary: false, via: false },
		{ id: "bbbb", name: "hop", target: "hop", state: "connected", temporary: false, via: true },
		{ id: "cccc", name: "temp", target: "temp", state: "connected", temporary: true, via: false },
	],
};

const remote: HerdrCoreRemoteMachineReference = { provider: "herdr-core", id: "b957", on: "w1", target: "w1", socket: "/tmp/hc.sock", parentTerminal: "t1", cwd: "/local/home/me/repo" };
const labels = { "pi-subagents.run": "run", "pi-subagents.agent": "pi-run" };
type Call = { method: string; params: Record<string, unknown> };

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

function tempDir(prefix: string): string { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }

function connection(calls: Call[], terminal: Record<string, unknown>, access?: PlacementMachineAccess): HerdrCoreConnection {
	return {
		parentTerminal: "t1",
		...(access ? { access } : {}),
		client: {
			async call(method, params = {}) { calls.push({ method, params }); return terminal as never; },
			async subscribe() { return () => {}; },
		},
		async forwardRemoteSocket(socketPath) { return { socketPath, async close() {} }; },
		async close() {},
	};
}

/** Real shell access standing in for ssh: HOME holds `bin/pi` when `withPi`, and the login shell puts `$HOME/bin` on PATH. */
function loginShellAccess(root: string, withPi: boolean): { access: PlacementMachineAccess; pi: string } {
	const home = path.join(root, "home"), pi = path.join(home, "bin", "pi"), shell = path.join(root, "login-sh");
	fs.mkdirSync(path.join(home, "bin"), { recursive: true });
	if (withPi) fs.writeFileSync(pi, "#!/bin/sh\n", { mode: 0o755 });
	fs.writeFileSync(shell, '#!/bin/sh\necho "profile noise"\nPATH="$HOME/bin:/usr/bin:/bin"; export PATH; exec /bin/sh -c "$2"\n', { mode: 0o755 });
	return { access: localMachineAccess({ env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: shell } }), pi };
}

describe("Herdr Core remote machines", { skip: process.platform === "win32" }, () => {
	it("parses hc machine ls --json and drops entries without an id, name or target", () => {
		const entries = parseHerdrCoreMachineCatalog(JSON.stringify({ machines: [...CATALOG.machines, { id: "x" }, null] }));
		assert.deepEqual(entries.map((entry) => entry.name), ["w1", "down", "hop", "temp"]);
		assert.deepEqual(entries[0], { id: "b957", name: "w1", target: "w1", state: "connected", via: false, temporary: false });
		assert.throws(() => parseHerdrCoreMachineCatalog("[]"), /no machine list/u);
	});

	it("resolves a connected hc machine by name or id inside Herdr Core, under the repo root", () => {
		const dir = tempDir("hc-remote-");
		try {
			const hc = fakeHc(dir), env = coreEnv(dir);
			const expected = { machine: { provider: "herdr-core", id: "b957", on: "w1", target: "w1", socket: path.join(dir, "core.sock"), parentTerminal: "t1", cwd: "~/repo/sub" } };
			assert.deepEqual(resolveMachinePlacement({ machine: "w1", cwd: dir, stepCwd: "sub", env, settings: { cwd: "~/repo" }, hcBin: hc }), expected);
			assert.deepEqual(resolveMachinePlacement({ machine: "b957", cwd: dir, stepCwd: "sub", env, settings: { cwd: "~/repo" }, hcBin: hc }), expected);
			assert.equal(resolveMachinePlacement({ machine: "w1", cwd: dir, stepCwd: "/srv/app", env, settings: {}, hcBin: hc }).machine.cwd, "/srv/app");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("gives a machine's cwd the same meaning as a Rex SSH host and a Herdr saved machine", () => {
		const dir = tempDir("hc-remote-");
		try {
			const hc = fakeHc(dir), env = coreEnv(dir), catalogJson = JSON.stringify([{ id: "p9", label: "saved", target: "saved-host" }]);
			for (const stepCwd of [undefined, "sub/../work", " sub ", "sub/", "/srv/app/", "~/other"]) {
				const step = stepCwd === undefined ? {} : { stepCwd };
				const core = resolveMachinePlacement({ machine: "w1", cwd: dir, ...step, env, settings: { cwd: "~/repo/" }, hcBin: hc }).machine;
				const rex = resolveMachinePlacement({ machine: "w1", cwd: dir, ...step, env, settings: { cwd: "~/repo/", rex: { ssh: "w1" } }, hcBin: hc }).machine;
				const saved = resolveMachinePlacement({ machine: "saved", cwd: dir, ...step, env: { PATH: process.env.PATH }, settings: { cwd: "~/repo/" }, catalogJson }).machine;
				assert.equal(core.provider, "herdr-core");
				assert.equal(core.cwd, rex.cwd, `step cwd ${String(JSON.stringify(stepCwd))}`);
				assert.equal(core.cwd, saved.cwd, `step cwd ${String(JSON.stringify(stepCwd))}`);
			}
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("refuses an hc machine that is not connected, is reached via another machine, or is temporary", () => {
		const dir = tempDir("hc-remote-");
		try {
			const hc = fakeHc(dir), env = coreEnv(dir), settings = { cwd: "/repo" };
			assert.throws(() => resolveMachinePlacement({ machine: "down", cwd: dir, env, settings, hcBin: hc }), /is disconnected, not connected/u);
			assert.throws(() => resolveMachinePlacement({ machine: "hop", cwd: dir, env, settings, hcBin: hc }), /reached through another machine/u);
			assert.throws(() => resolveMachinePlacement({ machine: "temp", cwd: dir, env, settings, hcBin: hc }), /is temporary/u);
			assert.throws(() => resolveMachinePlacement({ machine: "w1", cwd: dir, env, settings: {}, hcBin: hc }), /No root for w1/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("keeps the Herdr saved-machine meaning for names hc does not list, and outside Herdr Core", () => {
		const dir = tempDir("hc-remote-");
		try {
			const hc = fakeHc(dir), catalogJson = JSON.stringify([{ id: "p1", label: "w1", target: "w1-herdr" }, { id: "p2", label: "other", target: "other-host" }]);
			assert.equal(resolveMachinePlacement({ machine: "other", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin: hc, catalogJson }).machine.provider, "herdr");
			assert.equal(resolveMachinePlacement({ machine: "w1", cwd: dir, env: { ...coreEnv(dir), HERDR_ENV: "1", HERDR_PANE_ID: "p" }, settings: { cwd: "/repo" }, hcBin: hc, catalogJson }).machine.provider, "herdr", "a Herdr pane wins over Herdr Core");
			assert.equal(resolveMachinePlacement({ machine: "w1", cwd: dir, env: { PATH: process.env.PATH }, settings: { cwd: "/repo" }, hcBin: hc, catalogJson }).machine.provider, "herdr");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("falls back to the Herdr saved machine when hc cannot list machines, as outside Herdr Core", () => {
		const dir = tempDir("hc-remote-");
		try {
			const catalogJson = JSON.stringify([{ id: "p2", label: "devbox", target: "devbox-host" }]);
			const expected = resolveMachinePlacement({ machine: "devbox", cwd: dir, env: { PATH: process.env.PATH }, settings: { cwd: "/repo" }, catalogJson });
			assert.deepEqual(expected, { machine: { provider: "herdr", id: "p2", label: "devbox", target: "devbox-host", cwd: "/repo" } });
			const old = path.join(dir, "hc-old"), down = path.join(dir, "hc-down"), garbled = path.join(dir, "hc-garbled");
			fs.writeFileSync(old, "#!/bin/sh\necho \"error: unrecognized subcommand 'machine'\" >&2\nexit 2\n", { mode: 0o755 });
			fs.writeFileSync(down, "#!/bin/sh\necho 'core down' >&2\nexit 1\n", { mode: 0o755 });
			fs.writeFileSync(garbled, "#!/bin/sh\necho 'not json'\n", { mode: 0o755 });
			for (const hcBin of [old, down, garbled, path.join(dir, "no-such-hc")]) {
				assert.deepEqual(resolveMachinePlacement({ machine: "devbox", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin, catalogJson }), expected, path.basename(hcBin));
			}
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("checks the runner against the one hc listing that resolution reads", () => {
		const dir = tempDir("hc-remote-");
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

	it("launches the remote Pi that the machine's login shell finds, with on and caller and never parent", async () => {
		const root = tempDir("hc-launch-");
		try {
			const { access, pi } = loginShellAccess(root, true);
			const calls: Call[] = [];
			const core = connection(calls, { address: "w1/t7", parent: "t1", state: "live", labels }, access);
			const launched = await herdrCoreHost.launch(core, remote, "run", "/tmp/run", { kind: "pi", name: "pi-run", args: ["--no-skills"], environment: { PI_SUBAGENTS_HERDR_MODE: "1" } }, async () => {});
			assert.deepEqual(launched, { owned: { workspaceId: "w1/t7", tabId: "w1/t7", paneId: "w1/t7" }, terminalId: "w1/t7" });
			assert.deepEqual(calls[0], { method: "terminal.run", params: { argv: [pi, "--no-skills"], cwd: "/local/home/me/repo", env: { PI_SUBAGENTS_HERDR_MODE: "1" }, name: "pi-run", on: "w1", caller: "t1", no_notify: true, labels } });
			assert.equal("parent" in calls[0]!.params, false);
			assert.equal("outlive_parent" in calls[0]!.params, false, "a placed child always ends with its parent");
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("refuses a remote launch with no Pi on the machine, before asking hc to start anything", async () => {
		const root = tempDir("hc-launch-");
		try {
			const { access } = loginShellAccess(root, false);
			const calls: Call[] = [];
			await assert.rejects(herdrCoreHost.launch(connection(calls, {}, access), remote, "run", "/tmp/run", { kind: "pi", name: "pi-run", args: [] }, async () => {}), /Pi was not found on w1: its login shell has no pi on PATH/u);
			await assert.rejects(herdrCoreHost.launch(connection(calls, {}, access), remote, "run", "/tmp/run", { kind: "external", name: "x", command: "claude", args: [] } as never, async () => {}), /native Pi children only/u);
			assert.deepEqual(calls, []);
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("refuses a remote child that hc started on another machine", async () => {
		const root = tempDir("hc-launch-");
		try {
			const { access } = loginShellAccess(root, true);
			const calls: Call[] = [];
			await assert.rejects(herdrCoreHost.launch(connection(calls, { address: "w2/t7", parent: "t1", state: "live", labels }, access), remote, "run", "/tmp/run", { kind: "pi", name: "pi-run", args: [] }, async () => { throw new Error("onTerminal must not run"); }), /started the child at w2\/t7, not on machine 'w1'/u);
			assert.deepEqual(calls.map((call) => call.method), ["terminal.run"]);
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("refuses to kill a remote terminal whose parent or labels changed", async () => {
		const ownership = { runId: "run", terminalId: "w1/t7", agentName: "pi-run" }, owned = { workspaceId: "w1/t7", tabId: "w1/t7", paneId: "w1/t7" };
		const killed: Call[] = [];
		await herdrCoreHost.closeOwnedPane(connection(killed, { address: "w1/t7", parent: "t1", state: "live", labels }), owned, ownership);
		assert.deepEqual(killed, [{ method: "terminal.get", params: { terminal: "w1/t7" } }, { method: "terminal.kill", params: { terminal: "w1/t7" } }]);
		for (const terminal of [{ address: "w1/t7", parent: "t9", state: "live", labels }, { address: "w1/t7", parent: "t1", state: "live", labels: { ...labels, "pi-subagents.run": "other" } }, { address: "w1/t8", parent: "t1", state: "live", labels }]) {
			const refused: Call[] = [];
			await assert.rejects(herdrCoreHost.closeOwnedPane(connection(refused, terminal), owned, ownership), /ownership changed/u);
			assert.deepEqual(refused.map((call) => call.method), ["terminal.get"]);
		}
	});

	it("creates the owner on the remote: physical cwd, runtime directory under /tmp, remote cleanup", async () => {
		const root = tempDir("hc-owner-");
		try {
			fs.mkdirSync(path.join(root, "real", "repo"), { recursive: true });
			fs.symlinkSync(path.join(root, "real"), path.join(root, "link"));
			const ssh = localMachineAccess({ env: { PATH: "/usr/bin:/bin", HOME: root } });
			const owner = await HerdrCorePlacedRunOwner.create({ ...remote, cwd: "~/link/repo" }, "run_hc_remote_owner", { sshAccess: ssh });
			assert.equal(owner.machine.cwd, path.join(root, "real", "repo"), "`~` expanded and the symlink resolved, as for a Rex SSH host");
			assert.ok(owner.runtimeDir.startsWith("/tmp/"), owner.runtimeDir);
			assert.ok(fs.statSync(owner.runtimeDir).isDirectory());
			await owner.cleanup();
			assert.equal(fs.existsSync(owner.runtimeDir), false);
			await assert.rejects(HerdrCorePlacedRunOwner.create({ ...remote, cwd: "~/missing" }, "run_hc_remote_missing", { sshAccess: ssh }), /Nothing at ~\/missing on w1/u);
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
});
