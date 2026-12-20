import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { available, installSingleExecutionHooks, makeExecutor, mockPi, tempDir } from "../support/single-execution-fixture.ts";
import { makeAgent, makeMinimalCtx } from "../support/helpers.ts";

describe("worktree setup hook from project settings", { skip: !available ? "pi packages not available" : undefined }, () => {
	installSingleExecutionHooks();

	it("prefers a repo-relative project settings hook over the global config.json hook", { skip: process.platform === "win32" ? "requires real POSIX setup hook" : undefined, timeout: 20_000 }, async () => {
		execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
		execFileSync("git", ["config", "user.name", "Test User"], { cwd: tempDir });
		const marker = path.join(tempDir, ".git", "settings-hook-ran.txt");
		const hook = path.join(tempDir, ".pi", "worktree-hook.cjs");
		fs.mkdirSync(path.dirname(hook), { recursive: true });
		fs.writeFileSync(hook, `#!${process.execPath}\nconst fs = require('node:fs');\nprocess.stdin.resume();\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran');\nconsole.log(JSON.stringify({ syntheticPaths: [] }));\n`, { mode: 0o755 });
		fs.writeFileSync(path.join(tempDir, ".pi", "settings.json"), JSON.stringify({
			subagents: { worktreeSetupHook: ".pi/worktree-hook.cjs" },
		}, null, 2));
		execFileSync("git", ["add", ".pi"], { cwd: tempDir });
		execFileSync("git", ["commit", "-m", "project worktree settings"], { cwd: tempDir, stdio: "ignore" });

		mockPi.onCall({ output: "child done" });
		const executor = makeExecutor([makeAgent("worker")], { worktreeSetupHook: path.join(tempDir, ".git", "missing-hook.cjs") });
		const result = await executor.execute("settings-hook", {
			async: false,
			agent: "worker",
			task: "check the worktree hook",
			worktree: true,
			acceptance: false,
		}, new AbortController().signal, undefined, makeMinimalCtx(tempDir));

		assert.equal(result.isError, undefined, JSON.stringify(result.content));
		assert.equal(fs.existsSync(marker), true, "project settings hook should have run instead of the config.json hook");
	});
});
