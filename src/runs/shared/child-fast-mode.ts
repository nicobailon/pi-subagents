import type { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../../extension/config.ts";
import type { FastServiceTier, LiveFastControl } from "../../shared/types.ts";
import { fastModeUnsupportedError, isFastModeAdapter } from "./child-tool-plan.ts";

export function installChildFastMode(
	session: Pick<AgentSession, "agent" | "model">,
	modelRuntime: Pick<ModelRuntime, "getRegisteredNativeProvider" | "getRegisteredProviderConfig">,
	initial: boolean | undefined,
): LiveFastControl | undefined {
	const { agent } = session;
	const configuredTier = () => loadConfig({ strict: true }).fastServiceTier ?? "priority";
	let serviceTier: FastServiceTier | undefined = initial ? configuredTier() : undefined;
	const unsupported = (reason: string) => fastModeUnsupportedError(reason, serviceTier);
	function adapterIssue(model: AgentSession["model"]): string | undefined {
		if (!model) return "no resolved model adapter";
		const { api, provider, id } = model;
		if (!isFastModeAdapter(api)) return `'${provider}/${id}' uses '${api}'`;
		const config = modelRuntime.getRegisteredProviderConfig(provider);
		if (modelRuntime.getRegisteredNativeProvider(provider) || (config?.streamSimple && config.api === api)) {
			return `'${provider}/${id}' uses an unverified custom stream for '${api}'`;
		}
		return undefined;
	}
	const issue = adapterIssue(session.model);
	if (issue) {
		if (initial) throw unsupported(issue);
		return undefined;
	}

	// Pi snapshots these callbacks at prompt start. Install them once and read the
	// current choice for each request, including turns after a tool call.
	let fast = initial;
	let overridden = false;
	const prepareRequest = agent.prepareRequest;
	agent.prepareRequest = async (request, signal) => {
		const prepared = await prepareRequest?.call(agent, request, signal);
		if (fast) {
			const reason = adapterIssue(prepared?.model ?? request.model);
			if (reason) throw unsupported(reason);
		}
		return prepared ?? undefined;
	};
	const onPayload = agent.onPayload;
	agent.onPayload = async (payload, model) => {
		const enabled = fast;
		if (enabled === undefined) return onPayload?.call(agent, payload, model);
		const reason = adapterIssue(model);
		if (reason) {
			if (enabled) throw unsupported(reason);
			return onPayload?.call(agent, payload, model);
		}
		const tier = enabled ? serviceTier : "default";
		const respectExisting = enabled && !overridden;
		const next = await onPayload?.call(agent, payload, model);
		const body = next === undefined ? payload : next;
		if (!body || typeof body !== "object" || Array.isArray(body)) throw unsupported("the adapter did not produce an object payload");
		if (respectExisting && Object.hasOwn(body, "service_tier") && (body as { service_tier?: unknown }).service_tier !== undefined) return body;
		return { ...body, service_tier: tier };
	};
	return {
		get fast() { return fast; },
		setFast(enabled) {
			const reason = adapterIssue(session.model);
			if (reason) throw unsupported(reason);
			if (enabled) serviceTier ??= configuredTier();
			fast = enabled;
			overridden = true;
		},
	};
}
