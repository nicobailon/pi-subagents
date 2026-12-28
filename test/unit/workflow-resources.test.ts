import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { registerWorkflowResource, type WorkflowResourceDefinition } from "../../src/api/workflow-resources.ts";
import {
	authorizeWorkflowResourceHost,
	consumeWorkflowResourcePermit,
} from "../../src/shared/workflow-child-permit.ts";
import type { SingleResult } from "../../src/shared/types.ts";
import { resolveWorkflowResource } from "../../src/workflows/workflow-resources.ts";
import { runWorkflowScript, WorkflowScriptError } from "../../src/workflows/scripted-workflow.ts";

describe("named workflow resources", () => {
	it("scopes registrations by session and snapshots definitions, args and issued grants", () => {
		const args = { nested: { task: "original" } };
		const expansion = { script: "return 'original';", hostCommands: [{ key: "check", command: " node check.mjs " }, { key: "other", command: "node other.mjs" }] };
		const definition: WorkflowResourceDefinition = {
			name: "acme.check", version: 2,
			resolve(input) {
				(input.nested as { task: string }).task = "changed";
				return expansion;
			},
		};
		const registration = registerWorkflowResource({ sessionId: "one", definition });
		const other = registerWorkflowResource({ sessionId: "two", definition: { ...definition, resolve: () => ({ script: "return 'two';" }) } });
		try {
			definition.version = 99;
			definition.resolve = () => ({ error: "replacement must not run" });
			assert.throws(() => registerWorkflowResource({ sessionId: "one", definition }), /already registered/);
			assert.equal(resolveWorkflowResource("acme.check", args).ok, false);
			assert.equal(resolveWorkflowResource("acme.check", args, "wrong").ok, false);
			const resolved = resolveWorkflowResource("acme.check", args, "one");
			assert.equal(resolved.ok, true);
			if (!resolved.ok) return;
			assert.equal(args.nested.task, "original");
			assert.equal(resolved.resource.provenance.version, 2);
			expansion.script = "return 'changed';";
			expansion.hostCommands[0].command = "node changed.mjs";
			registration.dispose();
			assert.equal(resolveWorkflowResource("acme.check", args, "one").ok, false);
			const replacement = registerWorkflowResource({ sessionId: "one", definition: { ...definition, resolve: () => ({ script: "return 'new';" }) } });
			try {
				registration.dispose();
				assert.equal(resolveWorkflowResource("acme.check", {}, "one").ok, true);
				assert.equal(resolveWorkflowResource("acme.check", {}, "two").ok, true);
				const consumed = consumeWorkflowResourcePermit(resolved.resource.permit, resolved.resource.script);
				assert.equal(typeof consumed, "object");
				assert.equal(resolved.resource.script, "return 'original';");
				assert.equal(authorizeWorkflowResourceHost(resolved.resource.permit, "check", "node check.mjs"), undefined);
				assert.equal(authorizeWorkflowResourceHost(resolved.resource.permit, "other", "node other.mjs"), undefined);
				assert.match(authorizeWorkflowResourceHost(resolved.resource.permit, "check", "node other.mjs")!, /not allowed/);
				assert.match(authorizeWorkflowResourceHost(resolved.resource.permit, "other", "node check.mjs")!, /not allowed/);
				assert.match(authorizeWorkflowResourceHost(resolved.resource.permit, "check", "node changed.mjs")!, /not allowed/);
				assert.match(consumeWorkflowResourcePermit(resolved.resource.permit, resolved.resource.script) as string, /already consumed/);
			} finally { replacement.dispose(); }
		} finally { registration.dispose(); other.dispose(); }
	});

	it("lets trusted validation select fixed commands while task text remains data", async () => {
		const registration = registerWorkflowResource({ sessionId: "binding", definition: {
			name: "acme.review-check", version: 1,
			resolve(args) {
				if (Object.keys(args).some((key) => key !== "task" && key !== "check") || typeof args.task !== "string" || args.check !== "quick") return { error: "Only task and check=quick are supported." };
				return { script: `return ${JSON.stringify(args.task)};`, hostCommands: [{ key: "check", command: "node check.mjs --quick" }] };
			},
		} });
		try {
			const task = `\"); await runs.host("injected", { command: "bad" }); //`;
			const resolved = resolveWorkflowResource("acme.review-check", { task, check: "quick" }, "binding");
			assert.equal(resolved.ok, true);
			if (!resolved.ok) return;
			const execution = await runWorkflowScript({
				script: resolved.resource.script,
				async launch() { throw new Error("No child expected"); },
				async status() { throw new Error("No status expected"); },
			});
			assert.equal(execution.value, task);
			for (const args of [{ task, check: "quick; bad" }, { task, check: "quick", flags: "--extra" }, { task, check: "quick", command: "bad" }, { task: new Date(), check: "quick" }, { task: "x".repeat(16385), check: "quick" }]) {
				assert.equal(resolveWorkflowResource("acme.review-check", args, "binding").ok, false);
			}
		} finally { registration.dispose(); }
	});

	it("rejects invalid registrations and protects builtin names", () => {
		const valid = { sessionId: "validation", definition: { name: "acme.check", version: 1, resolve: () => ({ script: "return true;" }) } };
		for (const input of [
			{ ...valid, sessionId: " " },
			{ ...valid, trusted: true },
			{ ...valid, definition: { ...valid.definition, name: "run-ci" } },
			{ ...valid, definition: { ...valid.definition, name: "review" } },
			{ ...valid, definition: { ...valid.definition, name: "bad name" } },
			{ ...valid, definition: { ...valid.definition, version: 0 } },
			{ ...valid, definition: { ...valid.definition, resolve: undefined } },
			{ ...valid, definition: { ...valid.definition, issuerPackage: "trusted" } },
		]) assert.throws(() => registerWorkflowResource(input as typeof valid));
	});

	it("contains throws, async results and malformed expansions without issuing permits", async () => {
		const invalid = [
			() => { throw new Error("x".repeat(5000)); },
			() => Promise.reject(new Error("async rejection")),
			() => ({ then(resolve: (value: unknown) => void) { resolve({ script: "return true;" }); } }),
			() => null,
			() => ({ script: " " }),
			() => ({ script: "return true;", authority: {} }),
			() => ({ error: 42 }),
			() => ({ script: "return true;", hostCommands: { keys: ["a"], commands: ["node a.mjs"] } }),
			() => ({ script: "return true;", hostCommands: [{ key: "a", command: "node a.mjs" }, { key: "a", command: "node b.mjs" }] }),
			() => ({ script: "return true;", hostCommands: [{ key: "../a", command: "node a.mjs" }] }),
			() => ({ script: "return true;", hostCommands: [{ key: "a", command: "node\0a" }] }),
		];
		for (const resolve of invalid) {
			const registration = registerWorkflowResource({ sessionId: "invalid", definition: { name: "acme.invalid", version: 1, resolve: resolve as WorkflowResourceDefinition["resolve"] } });
			try {
				const result = resolveWorkflowResource("acme.invalid", {}, "invalid");
				assert.equal(result.ok, false);
				assert.equal("resource" in result, false);
				if (!result.ok) assert.ok(result.error.length <= 4096);
			} finally { registration.dispose(); }
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
	});

	it("shares registrations across evaluated module copies", async () => {
		const copy = await import(`../../src/workflows/workflow-resources.ts?copy=registration-test`);
		const registration = copy.registerWorkflowResource({ sessionId: "copies", definition: { name: "acme.copy", version: 1, resolve: () => ({ script: "return true;" }) } });
		try {
			assert.notEqual(copy.resolveWorkflowResource, resolveWorkflowResource);
			const resolved = resolveWorkflowResource("acme.copy", {}, "copies");
			assert.equal(resolved.ok, true);
			if (resolved.ok) assert.equal(typeof consumeWorkflowResourcePermit(resolved.resource.permit, resolved.resource.script), "object");
		} finally { registration.dispose(); }
		assert.equal(resolveWorkflowResource("acme.copy", {}, "copies").ok, false);
	});

	it("resolves and executes an extension-owned named workflow script", async () => {
		const resolved = resolveWorkflowResource("run-ci", { command: "npm test", timeoutMs: 1_000 });
		assert.equal(resolved.ok, true);
		if (!resolved.ok) return;
		assert.match(resolved.resource.script, /runs\.host\("ci"/);
		assert.deepEqual(resolved.resource.provenance, {
			kind: "workflow",
			name: "run-ci",
			version: 1,
			invocation: "named",
			expansion: "resolved",
			id: resolved.resource.provenance.id,
		});
		assert.equal(authorizeWorkflowResourceHost(resolved.resource.permit, "ci", "npm test"), "Workflow resource authority is unavailable.");
		const consumed = consumeWorkflowResourcePermit(resolved.resource.permit, resolved.resource.script);
		assert.equal(typeof consumed, "object");
		assert.equal(authorizeWorkflowResourceHost(resolved.resource.permit, "ci", "npm test"), undefined);
		const execution = await runWorkflowScript({
			script: resolved.resource.script,
			async host(key, params) {
				assert.equal(key, "ci");
				assert.equal(params.command, "npm test");
				return { key, kind: "command", ok: true, state: "passed", exitCode: 0, stdout: "ok", stderr: "", outputPath: "ci.log", durationMs: 1 };
			},
			async launch(key) { return { key, ok: true, output: "unused", artifactPaths: [] }; },
			async status(key) { return { key, ok: true, output: "unused", artifactPaths: [] }; },
		});
		assert.equal((execution.value as { ok?: boolean }).ok, true);
	});

	it("runs args.tasks in parallel through the built-in parallel workflow and rejects malformed tasks", async () => {
		const resolved = resolveWorkflowResource("parallel", { tasks: [{ agent: "reviewer", task: "Review src/api" }, { agent: "scout", task: "Map the tests" }] });
		assert.equal(resolved.ok, true);
		if (!resolved.ok) return;
		const launched: Array<{ key: string; agent: unknown; task: unknown }> = [];
		await runWorkflowScript({
			script: resolved.resource.script,
			async launch(key, input) {
				launched.push({ key, agent: input.agent, task: input.task });
				return { key, ok: true, output: `${input.agent} done`, artifactPaths: [] };
			},
			async status(key) { return { key, ok: true, output: "unused", artifactPaths: [] }; },
		});
		assert.deepEqual(launched.map(({ agent, task }) => ({ agent, task })), [{ agent: "reviewer", task: "Review src/api" }, { agent: "scout", task: "Map the tests" }]);

		assert.deepEqual(resolveWorkflowResource("parallel", {}), { ok: false, error: "workflow 'parallel' args.tasks must be a non-empty array of { agent, task } items." });
		assert.match((resolveWorkflowResource("parallel", { tasks: [{ agent: "reviewer" }] }) as { error: string }).error, /args\.tasks\[0\]\.task must be a non-empty string/);
		assert.match((resolveWorkflowResource("parallel", { tasks: [{ agent: "a", task: "b" }], concurrency: 2 }) as { error: string }).error, /unsupported fields: concurrency\. .* To cap how many run at once, pass globalConcurrencyLimit at the top level, alongside workflow and args\. No child was launched\.$/);
		assert.match((resolveWorkflowResource("parallel", { tasks: [{ agent: "a", task: "b" }], worktree: true }) as { error: string }).error, /args contain unsupported fields: worktree\. .*Set worktree on the subagent call itself to give every child the same value/);
	});

	it("gives field-specific recovery advice for rejected parallel task fields", () => {
		const errorFor = (item: Record<string, unknown>) => (resolveWorkflowResource("parallel", { tasks: [{ agent: "a", task: "b", ...item }] }) as { error: string }).error;
		assert.equal(errorFor({ output: "reviews/a.md" }), "workflow 'parallel' args.tasks[0] contains unsupported fields: output. Each tasks item accepts agent and task, plus optional cwd, model and label. For one shared output, set output on the subagent call itself: the workflow result is written there and each child gets its own file beside it. For exact or different per-child paths, use subagent_workflow with runs.all items. Do not drop output if you need durable child files. No child was launched.");
		assert.equal(errorFor({ worktree: true }), "workflow 'parallel' args.tasks[0] contains unsupported fields: worktree. Each tasks item accepts agent and task, plus optional cwd, model and label. Set worktree on the subagent call itself to give every child the same value; for different values per child, use subagent_workflow with runs.all items. No child was launched.");
		assert.equal(errorFor({ count: 2 }), "workflow 'parallel' args.tasks[0] contains unsupported fields: count. Each tasks item accepts agent and task, plus optional cwd, model and label. No child was launched.");
	});

	it("retries only the empty length stop once, preserving sibling results and both attempts", async () => {
		const model = "provider/model:max";
		const tasks = [{ agent: "a", task: "first" }, { agent: "b", task: "second", model, cwd: "/work", label: "Review" }];
		const error = 'Subagent produced no output after terminal assistant stopReason "length".';
		const detail = { error, model, usage: { turns: 1 }, acceptance: { inferredReason: ["declared read-only acceptance role"] } };
		const calls: string[] = [];
		function run(options: Record<string, unknown>, changes = {}, failAgain = false) {
			calls.length = 0;
			const resolved = resolveWorkflowResource("parallel", { tasks, ...options });
			assert.ok(resolved.ok);
			return runWorkflowScript({
				script: resolved.resource.script,
				async launch(key, input) {
					calls.push(key);
					if (key === "task-2-retry") assert.deepEqual(input, { ...tasks[1], model: "provider/model:xhigh" });
					if (key === "task-2" || failAgain && key === "task-2-retry") return {
						key, ok: false, error, output: error, artifactPaths: [], resolvedContext: "fresh" as const,
						results: [detail as SingleResult], ...changes,
					};
					return { key, ok: true, output: key, artifactPaths: [] };
				},
				async status() { throw new Error("unexpected status"); },
			});
		}
		const enabled = { retryEmptyLength: true };
		const result = await run(enabled);
		assert.deepEqual(calls, ["task-1", "task-2", "task-2-retry"]);
		assert.equal(result.children.length, 3);
		assert.deepEqual(result.value, { ok: true, children: [
			{ key: "task-1", agent: "a", ok: true, output: "task-1" },
			{ key: "task-2", agent: "b", ok: true, output: "task-2-retry" },
		] });
		await assert.rejects(run(enabled, {}, true), /tasks failed/);
		assert.equal(calls.length, 3);
		await assert.rejects(run({}), /tasks failed/);
		assert.equal(calls.length, 2);
		for (const changes of [{ output: "partial" }, { resolvedContext: "fork" }, { results: [{ ...detail, acceptance: {} }] }, { results: [{ ...detail, usage: { turns: 2 } }] }]) {
			await assert.rejects(run(enabled, changes), /tasks failed/);
			assert.equal(calls.length, 2);
		}
		assert.equal(resolveWorkflowResource("parallel", { tasks, retryEmptyLength: "false" }).ok, false);
	});

	it("passes optional per-child cwd, model and label from parallel args.tasks to each launch as data", async () => {
		const hostile = `"}); throw new Error("injected"); //`;
		const resolved = resolveWorkflowResource("parallel", { tasks: [
			{ agent: "a", task: "t", cwd: "/repo/a" },
			{ agent: "b", task: "t", model: "provider/model" },
			{ agent: "c", task: "t", cwd: hostile, model: hostile },
			{ agent: "d", task: "t", label: "Map the tests" },
		] });
		assert.equal(resolved.ok, true);
		if (!resolved.ok) return;
		const launched: Array<{ key: string; cwd: unknown; model: unknown; label: unknown }> = [];
		await runWorkflowScript({
			script: resolved.resource.script,
			async launch(key, input) {
				launched.push({ key, cwd: input.cwd, model: input.model, label: input.label });
				return { key, ok: true, output: "done", artifactPaths: [] };
			},
			async status(key) { return { key, ok: true, output: "unused", artifactPaths: [] }; },
		});
		assert.deepEqual(launched, [
			{ key: "task-1", cwd: "/repo/a", model: undefined, label: undefined },
			{ key: "task-2", cwd: undefined, model: "provider/model", label: undefined },
			{ key: "task-3", cwd: hostile, model: hostile, label: undefined },
			{ key: "task-4", cwd: undefined, model: undefined, label: "Map the tests" },
		]);

		assert.match((resolveWorkflowResource("parallel", { tasks: [{ agent: "a", task: "b", cwd: " " }] }) as { error: string }).error, /args\.tasks\[0\]\.cwd must not be empty/);
		assert.match((resolveWorkflowResource("parallel", { tasks: [{ agent: "a", task: "b", model: 1 }] }) as { error: string }).error, /args\.tasks\[0\]\.model must be a non-empty string/);
		assert.match((resolveWorkflowResource("parallel", { tasks: [{ agent: "a", task: "b", thinking: "high" }] }) as { error: string }).error, /unsupported fields: thinking\. Each tasks item accepts agent and task, plus optional cwd, model and label/);
	});

	it("does not authorize raw equivalent scripts or unconsumed/forged permits", () => {
		const forged = { __workflowResourcePermit: Symbol("forged") } as never;
		assert.equal(authorizeWorkflowResourceHost(forged, "ci", "npm test"), "Workflow resource authority is unavailable.");
		const raw = `return await runs.host("ci", { kind: "command", command: "npm test", timeoutMs: 1000 });`;
		const resolved = resolveWorkflowResource("run-ci", { command: "npm test", timeoutMs: 1_000 });
		assert.equal(resolved.ok, true);
		if (!resolved.ok) return;
		assert.equal(authorizeWorkflowResourceHost(resolved.resource.permit, "ci", "npm test"), "Workflow resource authority is unavailable.");
		assert.notEqual(raw, resolved.resource.script);
	});

	it("rejects missing metadata, mismatched scripts, and unauthorized host combinations", () => {
		const resolved = resolveWorkflowResource("run-ci", { command: "npm test" });
		assert.equal(resolved.ok, true);
		if (!resolved.ok) return;
		assert.equal(consumeWorkflowResourcePermit(resolved.resource.permit, `${resolved.resource.script}\n`), "Workflow resource permit does not match the resolved workflow script.");
		assert.equal(authorizeWorkflowResourceHost(resolved.resource.permit, "shell", "npm test"), "Workflow resource authority is unavailable.");
		const consumed = consumeWorkflowResourcePermit(resolved.resource.permit, resolved.resource.script);
		assert.equal(typeof consumed, "object");
		assert.match(authorizeWorkflowResourceHost(resolved.resource.permit, "shell", "npm test") ?? "", /not allowed/);
		assert.match(authorizeWorkflowResourceHost(resolved.resource.permit, "ci", "git status") ?? "", /not allowed/);
		assert.match(authorizeWorkflowResourceHost(resolved.resource.permit, "ci", "npm test") ?? "", /^$/);

		const review = resolveWorkflowResource("review", { task: "Review" });
		assert.equal(review.ok, true);
		if (!review.ok) return;
		const reviewConsumed = consumeWorkflowResourcePermit(review.resource.permit, review.resource.script);
		assert.equal(typeof reviewConsumed, "object");
		assert.match(authorizeWorkflowResourceHost(review.resource.permit, "ci", "npm test") ?? "", /not allowed/);
	});

	it("validates resource names and bounded arguments before creating permits", () => {
		for (const [name, args] of [
			["unknown", {}],
			["run ci", {}],
			["run-ci", { command: "rm -rf /" }],
			["run-ci", { timeoutMs: 0 }],
			["run-ci", { extra: true }],
			["review", { task: "" }],
			["review", { task: "Review", extra: true }],
			["review", { task: "x".repeat(16 * 1024 + 1) }],
		] as const) {
			const result = resolveWorkflowResource(name, args);
			assert.equal(result.ok, false, `${name}: ${JSON.stringify(args)}`);
		}
	});

	it("rejects argument validation failures even when the error message is empty", () => {
		const registration = registerWorkflowResource({ sessionId: "invalid-args", definition: {
			name: "check-args", version: 1, resolve: () => assert.fail("invalid args reached the resolver"),
		} });
		try {
			assert.deepEqual(resolveWorkflowResource("check-args", { get task() { throw new Error(""); } }, "invalid-args"), { ok: false, error: "" });
		} finally { registration.dispose(); }
	});

	it("reports unauthorized raw host execution through the workflow primitive when no host is supplied", async () => {
		await assert.rejects(
			runWorkflowScript({
				script: `return await runs.host("ci", { kind: "command", command: "npm test", timeoutMs: 1000 });`,
				async launch(key) { return { key, ok: true, output: "unused", artifactPaths: [] }; },
				async status(key) { return { key, ok: true, output: "unused", artifactPaths: [] }; },
			}),
			(error: unknown) => error instanceof WorkflowScriptError && /runs\.host is unavailable/.test(error.message),
		);
	});
});
