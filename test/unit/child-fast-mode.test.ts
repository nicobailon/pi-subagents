import assert from "node:assert/strict";
import { it } from "node:test";
import type { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { installChildFastMode, installChildFastOptOut } from "../../src/runs/shared/child-fast-mode.ts";

const responses = { api: "openai-responses", provider: "fixture", id: "new-model" } as NonNullable<AgentSession["model"]>;
const completions = { ...responses, api: "openai-completions" } as const;
const runtime = { getRegisteredNativeProvider: () => undefined, getRegisteredProviderConfig: () => undefined };

type RequestHooks = Pick<AgentSession["agent"], "onPayload" | "prepareRequest">;
function sessionWith(hooks: RequestHooks, model: AgentSession["model"] = responses): Pick<AgentSession, "model" | "agent"> {
	return { model, agent: hooks as AgentSession["agent"] };
}

it("adds Priority after existing payload transforms, preserving explicit tiers and the original body", async () => {
	const session = sessionWith({ onPayload: async (body) => ({ ...(body as object), extra: true }) });
	installChildFastMode(session, runtime);
	const body = { model: "new-model" };
	assert.deepEqual(await session.agent.onPayload!(body, responses), { ...body, extra: true, service_tier: "priority" });
	assert.deepEqual(body, { model: "new-model" });
	assert.deepEqual(await session.agent.onPayload!({ ...body, service_tier: "flex" }, responses), { ...body, extra: true, service_tier: "flex" });
	await assert.rejects(() => Promise.resolve(session.agent.onPayload!(body, completions)), /openai-completions.*fast: false/);
});

it("rejects bad payloads instead of silently omitting the requested tier", async () => {
	const session = sessionWith({ onPayload: () => "not a request body" });
	installChildFastMode(session, runtime);
	await assert.rejects(() => Promise.resolve(session.agent.onPayload!({}, responses)), /did not produce an object payload.*fast: false/);
});

it("rejects unverified selections and custom streams even if the API id looks compatible", () => {
	const customRuntime: typeof runtime | Pick<ModelRuntime, "getRegisteredNativeProvider" | "getRegisteredProviderConfig"> = {
		...runtime, getRegisteredProviderConfig: () => ({ api: "openai-responses", streamSimple() { throw new Error("must not dispatch"); } }),
	};
	assert.throws(() => installChildFastMode(sessionWith({}, { ...responses, api: "pi-virtual" }), runtime), /pi-virtual.*fast: false/);
	assert.throws(() => installChildFastMode(sessionWith({}), customRuntime), /unverified custom stream.*fast: false/);
});

it("checks the prepared request model before dispatch even if the original selection was compatible", async () => {
	const session = sessionWith({ prepareRequest: async () => ({ model: completions }) });
	installChildFastMode(session, runtime);
	await assert.rejects(() => Promise.resolve(session.agent.prepareRequest!({
		model: responses, context: { messages: [], systemPrompt: "", tools: [] }, thinkingLevel: "off",
	}, new AbortController().signal)), /openai-completions.*fast: false/);
});

it("explicit fast: false strips a Fast tier added by an earlier payload hook on Fast-capable adapters only", async () => {
	const tiered = (tier: string) => async (body: unknown) => ({ ...(body as object), service_tier: tier });
	for (const tier of ["priority", "ultrafast"]) {
		const session = sessionWith({ onPayload: tiered(tier) });
		installChildFastOptOut(session);
		assert.deepEqual(await session.agent.onPayload!({ model: "new-model" }, responses), { model: "new-model" });
		assert.deepEqual(await session.agent.onPayload!({ model: "new-model" }, { ...responses, api: "openai-codex-responses" }), { model: "new-model" });
		assert.deepEqual(await session.agent.onPayload!({ model: "new-model" }, completions), { model: "new-model", service_tier: tier });
	}
	const flex = sessionWith({ onPayload: tiered("flex") });
	installChildFastOptOut(flex);
	assert.deepEqual(await flex.agent.onPayload!({ model: "new-model" }, responses), { model: "new-model", service_tier: "flex" });
	const untouched = sessionWith({});
	installChildFastOptOut(untouched);
	assert.equal(await untouched.agent.onPayload!({ model: "new-model", service_tier: "priority" }, completions), undefined);
	assert.deepEqual(await untouched.agent.onPayload!({ model: "new-model", service_tier: "priority" }, responses), { model: "new-model" });
});
