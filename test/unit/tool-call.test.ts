import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FILL_IN, toolCall } from "../../src/shared/tool-call.ts";
import { waitCall, waitForRunText } from "../../src/shared/wait-call.ts";

describe("tool call text", () => {
	it("writes every call in one shape, leaving out unset fields", () => {
		assert.equal(toolCall("subagent_status", { id: "a1b2c3d4" }), 'subagent_status({id:"a1b2c3d4"})');
		assert.equal(toolCall("subagent_status"), "subagent_status({})");
		assert.equal(toolCall("subagent_steer", { id: "r-1", message: 'say "hi"', index: undefined, mode: "follow_up" }), 'subagent_steer({id:"r-1", message:"say \\"hi\\"", mode:"follow_up"})');
		assert.equal(toolCall("subagent_stop", { ids: ["r-1"], interrupt: true }), 'subagent_stop({ids:["r-1"], interrupt:true})');
		assert.equal(toolCall("subagent_resume", { id: "r-1", message: FILL_IN, index: 0 }), 'subagent_resume({id:"r-1", message, index:0})');
	});

	it("names subagent_wait for every wait", () => {
		assert.equal(waitCall(), "subagent_wait({})");
		assert.equal(waitCall({ id: "r-1", nonBlocking: true }), 'subagent_wait({id:"r-1", nonBlocking:true})');
		assert.equal(waitForRunText("r-1"), 'wait with subagent_wait({id:"r-1"})');
	});
});
