import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeAsyncSingle } from "../../src/runs/background/async-execution.ts";
import { WINDOWS_RUNNER_ARG_ENV_PREFIX } from "../../src/runs/shared/background-process-options.ts";
import { makeAgent } from "../support/helpers.ts";

test("a launcher's argv is spawned as given, with quotes and a trailing backslash, on every platform", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-spawn-"));
	const launcherArgv = ["wrapper-bin", "--label=\"quoted value\"", "C:\\trailing\\"];
	const spawn = t.mock.method(childProcess, "spawn", () => { throw new Error("captured launcher spawn"); });
	syncBuiltinESMExports();
	try {
		const result = await executeAsyncSingle("launcher-spawn", {
			agent: "wrapped", task: "Inspect files", agentConfig: makeAgent("wrapped", { launcher: "wrap" }),
			ctx: { pi: { events: { emit() {} } }, cwd: root, currentSessionId: "launcher-spawn", runnerLaunchers: { wrap: launcherArgv } },
			artifactConfig: { enabled: false, includeInput: false, includeOutput: false, includeJsonl: false, includeMetadata: false, cleanupDays: 7 },
			shareEnabled: false, sessionRoot: path.join(root, "sessions"), maxSubagentDepth: 1, acceptance: false,
		});
		assert.match(result.content[0]!.text, /captured launcher spawn/);
		const [command, args, options] = spawn.mock.calls[0]!.arguments;
		assert.deepEqual([command, ...args.slice(0, 2)], launcherArgv);
		assert.equal(options.windowsVerbatimArguments, undefined);
		assert.deepEqual(Object.keys(options.env).filter((key) => key.startsWith(WINDOWS_RUNNER_ARG_ENV_PREFIX)), []);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
