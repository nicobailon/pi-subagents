import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { HerdrCorePlacedRunOwner, herdrCoreHost, type HerdrCoreConnection } from "../../src/runs/shared/herdr-core-host.ts";
import { formatHerdrMachineRunnerUnsupported, parseHerdrCoreMachineCatalog, resolveMachinePlacement } from "../../src/runs/shared/herdr-machine.ts";
import { localMachineAccess } from "../../src/runs/shared/local-machine-access.ts";
import type { PlacementMachineAccess } from "../../src/runs/shared/placement-host.ts";
import type { HerdrCoreRemoteMachineReference } from "../../src/shared/types.ts";
import { fakeCoreConnection as connection, tempDir } from "../support/herdr-core-fakes.ts";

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
/** A Herdr CLI that is not installed: no saved machines, so tests never read the real catalog. */
const NO_HERDR = "/nonexistent/pi-subagents-test/herdr";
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

/** Real shell access standing in for ssh: HOME holds `bin/pi` when `withPi`, and the login shell puts `$HOME/bin` on PATH. */
function loginShellAccess(root: string, withPi: boolean): { access: PlacementMachineAccess; pi: string } {
	const home = path.join(root, "home"), pi = path.join(home, "bin", "pi"), shell = path.join(root, "login-sh");
	fs.mkdirSync(path.join(home, "bin"), { recursive: true });
	if (withPi) fs.writeFileSync(pi, "#!/bin/sh\n", { mode: 0o755 });
	fs.writeFileSync(shell, '#!/bin/sh\necho "profile noise"\nPATH="$HOME/bin:/usr/bin:/bin"; export PATH; exec /bin/sh -c "$2"\n', { mode: 0o755 });
	return { access: localMachineAccess({ env: { PATH: "/usr/bin:/bin", HOME: home, SHELL: shell } }), pi };
}

describe("Herdr Core remote machines", { skip: process.platform === "win32" }, () => {
	it("reports both errors when connecting fails and its runtime directory can't be removed", async () => {
		const root = tempDir("hc-remote-"), real = loginShellAccess(root, true).access;
		try {
			fs.mkdirSync(path.join(root, "home", "repo"));
			const access: PlacementMachineAccess = {
				...real,
				runAsync: async (command, options) => {
					const result = await real.runAsync(command, options);
					return command.includes("rm -rf") ? { status: 1, stdout: "", stderr: "remove failed" } : result;
				},
				openSockets() { throw new Error("connect failed"); },
			};
			await assert.rejects(HerdrCorePlacedRunOwner.create({ ...remote, cwd: "~/repo" }, "run_hc_remote_failed", { sshAccess: access }), (error: unknown) => {
				assert.ok(error instanceof AggregateError);
				assert.match(error.errors.map(String).join("\n"), /connect failed[\s\S]*remove failed/u);
				return true;
			});
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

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
			assert.deepEqual(resolveMachinePlacement({ machine: "w1", cwd: dir, stepCwd: "sub", env, settings: { cwd: "~/repo" }, hcBin: hc, herdrBin: NO_HERDR }), expected);
			assert.deepEqual(resolveMachinePlacement({ machine: "b957", cwd: dir, stepCwd: "sub", env, settings: { cwd: "~/repo" }, hcBin: hc, catalogJson: "[]" }), expected, "Herdr installed with no saved machines");
			assert.equal(resolveMachinePlacement({ machine: "w1", cwd: dir, stepCwd: "/srv/app", env, settings: {}, hcBin: hc, herdrBin: NO_HERDR }).machine.cwd, "/srv/app");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("gives a machine's cwd the same meaning as a Rex SSH host and a Herdr saved machine", () => {
		const dir = tempDir("hc-remote-");
		try {
			const hc = fakeHc(dir), env = coreEnv(dir), catalogJson = JSON.stringify([{ id: "p9", label: "saved", target: "saved-host" }]);
			for (const stepCwd of [undefined, "sub/../work", " sub ", "sub/", "/srv/app/", "~/other"]) {
				const step = stepCwd === undefined ? {} : { stepCwd };
				const core = resolveMachinePlacement({ machine: "w1", cwd: dir, ...step, env, settings: { cwd: "~/repo/" }, hcBin: hc, herdrBin: NO_HERDR }).machine;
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
			const hc = fakeHc(dir), env = coreEnv(dir), settings = { cwd: "/repo" }, herdrBin = NO_HERDR;
			assert.throws(() => resolveMachinePlacement({ machine: "down", cwd: dir, env, settings, hcBin: hc, herdrBin }), /is disconnected, not connected/u);
			assert.throws(() => resolveMachinePlacement({ machine: "hop", cwd: dir, env, settings, hcBin: hc, herdrBin }), /reached through another machine/u);
			assert.throws(() => resolveMachinePlacement({ machine: "temp", cwd: dir, env, settings, hcBin: hc, herdrBin }), /is temporary/u);
			assert.throws(() => resolveMachinePlacement({ machine: "w1", cwd: dir, env, settings: {}, hcBin: hc, herdrBin }), /No root for w1/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("resolves a name Herdr also saves to that saved machine whether hc works, fails or is missing, without asking hc", () => {
		const dir = tempDir("hc-remote-");
		try {
			const log = path.join(dir, "calls"), catalogJson = JSON.stringify([{ id: "p1", label: "w1", target: "w1-herdr" }, { id: "p2", label: "other", target: "other-host" }]);
			const working = path.join(dir, "hc-counting"), failing = path.join(dir, "hc-down");
			fs.writeFileSync(working, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${fakeHc(dir)}' "$@"\n`, { mode: 0o755 });
			fs.writeFileSync(failing, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\necho 'core down' >&2\nexit 1\n`, { mode: 0o755 });
			const expected = { machine: { provider: "herdr", id: "p1", label: "w1", target: "w1-herdr", cwd: "/repo" } };
			for (const hcBin of [working, failing, path.join(dir, "no-such-hc")]) {
				assert.deepEqual(resolveMachinePlacement({ machine: "w1", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin, catalogJson }), expected, path.basename(hcBin));
				assert.equal(resolveMachinePlacement({ machine: "other", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin, catalogJson }).machine.provider, "herdr");
			}
			assert.equal(fs.existsSync(log), false, "a saved machine never depends on hc");
			assert.deepEqual(resolveMachinePlacement({ machine: "w1", cwd: dir, env: { ...coreEnv(dir), HERDR_ENV: "1", HERDR_PANE_ID: "p" }, settings: { cwd: "/repo" }, hcBin: working, catalogJson }), expected, "a Herdr pane wins over Herdr Core");
			assert.deepEqual(resolveMachinePlacement({ machine: "w1", cwd: dir, env: { PATH: process.env.PATH }, settings: { cwd: "/repo" }, hcBin: working, catalogJson }), expected);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("fails with the hc lookup error for a name Herdr does not save when hc cannot list machines", () => {
		const dir = tempDir("hc-remote-");
		try {
			const down = path.join(dir, "hc-down"), garbled = path.join(dir, "hc-garbled"), catalogJson = JSON.stringify([{ id: "p2", label: "other", target: "other-host" }]);
			fs.writeFileSync(down, "#!/bin/sh\necho 'core down' >&2\nexit 1\n", { mode: 0o755 });
			fs.writeFileSync(garbled, "#!/bin/sh\necho 'not json'\n", { mode: 0o755 });
			const failed = /^Machine 'w1' is not a Herdr saved machine, and pi-subagents could not check whether it is a Herdr Core machine: /u;
			for (const herdr of [{ catalogJson }, { herdrBin: NO_HERDR }]) {
				const base = { machine: "w1", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, ...herdr };
				assert.throws(() => resolveMachinePlacement({ ...base, hcBin: down }), (error: Error) => failed.test(error.message) && /hc machine ls exited with code 1: core down$/u.test(error.message));
				assert.throws(() => resolveMachinePlacement({ ...base, hcBin: garbled }), (error: Error) => failed.test(error.message) && /Failed to parse hc machine ls --json/u.test(error.message));
				assert.throws(() => resolveMachinePlacement({ ...base, hcBin: path.join(dir, "no-such-hc") }), (error: Error) => failed.test(error.message) && /the Herdr Core CLI '.*no-such-hc' was not found on PATH\.$/u.test(error.message));
			}
			const hc = fakeHc(dir);
			assert.throws(() => resolveMachinePlacement({ machine: "nowhere", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin: hc, catalogJson }), /^Error: Machine 'nowhere' was not found\. Herdr Core machines \(hc machine ls\): w1, down, hop, temp\. Herdr saved machines: other\.$/u);
			assert.throws(() => resolveMachinePlacement({ machine: "nowhere", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin: hc, herdrBin: NO_HERDR }), /Herdr saved machines: none, Herdr is not installed\.$/u);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("fails without asking hc when Herdr is installed but cannot list its saved machines", () => {
		const dir = tempDir("hc-remote-");
		try {
			const herdrBin = path.join(dir, "herdr-down");
			fs.writeFileSync(herdrBin, "#!/bin/sh\necho 'herdr broke' >&2\nexit 3\n", { mode: 0o755 });
			assert.throws(() => resolveMachinePlacement({ machine: "w1", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin: fakeHc(dir), herdrBin }), /herdr machine list --json exited with code 3: herdr broke/u, "a name Herdr may save is never sent to Herdr Core because Herdr could not answer");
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
			const base = { machine: "w1", cwd: dir, env: coreEnv(dir), settings: { cwd: "/repo" }, hcBin: counting, herdrBin: NO_HERDR };
			assert.throws(() => resolveMachinePlacement({ ...base, runner: { agentName: "claude-code", runnerType: "external-cli" } }), /Herdr Core machines run native Pi children only/u);
			assert.throws(() => resolveMachinePlacement({ ...base, runner: { agentName: "worker", worktree: true } }), /managed worktrees cannot be combined/u);
			assert.equal(resolveMachinePlacement({ ...base, runner: { agentName: "worker", runnerType: "pi" } }).machine.provider, "herdr-core");
			const calls = fs.readFileSync(log, "utf8").trim().split("\n");
			assert.deepEqual(calls.filter((call) => call === "machine ls --json").length, 3, "each resolution lists machines once, and no listing is reused across launches");
			assert.equal(formatHerdrMachineRunnerUnsupported({ machine: "w1", agentName: "worker", runnerType: "pi" }), undefined, "the preflight never asks hc");
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});

	it("launches the remote Pi that the machine's login shell finds without forwarding the local Pi agent directory", async (t) => {
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = "/home/operator/.pi/custom-profile";
		t.after(() => { if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir; });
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

	it("stops a refused remote child before the owner cleans up, so no untracked Pi keeps running there", async () => {
		const root = tempDir("hc-launch-");
		try {
			const { access } = loginShellAccess(root, true);
			const calls: Call[] = [];
			const core = connection(calls, { address: "w2/t7", parent: "t1", state: "live", labels }, access);
			const Owner = HerdrCorePlacedRunOwner as unknown as new (machine: HerdrCoreRemoteMachineReference, runId: string, runtimeDir: string, connection: HerdrCoreConnection, access: unknown) => HerdrCorePlacedRunOwner;
			const owner = new Owner(remote, "run", "/tmp/pi-subagents-herdr-test-owned", core, { shellCommand() { return "remove"; }, async runAsync() { return { status: 0, stdout: "", stderr: "" }; } });
			await assert.rejects(owner.launch({ kind: "pi", name: "pi-run", args: [] }, async () => { throw new Error("onPane must not run"); }), /started the child at w2\/t7, not on machine 'w1'\. Its terminal w2\/t7 was killed\./u);
			await owner.cleanup();
			assert.deepEqual(calls.map((call) => call.method), ["terminal.run", "terminal.get", "terminal.kill"]);
			assert.deepEqual(calls[2]!.params, { terminal: "w2/t7" });
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});

	it("names a refused remote child it cannot prove it owns, and never kills it", async () => {
		const root = tempDir("hc-launch-");
		try {
			const { access } = loginShellAccess(root, true);
			const launch = (run: Record<string, unknown>, get: Record<string, unknown>, calls: Call[]) => {
				const core = connection(calls, run, access);
				core.client.call = async (method, params = {}) => { calls.push({ method, params }); return (method === "terminal.get" ? get : run) as never; };
				return herdrCoreHost.launch(core, remote, "run", "/tmp/run", { kind: "pi", name: "pi-run", args: [] }, async () => { throw new Error("onTerminal must not run"); });
			};
			for (const [run, get] of [
				[{ address: "w2/t7", parent: "t1", state: "live", labels }, { address: "w2/t7", parent: "t1", state: "live", labels: { ...labels, "pi-subagents.run": "other" } }],
				[{ address: "w1/t7", parent: "t9", state: "live", labels }, { address: "w1/t7", parent: "t9", state: "live", labels }],
			] as const) {
				const calls: Call[] = [];
				await assert.rejects(launch(run, get, calls), /was not closed: Refusing Herdr Core cleanup because terminal ownership changed/u);
				assert.deepEqual(calls.map((call) => call.method), ["terminal.run", "terminal.get"]);
			}
			const finished: Call[] = [];
			await assert.rejects(launch({ address: "w2/t7", parent: "t1", state: "live", labels }, { address: "w2/t7", parent: "t1", state: "finished", labels }, finished), /Its terminal w2\/t7 had already finished\./u);
			assert.deepEqual(finished.map((call) => call.method), ["terminal.run", "terminal.get"]);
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
