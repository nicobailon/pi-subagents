import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CHILD_LAUNCH_FACT, coreFronts, launchFacts, waitFront } from "../../src/extension/core-tools.ts";
import type { Details } from "../../src/shared/types.ts";

const reply = (details: Partial<Details>, isError = false) => ({ content: [{ type: "text" as const, text: "ok" }], ...(isError ? { isError: true } : {}), details: { mode: "single", results: [], ...details } as Details });

describe("launch reply facts", () => {
	it("name how to continue a finished or paused foreground run", () => {
		assert.deepEqual(launchFacts({ agent: "scout", task: "t" }, reply({ runId: "1234567890ab", results: [{ agent: "scout" } as never] }), {}), ['Run 12345678 is done. To continue it: subagent_resume({id:"12345678", message})']);
		assert.deepEqual(launchFacts({ agent: "scout", task: "t" }, reply({ runId: "1234567890ab", results: [{ agent: "scout", interrupted: true } as never] }), {}), ['Run 12345678 is paused. To continue it: subagent_resume({id:"12345678", message})']);
	});

	it("tell a fanout child that its background launch does not wake it", () => {
		assert.deepEqual(launchFacts({ agent: "scout", task: "t" }, reply({ asyncId: "abcdef12-run" }), { child: true }), [CHILD_LAUNCH_FACT]);
		assert.equal(CHILD_LAUNCH_FACT, "Its result does not wake you: collect it with subagent_wait before you finish.");
		assert.deepEqual(launchFacts({ agent: "scout", task: "t" }, reply({ asyncId: "abcdef12-run" }), {}), [], "a parent's background launch needs no fact: its result wakes the parent");
	});

	it("list a fork's size, other live runs in the folder and a capped writer, and nothing for errors or management calls", () => {
		const facts = launchFacts({ agent: "worker", task: "t" }, reply({ asyncId: "abcdef12-run" }), {
			fork: { sessionBytes: 2048, folder: "/sessions/forks" },
			liveRunsInCwd: { cwd: "/repo", runs: [{ label: "worker", id: "aaaa1111" }] },
			cappedWriter: "worker",
		});
		assert.match(facts[0]!, /^Fork: the child got a copy of this session \(2\.0 KB\) under \/sessions\/forks\./);
		assert.equal(facts[1], "⚠ Also running from /repo: worker aaaa1111.");
		assert.match(facts[2]!, /^⚠ worker is a writer \(acceptanceRole: writer\) with a toolBudget/);
		assert.equal(facts.some((fact) => /One writer per folder/.test(fact)), false, "the rule lives in worktree's description now");
		assert.deepEqual(launchFacts({ agent: "worker", task: "t" }, reply({}, true), { child: true }), []);
		assert.deepEqual(launchFacts({ action: "status" }, reply({}), { child: true }), []);
	});
});

describe("core tool definitions", () => {
	it("are the same for parent and children: children that cannot launch get the same subagent_wait", () => {
		const parent = coreFronts();
		assert.deepEqual(parent.map((front) => front.name), ["subagent", "subagent_agents", "subagent_status", "subagent_steer", "subagent_resume", "subagent_stop", "subagent_wait", "subagent_reply", "subagent_workflow"]);
		assert.equal(parent.find((front) => front.name === "subagent_wait"), waitFront());
		assert.equal(JSON.stringify(coreFronts().map(({ name, description, parameters }) => ({ name, description, parameters }))), JSON.stringify(parent.map(({ name, description, parameters }) => ({ name, description, parameters }))));
	});
});
