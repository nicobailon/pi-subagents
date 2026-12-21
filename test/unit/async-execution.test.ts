import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { buildAsyncRunnerSteps, assertClaudeCodeOverrideIsLocal, DEFAULT_ASYNC_TIMEOUT_MS, emitProcessTerminalEvent, executeAsyncSingle, formatAsyncStartedMessage, isAsyncAvailable, resolveAsyncRunnerLogPaths, resolveAsyncRunnerPreflight } from "../../src/runs/background/async-execution.ts";
import { acquireActiveAsyncCapacity, getActiveAsyncCapacitySnapshot } from "../../src/runs/background/active-async-capacity.ts";
import type { AgentConfig } from "../../src/agents/agents.ts";
import { DEFAULT_ARTIFACT_CONFIG, DIRS, SUBAGENT_PROCESS_TERMINAL_EVENT } from "../../src/shared/types.ts";
import { registerRequiredChildExtensions } from "../../src/api/required-child-extensions.ts";

const agent = (name: string, toolBudget?: AgentConfig["toolBudget"]): AgentConfig => ({
	name,
	description: `${name} agent`,
	systemPromptMode: "replace",
	inheritProjectContext: false,
	inheritSkills: false,
	systemPrompt: "You are a test agent.",
	source: "project",
	filePath: `${name}.md`,
	...(toolBudget ? { toolBudget } : {}),
});

const ctx = {
	cwd: process.cwd(),
	currentSessionId: "session-1",
	currentModel: undefined,
	currentModelProvider: undefined,
	modelScope: undefined,
};

describe("async runner execution", () => {
	it("keeps chain steps native for global rules and host extensions without overriding explicit placement", { skip: process.platform === "win32" }, (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rex-policy-"));
		const previous = process.env;
		process.env = { ...previous, PI_CODING_AGENT_DIR: dir, REX_BLOCK: "block:test", HC_TERMINAL_ID: "", HERDR_ENV: "" };
		t.after(() => { process.env = previous; fs.rmSync(dir, { recursive: true, force: true }); });
		fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ subagents: { rex: { enabled: true } } }));
		const build = (deny: boolean, machine?: string) => buildAsyncRunnerSteps("rex-policy", {
			chain: [{ agent: "reviewer", task: "review", machine }], agents: [agent("reviewer")], asyncDir: dir, maxSubagentDepth: 2,
			ctx: { ...ctx, permissions: deny ? { rules: { edit: "deny" } } : undefined },
		});
		const guarded = build(true);
		assert.ok("steps" in guarded);
		assert.equal(guarded.steps[0]?.machine, undefined);
		const registration = registerRequiredChildExtensions({ sessionId: ctx.currentSessionId, extensions: [{ id: "host-policy", path: import.meta.filename }], requireForAllRunners: true });
		t.after(registration.dispose);
		const native = build(false);
		assert.ok("steps" in native);
		assert.equal(native.steps[0]?.machine, undefined);
		assert.equal(native.steps[0]?.requiredExtensions?.[0]?.id, "host-policy");
		const explicit = build(false, "local");
		assert.ok("error" in explicit);
		assert.match(explicit.error, /requires child extensions/u);
	});

	it("propagates static parallel machine placement before agent pins, rejects group worktrees, and tells a placed child to return its output", { skip: process.platform === "win32" ? "Herdr saved-machine launches are unsupported on Windows" : undefined }, (t) => {
		const bin = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-bin-"));
		const herdr = path.join(bin, "herdr");
		fs.writeFileSync(herdr, "#!/bin/sh\necho '[{\"id\":\"machine-1\",\"label\":\"workmac\",\"target\":\"host.example\",\"enabled\":true}]'\n", "utf-8");
		fs.chmodSync(herdr, 0o755);
		const previousHerdrBin = process.env.HERDR_BIN;
		process.env.HERDR_BIN = herdr;
		t.after(() => {
			if (previousHerdrBin === undefined) delete process.env.HERDR_BIN;
			else process.env.HERDR_BIN = previousHerdrBin;
			fs.rmSync(bin, { recursive: true, force: true });
		});
		const external = { ...agent("external"), machine: "agent-pin", runner: { type: "external-cli" as const, adapter: "codex-exec" as const, command: "codex" } };
		const built = buildAsyncRunnerSteps("parallel-machine", {
			chain: [{ machine: "workmac", parallel: [{ agent: "external", task: "Review", cwd: "/remote/repo" }] }],
			agents: [external],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-parallel-machine"),
			maxSubagentDepth: 1,
		});
		assert.ok("steps" in built);
		const parallel = built.steps[0];
		assert.ok(parallel && "parallel" in parallel && Array.isArray(parallel.parallel));
		assert.equal(parallel.parallel[0]?.machine?.label, "workmac");

		const rejected = buildAsyncRunnerSteps("parallel-machine-worktree", {
			chain: [{ machine: "workmac", worktree: true, parallel: [{ agent: "external", task: "Review" }] }],
			agents: [external],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-parallel-machine-worktree"),
			maxSubagentDepth: 1,
		});
		assert.ok("error" in rejected);
		assert.match(rejected.error, /managed worktrees are local git operations/u);

		const placed = buildAsyncRunnerSteps("herdr-output", {
			chain: [{ agent: "worker", task: "Inspect", machine: "workmac", cwd: "/remote/repo", output: "/parent/report.md" }],
			agents: [{ ...agent("worker"), tools: ["read", "write"] }],
			ctx,
			asyncDir: path.join(bin, "async"),
			maxSubagentDepth: 1,
		});
		assert.ok("steps" in placed, "error" in placed ? placed.error : undefined);
		const step = placed.steps[0];
		assert.ok(step && "task" in step);
		assert.match(step.task, /Return the complete artifact in your final response\./u);
		assert.doesNotMatch(step.task, /Write your findings to/u);
	});

	it("resolves machine 'local' to the parent's Rex session at the async step call site", { skip: process.platform === "win32" ? "Rex placement is POSIX-only" : undefined }, (t) => {
		const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rex-bin-")));
		fs.writeFileSync(path.join(bin, "rex"), "#!/bin/sh\ncase \"$*\" in *\" session inspect session:parent-1 \"*) echo '{\"session_id\":\"session:parent-1\"}';; *) exit 9;; esac\n", { mode: 0o755 });
		const names = ["REX_BIN_DIR", "REX_SESSION", "REX_SERVER", "HERDR_BIN", "HERDR_ENV", "HERDR_PANE_ID", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"] as const, previous = names.map((name) => process.env[name]);
		Object.assign(process.env, { REX_BIN_DIR: bin, REX_SESSION: "session:parent-1", REX_SERVER: "unix:///tmp/parent-rex.sock", HERDR_BIN: path.join(bin, "no-herdr") });
		// Run from a Herdr pane or a Herdr Core terminal, `local` would resolve there.
		delete process.env.HERDR_ENV; delete process.env.HERDR_PANE_ID; delete process.env.HC_TERMINAL_ID; delete process.env.HC_TERMINAL_SOCKET;
		t.after(() => {
			names.forEach((name, index) => { const value = previous[index]; if (value === undefined) delete process.env[name]; else process.env[name] = value; });
			fs.rmSync(bin, { recursive: true, force: true });
		});
		const built = buildAsyncRunnerSteps("local-machine", {
			chain: [{ agent: "worker", task: "Inspect", machine: "local" }],
			agents: [agent("worker")],
			ctx: { ...ctx, cwd: bin },
			asyncDir: path.join(bin, "async"),
			maxSubagentDepth: 1,
		});
		assert.ok("steps" in built, "error" in built ? built.error : undefined);
		const step = built.steps[0];
		assert.ok(step && "machine" in step);
		assert.deepEqual(step.machine, { provider: "rex", id: "local", session: "session:parent-1", server: "unix:///tmp/parent-rex.sock", cwd: bin });
	});

	it("uses supplied discovery context for missing async agents", () => {
		const result = buildAsyncRunnerSteps("missing-agent", {
			chain: [{ agent: "missing", task: "Do not launch" }],
			agents: [agent("arbitrary")],
			unknownAgentDiagnosticContext: {
				cwd: path.resolve(ctx.cwd),
				scope: "both",
				directories: [{ source: "project", path: path.join(ctx.cwd, ".pi", "agents"), state: "empty" }],
				agents: [agent("discovered")],
			},
			ctx,
			maxSubagentDepth: 1,
			asyncDir: path.join(process.cwd(), ".tmp-missing-agent"),
		});
		assert.ok("error" in result);
		assert.match(result.error, /^Unknown agent: missing\nEffective cwd: /);
		assert.match(result.error, /discovered \(project\)/);
		assert.doesNotMatch(result.error, /arbitrary \(project\)/);
	});

	it("uses the resolved cwd override for no-context missing-agent fallback discovery", () => {
		const override = path.join("diagnostic-cwd-override", "nested");
		const result = buildAsyncRunnerSteps("missing-agent-cwd", {
			chain: [{ agent: "missing", task: "Do not launch" }],
			agents: [agent("arbitrary")],
			ctx,
			cwd: override,
			maxSubagentDepth: 1,
			asyncDir: path.join(process.cwd(), ".tmp-missing-agent-cwd"),
		});
		assert.ok("error" in result);
		assert.ok(result.error.startsWith(`Unknown agent: missing\nEffective cwd: ${path.resolve(ctx.cwd, override)}`));
		assert.doesNotMatch(result.error, /arbitrary \(project\)/);
	});

	it("loads launch rules from the resolved async step cwd", () => {
		const repo = fs.mkdtempSync(path.join(os.tmpdir(), "async-step-rules-"));
		const app = path.join(repo, "packages", "app");
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = path.join(repo, "agent-home");
		try {
			fs.mkdirSync(path.join(app, ".pi"), { recursive: true });
			fs.writeFileSync(path.join(app, ".pi", "settings.json"), JSON.stringify({ subagents: { watchdog: { rules: { action: "block", roleModels: { worker: { deny: ["mock/*"] } } } } } }, null, 2), "utf-8");
			const result = buildAsyncRunnerSteps("async-step-rules", {
				chain: [{ agent: "worker", task: "Do work", cwd: "packages/app" }],
				agents: [{ ...agent("worker"), model: "mock/denied" }],
				ctx: { ...ctx, cwd: repo },
				cwd: repo,
				asyncDir: path.join(repo, ".pi", "subagents", "async-step-rules"),
				maxSubagentDepth: 1,
			});

			assert.ok("error" in result);
			assert.match(result.error, /Launch blocked by subagents\.watchdog\.rules: Agent 'worker' was launched with denied model 'mock\/denied'/);
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			fs.rmSync(repo, { recursive: true, force: true });
		}
	});

	it("formats interactive yield and headless auto-drain guidance separately", () => {
		const interactive = formatAsyncStartedMessage("Async: worker [interactive]", true);
		assert.match(interactive, /^Async: worker \[interactive\]\n/);
		assert.match(interactive, /Completion wakes you; keep working or end your turn\. Do not sleep or poll for it\./);
		assert.match(interactive, /subagent_status\(\{id:"\.\.\."\}\)/);
		assert.ok(interactive.length <= 400, `interactive receipt is ${interactive.length} chars`);
		assert.doesNotMatch(interactive, /subagent_wait/);
		assert.doesNotMatch(interactive, /auto-drains current-session background work/i);

		const headless = formatAsyncStartedMessage("Async: worker [headless]", false);
		assert.match(headless, /non-interactive run.*auto-drains current-session subagent work at agent_end/i);
		assert.match(headless, /use subagent_wait\(\{\}\) only when this turn needs the result/i);
		assert.equal(headless.split("\n").length, 3);
		assert.doesNotMatch(headless, /nonBlocking: true/);
		assert.doesNotMatch(headless, /By default, return control to the user/i);
	});

	it("places detached runner stdio logs in the async run directory", () => {
		const asyncDir = path.join("tmp", "async-run");
		assert.deepEqual(resolveAsyncRunnerLogPaths({ asyncDir }), {
			stdoutPath: path.join(asyncDir, "runner.stdout.log"),
			stderrPath: path.join(asyncDir, "runner.stderr.log"),
		});
	});

	it("omits runner log paths when asyncDir is unavailable", () => {
		assert.equal(resolveAsyncRunnerLogPaths({}), undefined);
	});

	it("resolves async step tool budgets with step over run over agent over config precedence", () => {
		const result = buildAsyncRunnerSteps("run-1", {
			chain: [
				{ agent: "worker", task: "agent beats config" },
				{ agent: "worker", task: "step beats run", toolBudget: { hard: 2, block: ["grep"] } },
			],
			agents: [agent("worker", { hard: 4, block: ["read"] })],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
			toolBudget: { hard: 3, block: ["find"] },
			configToolBudget: { hard: 5, block: ["ls"] },
		});

		assert.ok("steps" in result, "expected successful step build");
		assert.deepEqual(result.steps[0]?.toolBudget, { hard: 3, block: ["find"] });
		assert.deepEqual(result.steps[1]?.toolBudget, { hard: 2, block: ["grep"] });
	});
	it("carries the resolved model context window into async runner steps", () => {
		const result = buildAsyncRunnerSteps("context-limit-run", {
			chain: [{ agent: "worker", task: "inspect context" }],
			agents: [{ ...agent("worker"), model: "mock/context" }],
			availableModels: [{ provider: "mock", id: "context", fullId: "mock/context", contextWindow: 128_000 }],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-context-limit-test"),
			maxSubagentDepth: 2,
		});

		assert.ok("steps" in result, "expected successful step build");
		assert.equal(result.steps[0]?.contextLimit, 128_000);
	});

	it("carries explicit nested fanout authorization into async runner steps", () => {
		const nestedAgent = { ...agent("delegator"), allowNestedSubagents: true };
		const result = buildAsyncRunnerSteps("nested-fanout-run", {
			chain: [{ agent: "delegator", task: "delegate" }],
			agents: [nestedAgent],
			ctx,
		});

		assert.equal(result.error, undefined);
		assert.equal(result.steps[0]?.allowNestedSubagents, true);
	});

	it("assigns default and agent-level deadlines to async serial and parallel children", () => {
		const result = buildAsyncRunnerSteps("timeout-run", {
			chain: [
				{ agent: "default-worker", task: "default serial timeout" },
				{
					parallel: [
						{ agent: "default-worker", task: "default parallel timeout" },
						{ agent: "custom-worker", task: "custom parallel timeout" },
					],
				},
			],
			agents: [agent("default-worker"), { ...agent("custom-worker"), defaultTimeoutMs: 7_000 }],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-timeout-test"),
			maxSubagentDepth: 2,
		});

		assert.ok("steps" in result, "expected successful step build");
		assert.equal(result.steps[0]?.timeoutMs, DEFAULT_ASYNC_TIMEOUT_MS);
		const parallel = result.steps[1];
		assert.ok(parallel && "parallel" in parallel && Array.isArray(parallel.parallel));
		assert.deepEqual(parallel.parallel.map((step) => step.timeoutMs), [DEFAULT_ASYNC_TIMEOUT_MS, 7_000]);
	});

	it("gives async children no default deadline in an interactive session, keeping agent-level deadlines", () => {
		const result = buildAsyncRunnerSteps("interactive-timeout-run", {
			chain: [{ parallel: [{ agent: "default-worker", task: "default" }, { agent: "custom-worker", task: "custom" }] }],
			agents: [agent("default-worker"), { ...agent("custom-worker"), defaultTimeoutMs: 7_000 }],
			ctx: { ...ctx, interactive: true },
			asyncDir: path.join(process.cwd(), ".tmp-async-timeout-test"),
			maxSubagentDepth: 2,
		});
		assert.ok("steps" in result, "expected successful step build");
		const parallel = result.steps[0];
		assert.ok(parallel && "parallel" in parallel && Array.isArray(parallel.parallel));
		assert.deepEqual(parallel.parallel.map((step) => step.timeoutMs), [undefined, 7_000]);
	});

	it("bounds async children with config timeoutMs when their agent sets none, in any session", () => {
		for (const interactive of [true, false]) {
			const result = buildAsyncRunnerSteps("config-timeout-run", {
				chain: [{ parallel: [{ agent: "default-worker", task: "default" }, { agent: "custom-worker", task: "custom" }] }],
				agents: [agent("default-worker"), { ...agent("custom-worker"), defaultTimeoutMs: 7_000 }],
				ctx: { ...ctx, interactive },
				asyncDir: path.join(process.cwd(), ".tmp-async-timeout-test"),
				maxSubagentDepth: 2,
				configTimeoutMs: 5_400_000,
			});
			assert.ok("steps" in result, "expected successful step build");
			const parallel = result.steps[0];
			assert.ok(parallel && "parallel" in parallel && Array.isArray(parallel.parallel));
			assert.deepEqual(parallel.parallel.map((step) => step.timeoutMs), [5_400_000, 7_000]);
		}
	});

	it("uses agent tool budget before config default when no run override exists", () => {
		const result = buildAsyncRunnerSteps("run-2", {
			chain: [{ agent: "worker", task: "agent beats config" }],
			agents: [agent("worker", { hard: 4, block: ["read"] })],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
			configToolBudget: { hard: 5, block: ["ls"] },
		});

		assert.ok("steps" in result, "expected successful step build");
		assert.deepEqual(result.steps[0]?.toolBudget, { hard: 4, block: ["read"] });
	});

	it("attaches external runner config and rejects unsupported Pi-only overrides", (t) => {
		const external = agent("external");
		external.runner = { type: "external-cli", command: process.execPath, args: ["fake.mjs"] };
		const registration = registerRequiredChildExtensions({ sessionId: ctx.currentSessionId, extensions: [{ id: "native-only", path: import.meta.filename }] });
		t.after(registration.dispose);
		const built = buildAsyncRunnerSteps("external-run", {
			chain: [{ agent: "external", task: "review" }],
			agents: [external],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-external-test"),
			maxSubagentDepth: 2,
		});
		assert.ok("steps" in built);
		assert.deepEqual(built.steps[0]?.runner, external.runner);
		assert.equal(built.steps[0]?.model, undefined);
		assert.equal(built.steps[0]?.requiredExtensions, undefined);

		const rejected = buildAsyncRunnerSteps("external-rejected", {
			chain: [{ agent: "external", task: "review", model: "provider/model" }],
			agents: [external],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-external-test"),
			maxSubagentDepth: 2,
		});
		assert.deepEqual(rejected, { error: "Agent 'external' uses runner.type='external-cli' and does not support: model override." });
	});

	it("rejects an external runner step when the host required extensions are mandatory for all runners", (t) => {
		const external = agent("external");
		external.runner = { type: "external-cli", command: process.execPath, args: ["fake.mjs"] };
		const registration = registerRequiredChildExtensions({ sessionId: ctx.currentSessionId, extensions: [{ id: "host-policy", path: import.meta.filename }], requireForAllRunners: true });
		t.after(registration.dispose);
		const rejected = buildAsyncRunnerSteps("external-mandatory", {
			chain: [{ agent: "external", task: "review" }],
			agents: [external],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-external-mandatory"),
			maxSubagentDepth: 2,
		});
		assert.ok("error" in rejected);
		assert.match(rejected.error, /requires child extensions \(host-policy\) for every runner/u);
	});

	it("refuses a pinned Claude Code model on a saved machine instead of dropping the flags", () => {
		assert.throws(
			() => assertClaudeCodeOverrideIsLocal("cc", "workmac", { args: ["--model", "opus"], model: "opus" }),
			/Agent 'cc' requested machine 'workmac', but a Claude Code model or thinking level cannot be honored on a saved machine/u,
		);
		assert.throws(
			() => assertClaudeCodeOverrideIsLocal("cc", "workmac", { args: ["--effort", "low"] }),
			/cannot be honored on a saved machine/u,
		);
		assert.doesNotThrow(() => assertClaudeCodeOverrideIsLocal("cc", undefined, { args: ["--model", "opus"], model: "opus" }));
		assert.doesNotThrow(() => assertClaudeCodeOverrideIsLocal("cc", "workmac", undefined));
	});

	it("uses config default when no step, run, or agent budget exists", () => {
		const result = buildAsyncRunnerSteps("run-3", {
			chain: [{ agent: "worker", task: "config default" }],
			agents: [agent("worker")],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-test"),
			maxSubagentDepth: 2,
			configToolBudget: { hard: 5, block: ["ls"] },
		});

		assert.ok("steps" in result, "expected successful step build");
		assert.deepEqual(result.steps[0]?.toolBudget, { hard: 5, block: ["ls"] });
	});

	it("refuses Fast before spawning when the registry shows the model on another adapter", () => {
		const availableModels = [{ provider: "anthropic", id: "claude-sonnet-4", fullId: "anthropic/claude-sonnet-4", api: "anthropic-messages" }];
		const worker = { ...agent("worker"), model: "anthropic/claude-sonnet-4" };
		const refusal = /Cannot forward fast mode: 'anthropic\/claude-sonnet-4' uses 'anthropic-messages'/;
		assert.throws(() => executeAsyncSingle("fast-single", {
			agent: worker.name,
			agentConfig: worker,
			task: "task",
			fast: true,
			ctx: { ...ctx, pi: { events: { emit() {} } } as unknown as ExtensionAPI },
			artifactConfig: { ...DEFAULT_ARTIFACT_CONFIG, enabled: false },
			shareEnabled: false,
			availableModels,
		}), refusal);
		assert.throws(() => buildAsyncRunnerSteps("fast-chain", {
			chain: [{ agent: "worker", task: "task", fast: true }],
			agents: [worker],
			ctx,
			asyncDir: path.join(process.cwd(), ".tmp-async-fast"),
			maxSubagentDepth: 1,
			availableModels,
		}), refusal);
	});

	it("requires the runner source before treating a .js sibling as JavaScript support", (t) => {
		const exists = fs.existsSync;
		let jsExists = false;
		t.mock.method(fs, "existsSync", (file: fs.PathLike) => {
			const name = path.basename(String(file));
			if (name === "subagent-runner-bootstrap.ts") return false;
			if (name === "subagent-runner-bootstrap.js") return jsExists;
			return exists(file);
		});
		syncBuiltinESMExports();
		try {
			const missing = resolveAsyncRunnerPreflight();
			assert.ok("error" in missing);
			assert.match(missing.error, /Background runner source not found/);
			assert.equal(isAsyncAvailable(), false);
			jsExists = true;
			const compiled = resolveAsyncRunnerPreflight();
			assert.ok(!("error" in compiled));
			assert.equal(compiled.runnerIsJavaScript, true);
			assert.equal(isAsyncAvailable(), true);
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
		}
	});

	it("releases active async capacity before emitting a missing-pid terminal event", { timeout: 5_000 }, async (t) => {
		const id = `spawn-failure-capacity-${Date.now().toString(36)}`;
		const sessionId = `session-${id}`;
		const asyncDir = path.join(DIRS.async, id);
		const capacity = acquireActiveAsyncCapacity({ sessionId, limit: 1, runId: id, kind: "runner", asyncDir });
		assert.ok(capacity);
		let capacityAtTerminal: { used: number; limit: number } | undefined;
		let resolveTerminal!: () => void;
		const terminalSeen = new Promise<void>((resolve) => { resolveTerminal = resolve; });
		const spawn = t.mock.method(childProcess, "spawn", () => {
			const child = new EventEmitter() as EventEmitter & { pid?: number };
			process.nextTick(() => {
				child.emit("error", Object.assign(new Error("spawn missing-runner ENOENT"), { code: "ENOENT" }));
				child.emit("close", -2, null);
			});
			return child as never;
		});
		syncBuiltinESMExports();
		try {
			const result = await executeAsyncSingle(id, {
				agent: "worker",
				task: "Do work",
				agentConfig: agent("worker"),
				ctx: {
					...ctx,
					currentSessionId: sessionId,
					pi: { events: { emit: (name: string) => {
						if (name === SUBAGENT_PROCESS_TERMINAL_EVENT) {
							capacityAtTerminal = getActiveAsyncCapacitySnapshot(sessionId, 1);
							resolveTerminal();
						}
					} } } as unknown as ExtensionAPI,
				},
				artifactConfig: { ...DEFAULT_ARTIFACT_CONFIG, enabled: false },
				shareEnabled: false,
				sessionRoot: path.join(os.tmpdir(), `pi-subagents-${id}`),
				maxSubagentDepth: 1,
				acceptance: false,
				activeAsyncCapacity: capacity,
			});
			assert.equal(result.isError, true);
			assert.match(result.content[0]?.text ?? "", /async runner failed to spawn for cwd:.*spawn missing-runner ENOENT/);
			await terminalSeen;
			assert.deepEqual(capacityAtTerminal, { used: 0, limit: 1 });
			assert.deepEqual(getActiveAsyncCapacitySnapshot(sessionId, 1), { used: 0, limit: 1 });
		} finally {
			spawn.mock.restore();
			syncBuiltinESMExports();
			if (getActiveAsyncCapacitySnapshot(sessionId, 1).used > 0) capacity.rollback();
			fs.rmSync(asyncDir, { recursive: true, force: true });
		}
	});

	it("bounds a missing-pid spawn that emits no error or close and rolls back capacity", { timeout: 5_000 }, async (t) => {
		const id = `spawn-timeout-${Date.now().toString(36)}`;
		const asyncDir = path.join(DIRS.async, id);
		let rolledBack = 0;
		const spawn = t.mock.method(childProcess, "spawn", () => new EventEmitter() as never);
		syncBuiltinESMExports();
		try {
			const result = await executeAsyncSingle(id, {
				agent: "worker",
				task: "Do work",
				agentConfig: agent("worker"),
				ctx: { ...ctx, pi: { events: { emit() {} } } as unknown as ExtensionAPI },
				artifactConfig: { ...DEFAULT_ARTIFACT_CONFIG, enabled: false },
				shareEnabled: false,
				sessionRoot: path.join(os.tmpdir(), `pi-subagents-${id}`),
				maxSubagentDepth: 1,
				acceptance: false,
				activeAsyncCapacity: {
					owner: {},
					markStarted() {},
					markWorkflowStarted() {},
					rollback() { rolledBack += 1; return true; },
					rollbackBeforeRunnerProceed() { return false; },
					reconcile() { return { used: 0, limit: 1 }; },
				} as never,
			});
			assert.equal(result.isError, true);
			assert.match(result.content[0]?.text ?? "", /async runner did not produce a pid/);
			assert.equal(result.details.startFailed, true);
			assert.equal(rolledBack, 1);
		} finally {
			spawn.mock.restore();
			syncBuiltinESMExports();
			fs.rmSync(asyncDir, { recursive: true, force: true });
		}
	});

	it("reports a runner that closes before producing a pid", async (t) => {
		const id = `spawn-close-${Date.now().toString(36)}`;
		const asyncDir = path.join(DIRS.async, id);
		const spawn = t.mock.method(childProcess, "spawn", () => {
			const child = new EventEmitter() as EventEmitter & { pid?: number };
			process.nextTick(() => child.emit("close", 7, null));
			return child as never;
		});
		syncBuiltinESMExports();
		try {
			const result = await executeAsyncSingle(id, {
				agent: "worker",
				task: "Do work",
				agentConfig: agent("worker"),
				ctx: { ...ctx, pi: { events: { emit() {} } } as unknown as ExtensionAPI },
				artifactConfig: { ...DEFAULT_ARTIFACT_CONFIG, enabled: false },
				shareEnabled: false,
				sessionRoot: path.join(os.tmpdir(), `pi-subagents-${id}`),
				maxSubagentDepth: 1,
				acceptance: false,
			});
			assert.equal(result.isError, true);
			assert.match(result.content[0]?.text ?? "", /async runner exited before producing a pid for cwd: .*\(exit code 7, signal none\)/);
			await new Promise<void>((resolve) => setImmediate(resolve));
		} finally {
			spawn.mock.restore();
			syncBuiltinESMExports();
			fs.rmSync(asyncDir, { recursive: true, force: true });
		}
	});
});

describe("async runner process terminal events", () => {
	const proof = { version: 1, runId: "run-terminal", runnerProcessInstanceId: "runner-1", state: "unknown", reason: "writer-close-unverified" };
	const staleMessage = "This extension ctx is stale after session replacement or reload.";

	const makeCtx = (emit: (name: string, payload?: unknown) => unknown) => ({
		...ctx,
		pi: { events: { emit } } as unknown as ExtensionAPI,
	});

	it("emits the process terminal proof on a live event bus", () => {
		const emitted: Array<[string, unknown]> = [];
		emitProcessTerminalEvent(makeCtx((name, payload) => { emitted.push([name, payload]); }), proof);

		assert.deepEqual(emitted, [[SUBAGENT_PROCESS_TERMINAL_EVENT, proof]]);
	});

	it("drops stale extension ctx failures without throwing", () => {
		assert.doesNotThrow(() => emitProcessTerminalEvent(makeCtx(() => {
			throw new Error(staleMessage);
		}), proof));
	});

	it("logs non-stale event bus failures without throwing", () => {
		const originalError = console.error;
		let logged: unknown[] | undefined;
		console.error = (...args: unknown[]) => { logged = args; };
		try {
			assert.doesNotThrow(() => emitProcessTerminalEvent(makeCtx(() => {
				throw new Error("event bus unavailable");
			}), proof));
		} finally {
			console.error = originalError;
		}

		assert.ok(logged?.some((arg) => arg instanceof Error && arg.message === "event bus unavailable"));
	});
});
