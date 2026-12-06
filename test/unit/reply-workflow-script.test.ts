import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readReplyWorkflowScript } from "../../src/extension/reply-workflow-script.ts";

const call = (id: string, args: Record<string, unknown> = {}, name = "subagent_workflow") => ({ type: "toolCall", id, name, arguments: args });
const guided = (id: string, args: Record<string, unknown>) => call(id, args, "subagent");
const branch = (...content: unknown[]) => ({ getBranch: () => [{ type: "message", message: { role: "assistant", content } }] }) as never;

describe("reply workflow block", () => {
	it("returns the one tagged block from the reply that issued the call, exactly as written", () => {
		const script = "const note = `\n```js\n`;\n  return runs.run('main', { agent: 'worker' });";
		// The first fence only quotes the tag, so it is skipped; the tagged fence may use javascript and trailing spaces.
		const text = ["Plan:", "```md", "```js workflow", "```", "```javascript workflow  ", script, "```", "Done."].join("\n");
		assert.deepEqual(readReplyWorkflowScript(branch({ type: "text", text }, call("call-1")), "call-1"), { script });
	});

	it("runs a lone plain js block, and prefers the tagged block when the reply also has plain js examples", () => {
		assert.deepEqual(readReplyWorkflowScript(branch({ type: "text", text: "```js\nreturn 1;\n```" }, call("call-1")), "call-1"), { script: "return 1;" });
		const text = "```js\nexample();\n```\n```js workflow\nreturn 2;\n```";
		assert.deepEqual(readReplyWorkflowScript(branch({ type: "text", text }, call("call-1")), "call-1"), { script: "return 2;" });
	});

	it("allows one call without a script source per reply: subagent_workflow and schedule create both count, a call with script, file or name does not", () => {
		const block = { type: "text", text: "```js workflow\nreturn 1;\n```" };
		for (const sibling of [call("call-2", { script: "return 2;" }), call("call-2", { file: "flow.js" }), call("call-2", { name: "review" }), call("call-2", { op: "create", file: "flow.js", every: "1h" }, "subagent_schedule"), call("call-2", { op: "list" }, "subagent_schedule")]) {
			assert.deepEqual(readReplyWorkflowScript(branch(block, call("call-1"), sibling), "call-1"), { script: "return 1;" }, JSON.stringify(sibling));
		}
		for (const sibling of [call("call-2"), call("call-2", { validate: true }), call("call-2", { op: "create", name: "nightly", every: "1h" }, "subagent_schedule"), guided("call-2", { workflow: true })]) {
			const result = readReplyWorkflowScript(branch(block, call("call-1"), sibling), "call-1");
			assert.ok("error" in result && result.error === "This reply has 2 calls that run its ```js workflow block; a reply can carry only one. Pass the other scripts as script or file.", JSON.stringify(result));
		}
	});

	it("does not count a sibling subagent call that passes options.script alongside workflow: true (#3320)", () => {
		const manager = branch({ type: "text", text: "```js workflow\nreturn 1;\n```" }, guided("call-1", { workflow: true }), guided("call-2", { workflow: true, options: { script: "return 2;" } }));
		assert.deepEqual(readReplyWorkflowScript(manager, "call-1"), { script: "return 1;" });
		// options.script: "null" is an unset placeholder, so that sibling reads the reply block too.
		const placeholder = readReplyWorkflowScript(branch({ type: "text", text: "```js workflow\nreturn 1;\n```" }, guided("call-1", { workflow: true }), guided("call-2", { workflow: true, options: { script: "null" } })), "call-1");
		assert.ok("error" in placeholder && /2 calls that run its ```js workflow block; a reply can carry only one/.test(placeholder.error), JSON.stringify(placeholder));
	});

	it("counts a workflow: true call whose fields arrive inside args toward the one-block limit", () => {
		const result = readReplyWorkflowScript(branch({ type: "text", text: "```js workflow\nreturn 1;\n```" }, guided("call-1", { workflow: true }), guided("call-2", { args: { workflow: true } })), "call-1");
		assert.ok("error" in result && /2 calls that run its ```js workflow block; a reply can carry only one/.test(result.error), JSON.stringify(result));
	});

	it("fails instead of guessing when the block or its owning call is ambiguous or missing", () => {
		const block = "```js workflow\nreturn 1;\n```";
		for (const [manager, pattern] of [
			[branch({ type: "text", text: "no block" }, call("call-1")), /^A call without script or file needs one fenced block .*exact line "```js workflow".*found 0\. If the block is in your reply: .*pass the script's source as a tool argument, script: "\.\.\.", with the call's other fields unchanged\.$/],
			[branch({ type: "thinking", thinking: "```js workflow\nreturn 1;\n```" }, call("call-1")), /no text in the session, so no ```js workflow block reached it\. .*script: "\.\.\."/],
			[branch({ type: "text", text: "```js\na();\n```\n```js\nb();\n```" }, call("call-1")), /found 0\. This reply has 2 untagged js blocks/],
			[branch({ type: "text", text: `${block}\n${block}` }, call("call-1")), /found 2/],
			[branch({ type: "text", text: "```js workflow\nreturn 1;" }, call("call-1")), /not closed/],
			[branch({ type: "text", text: block }, call("call-1"), call("call-2")), /2 calls that run its ```js workflow block/],
			[branch({ type: "text", text: block }, call("other-call")), /only works from a model subagent tool call/],
		] as const) {
			const result = readReplyWorkflowScript(manager, "call-1");
			assert.ok("error" in result && pattern.test(result.error), JSON.stringify(result));
			assert.doesNotMatch(result.error, /options: \{ script|in place of workflow: true/, "texts name the subagent_workflow field");
		}
	});

	it("names an earlier message of the turn that holds the block, without running it", () => {
		const message = (role: string, ...content: unknown[]) => ({ type: "message", message: { role, content } });
		const turn = { getBranch: () => [
			message("user", { type: "text", text: "go" }),
			message("assistant", { type: "text", text: "```js workflow\nreturn 1;\n```" }, { type: "toolCall", id: "write-1", name: "write", arguments: {} }),
			message("toolResult", { type: "text", text: "ok" }),
			message("assistant", call("call-1")),
		] } as never;
		const result = readReplyWorkflowScript(turn, "call-1");
		assert.ok("error" in result && /A ```js block is in an earlier message of this turn, but a call without script or file reads only the message that issues it\. Pass that script's source as script: "\.\.\."/.test(result.error), JSON.stringify(result));
	});
});
