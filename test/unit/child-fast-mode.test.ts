import assert from "node:assert/strict";
import { it } from "node:test";
import type { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { installChildFastMode } from "../../src/runs/shared/child-fast-mode.ts";

const responses = { api: "openai-responses", provider: "fixture", id: "new-model" } as NonNullable<AgentSession["model"]>;
const completions = { ...responses, api: "openai-completions" } as const;
const runtime = { getRegisteredNativeProvider: () => undefined, getRegisteredProviderConfig: () => undefined };

type RequestHooks = Pick<AgentSession["agent"], "onPayload" | "prepareRequest">;
function sessionWith(hooks: RequestHooks, model: AgentSession["model"] = responses): Pick<AgentSession, "model" | "agent"> {
	return { model, agent: hooks as AgentSession["agent"] };
}

it("adds Priority after existing payload transforms, preserving explicit tiers and the original body", async () => {
	const session = sessionWith({ onPayload: async (body) => ({ ...(body as object), extra: true }) });
	installChildFastMode(session, runtime, true);
	const body = { model: "new-model" };
	assert.deepEqual(await session.agent.onPayload!(body, responses), { ...body, extra: true, service_tier: "priority" });
	assert.deepEqual(body, { model: "new-model" });
	assert.deepEqual(await session.agent.onPayload!({ ...body, service_tier: "flex" }, responses), { ...body, extra: true, service_tier: "flex" });
	await assert.rejects(() => Promise.resolve(session.agent.onPayload!(body, completions)), /openai-completions.*fast: false/);
});

it("leaves unspecified tiers alone and applies live choices after other hooks, isolated per child", async () => {
	const hooks = () => sessionWith({ onPayload: async (body) => ({ ...(body as object), service_tier: "ultrafast" }) });
	const a = hooks();
	const b = hooks();
	const control = installChildFastMode(a, runtime, undefined)!;
	installChildFastMode(b, runtime, false);
	const request = a.agent.onPayload!;
	assert.equal(control.fast, undefined);
	const pending = request({}, responses);
	control.setFast(false);
	assert.deepEqual(await pending, { service_tier: "ultrafast" });
	for (const fast of [false, true, false]) {
		control.setFast(fast);
		assert.equal(control.fast, fast);
		assert.deepEqual(await request({}, responses), { service_tier: fast ? "priority" : "default" });
		assert.deepEqual(await b.agent.onPayload!({}, responses), { service_tier: "default" });
	}
});

it("rejects bad payloads instead of silently omitting the requested tier", async () => {
	const session = sessionWith({ onPayload: () => "not a request body" });
	installChildFastMode(session, runtime, true);
	await assert.rejects(() => Promise.resolve(session.agent.onPayload!({}, responses)), /did not produce an object payload.*fast: false/);
});

it("rejects unverified selections and custom streams even if the API id looks compatible", () => {
	const customRuntime: typeof runtime | Pick<ModelRuntime, "getRegisteredNativeProvider" | "getRegisteredProviderConfig"> = {
		...runtime, getRegisteredProviderConfig: () => ({ api: "openai-responses", streamSimple() { throw new Error("must not dispatch"); } }),
	};
	assert.throws(() => installChildFastMode(sessionWith({}, { ...responses, api: "pi-virtual" }), runtime, true), /pi-virtual.*fast: false/);
	assert.throws(() => installChildFastMode(sessionWith({}), customRuntime, true), /unverified custom stream.*fast: false/);
	assert.equal(installChildFastMode(sessionWith({}), customRuntime, false), undefined);
	assert.equal(installChildFastMode(sessionWith({}, completions), runtime, undefined), undefined);
});

it("checks the prepared request model before dispatch even if the original selection was compatible", async () => {
	const session = sessionWith({ prepareRequest: async () => ({ model: completions }) });
	installChildFastMode(session, runtime, true);
	await assert.rejects(() => Promise.resolve(session.agent.prepareRequest!({
		model: responses, context: { messages: [], systemPrompt: "", tools: [] }, thinkingLevel: "off",
	}, new AbortController().signal)), /openai-completions.*fast: false/);
});
