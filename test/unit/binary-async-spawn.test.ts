import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeAsyncChain, executeAsyncSingle } from "../../src/runs/background/async-execution.ts";
import { WINDOWS_RUNNER_ARG_ENV_PREFIX } from "../../src/runs/shared/background-process-options.ts";
import { PI_CODING_AGENT_PACKAGE, resolveHostPiPackageRoot } from "../../src/runs/shared/pi-spawn.ts";
import { makeAgent } from "../support/helpers.ts";

// On Windows cmd.exe starts the runner and gets its argv, then its two log files, in variables (windowsRunnerCommand).
function runnerArgv(command: string, args: string[], env: Record<string, string | undefined>): string[] {
	if (process.platform !== "win32") return [command, ...args];
	const values: string[] = [];
	for (let index = 0; env[`${WINDOWS_RUNNER_ARG_ENV_PREFIX}${index}`] !== undefined; index++) values.push(env[`${WINDOWS_RUNNER_ARG_ENV_PREFIX}${index}`]!);
	return values.slice(0, -2);
}

// Spawn-boundary tests, not substitutes for the real official Linux loader gate.
for (const [entry, missingBootstrap] of [
	["/$bunfs/root/pi-native", false],
	["/$bunfs/root/pi-native", true],
	["B:/~BUN/root/pi-native.exe", false],
	["B:\\~BUN\\root\\pi-native.exe", false],
	["B:/~BUN/root/pi-native.exe", true],
] as const) {
	test(`compiled background launch ${entry} ${missingBootstrap ? "rejects a missing bootstrap" : "uses Pi's loader without npm aliases"}`, async (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "binary-spawn-"));
		const argv1 = process.argv[1];
		const bun = Object.getOwnPropertyDescriptor(process.versions, "bun");
		const env = { ...process.env };
		Object.defineProperty(process.versions, "bun", { value: "1.3.14", configurable: true });
		process.argv[1] = entry;
		process.env.PI_SUBAGENT_PI_BINARY = path.join(root, "pi-native");
		// Windows refuses a missing runner executable before cmd.exe would start it.
		fs.writeFileSync(process.env.PI_SUBAGENT_PI_BINARY, "");
		process.env.PI_PACKAGE_DIR = path.join(root, "release-assets");
		process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT = "/stale/npm-root";
		process.env.JITI_ALIAS = '{"stale":"alias"}';
		process.env.PI_SUBAGENT_PARENT_SESSION = "ambient-other-root";
		const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("captured binary spawn"); });
		if (missingBootstrap) {
			const exists = fs.existsSync;
			t.mock.method(fs, "existsSync", (file) => String(file).endsWith("binary-bootstrap.ts") ? false : exists(file));
		}
		syncBuiltinESMExports();
		try {
			const result = await executeAsyncSingle(`binary-${missingBootstrap}`, {
				agent: "worker", task: "Inspect files", agentConfig: makeAgent("worker"),
				ctx: { pi: { events: { emit() {} } }, cwd: root, currentSessionId: "binary-spawn" },
				artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
				shareEnabled: false, sessionRoot: path.join(root, "sessions"), maxSubagentDepth: 1, acceptance: false,
			});
			assert.equal(result.isError, true);
			if (missingBootstrap) {
				assert.match(result.content[0]!.text, /Background runner bootstrap not found/);
				assert.equal(spawn.mock.callCount(), 0);
			} else {
				assert.match(result.content[0]!.text, /captured binary spawn/);
				assert.equal(spawn.mock.callCount(), 1, "no alternate runtime retry");
				const [spawnCommand, spawnArgs, options] = spawn.mock.calls[0]!.arguments;
				const [command, ...args] = runnerArgv(spawnCommand, spawnArgs, options.env);
				assert.equal(command, process.env.PI_SUBAGENT_PI_BINARY);
				assert.deepEqual(args.slice(0, -1), ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-session", "--mode", "rpc", "--extension"]);
				assert.ok(args.at(-1).endsWith("binary-bootstrap.ts"));
				assert.equal(options.env.JITI_ALIAS, undefined);
				assert.equal(options.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT, undefined);
				assert.equal(options.env.PI_PACKAGE_DIR, process.env.PI_PACKAGE_DIR);
				assert.equal(options.env.PI_SUBAGENT_PARENT_SESSION, "binary-spawn");
				assert.ok(path.isAbsolute(options.env.PI_SUBAGENT_RUNNER_CONFIG));
				assert.equal(options.cwd, root);
				assert.equal(options.stdio[0], "ignore");

				const withoutParent = await executeAsyncSingle("binary-no-parent", {
					agent: "worker", task: "Inspect files", agentConfig: makeAgent("worker"),
					ctx: { pi: { events: { emit() {} } }, cwd: root },
					artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
					shareEnabled: false, sessionRoot: path.join(root, "sessions"), maxSubagentDepth: 1, acceptance: false,
				});
				assert.match(withoutParent.content[0]!.text, /captured binary spawn/);
				assert.equal(spawn.mock.callCount(), 2);
				assert.equal(spawn.mock.calls[1]!.arguments[2].env.PI_SUBAGENT_PARENT_SESSION, undefined);

				const attached = await executeAsyncChain("binary-attached", {
					chain: [{ agent: "worker", task: "Continue" }],
					attachRoot: { runId: "source", asyncDir: root, resultPath: path.join(root, "source.json"), index: 0, agent: "worker" },
					agents: [makeAgent("worker")],
					ctx: { pi: { events: { emit() {} } }, cwd: root, currentSessionId: "status-session", parentSessionId: "attach-parent" },
					artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
					shareEnabled: false, sessionRoot: path.join(root, "sessions"), maxSubagentDepth: 1,
				});
				assert.match(attached.content[0]!.text, /captured binary spawn/);
				assert.equal(spawn.mock.callCount(), 3);
				const attachedOptions = spawn.mock.calls[2]!.arguments[2];
				assert.equal(attachedOptions.env.PI_SUBAGENT_PARENT_SESSION, "attach-parent");
				const attachedConfig = JSON.parse(fs.readFileSync(attachedOptions.env.PI_SUBAGENT_RUNNER_CONFIG, "utf-8"));
				assert.deepEqual(attachedConfig.steps.map((step: { parentSessionId?: string }) => step.parentSessionId), ["attach-parent", "attach-parent"]);

				let parentRead = 0;
				const inconsistent = await executeAsyncChain("binary-inconsistent", {
					chain: [{ agent: "worker", task: "Continue" }],
					attachRoot: { runId: "source", asyncDir: root, resultPath: path.join(root, "source.json"), index: 0, agent: "worker" },
					agents: [makeAgent("worker")],
					ctx: {
						pi: { events: { emit() {} } }, cwd: root, currentSessionId: "status-session",
						get parentSessionId() { return ++parentRead === 1 ? "launch-parent-a" : "launch-parent-b"; },
					},
					artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
					shareEnabled: false, sessionRoot: path.join(root, "sessions"), maxSubagentDepth: 1,
				});
				assert.equal(inconsistent.isError, true);
				assert.match(inconsistent.content[0]!.text, /inconsistent parent session identities/);
				assert.equal(spawn.mock.callCount(), 3, "inconsistent real or synthetic parents must fail before spawn");
			}
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			process.argv[1] = argv1;
			if (bun) Object.defineProperty(process.versions, "bun", bun);
			else delete process.versions.bun;
			for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
			Object.assign(process.env, env);
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
}

test("pi-rust launches the binary bootstrap with a virtual SDK and no npm host", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rust-spawn-"));
	const binary = path.join(root, process.platform === "win32" ? "pi.exe" : "pi");
	const argv1 = process.argv[1];
	const env = { ...process.env };
	// A virtual peer is importable by the extension, but has no filesystem package root.
	const sdk = `export const PI_RUST_VERSION = "0.12.45"; export function getPackageDir() { return ${JSON.stringify(root)}; }`;
	const hooks = registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === PI_CODING_AGENT_PACKAGE) return { url: `data:text/javascript,${encodeURIComponent(sdk)}`, shortCircuit: true };
			return nextResolve(specifier, context);
		},
	});
	t.after(() => {
		hooks.deregister();
		t.mock.restoreAll();
		syncBuiltinESMExports();
		process.argv[1] = argv1;
		Object.assign(process.env, env);
		fs.rmSync(root, { recursive: true, force: true });
	});
	// A host entry outside any Pi package: a missing one would get the restart-Pi message instead.
	process.argv[1] = path.join(root, "host.mjs");
	fs.writeFileSync(process.argv[1], "");
	delete process.env.PI_SUBAGENT_PI_BINARY;
	delete process.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT;
	assert.equal(resolveHostPiPackageRoot(), undefined);
	fs.writeFileSync(binary, "", { mode: 0o755 });
	const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("captured pi-rust spawn"); });
	syncBuiltinESMExports();
	const { executeAsyncSingle: launch, isAsyncAvailable, resolveAsyncRunnerPreflight } = await import("../../src/runs/background/async-execution.ts?pi-rust");
	const params = {
		agent: "worker", task: "Inspect files", agentConfig: makeAgent("worker"),
		ctx: { pi: { events: { emit() {} } }, cwd: root, currentSessionId: "pi-rust" },
		artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
		shareEnabled: false, sessionRoot: path.join(root, "sessions"), maxSubagentDepth: 1, acceptance: false,
	};
	assert.equal(isAsyncAvailable(), true);
	const availablePreflight = resolveAsyncRunnerPreflight();
	if ("error" in availablePreflight) assert.fail(availablePreflight.error);
	assert.equal(availablePreflight.binaryHost, binary);
	const result = await launch("pi-rust-present", params);
	assert.match(result.content[0]!.text, /captured pi-rust spawn/);
	const [command, args, options] = spawn.mock.calls[0]!.arguments;
	assert.equal(command, binary);
	assert.deepEqual(args.slice(0, -1), ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-session", "--mode", "rpc", "--extension"]);
	assert.ok(args.at(-1).endsWith("binary-bootstrap.ts"));
	assert.ok(path.isAbsolute(options.env.PI_SUBAGENT_RUNNER_CONFIG));
	assert.equal(options.env.PI_ASYNC_NATIVE_RUNNER, "0");
	assert.equal(options.env.JITI_ALIAS, undefined);
	assert.equal(options.env.PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT, undefined);

	fs.unlinkSync(binary);
	const unavailablePreflight = resolveAsyncRunnerPreflight();
	assert.ok("error" in unavailablePreflight);
	assert.match(unavailablePreflight.error, /installed npm package.*neither is available/);
	const missing = await launch("pi-rust-missing", params);
	assert.match(missing.content[0]!.text, /installed npm package.*neither is available/);
	assert.equal(spawn.mock.callCount(), 1);
});
