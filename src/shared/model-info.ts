import type { ModelCost } from "@earendil-works/pi-ai";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

export interface ModelInfo {
	provider: string;
	id: string;
	fullId: string;
	api?: string;
	reasoning?: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	/** Context window in tokens, when the host model registry reports one. */
	contextWindow?: number;
	/** Maximum output tokens, when the host model registry reports one. */
	maxTokens?: number;
	/** Input modalities reported by the registry, e.g. ["text", "image"]. */
	input?: string[];
	/** Per-token pricing from the registry (USD per 1M tokens). */
	cost?: ModelCost;
}

interface RegistryModelLike {
	provider: string;
	id: string;
	api?: string;
	reasoning?: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	contextWindow?: number;
	maxTokens?: number;
	input?: string[];
	cost?: ModelCost;
}

export function toModelInfo(model: RegistryModelLike): ModelInfo {
	return {
		provider: model.provider,
		id: model.id,
		fullId: `${model.provider}/${model.id}`,
		api: model.api,
		reasoning: model.reasoning,
		thinkingLevelMap: model.thinkingLevelMap,
		...(typeof model.contextWindow === "number" && Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
		...(typeof model.maxTokens === "number" && Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}),
		...(Array.isArray(model.input) && model.input.length > 0 ? { input: [...model.input] } : {}),
		...(model.cost && Number.isFinite(model.cost.input) && Number.isFinite(model.cost.output)
			? { cost: { ...model.cost, ...(model.cost.tiers ? { tiers: model.cost.tiers.map((tier) => ({ ...tier })) } : {}) } }
			: {}),
	};
}

/** Resolve the effective thinking level from a model string (which may contain a known suffix like `:high`)
 * and an explicit thinking config value. Returns `undefined` when no thinking is applicable
 * (e.g. no model was specified, or the model has no suffix and no config was provided). */
export function resolveEffectiveThinking(model: string | undefined, configThinking: string | false | undefined): string | undefined {
	if (!model) return undefined;
	const { thinkingSuffix } = splitKnownThinkingSuffix(model);
	if (thinkingSuffix) return thinkingSuffix.slice(1);
	return THINKING_LEVELS.find((level) => level === configThinking);
}

/** The recorded thinking level of one child: the first known level among the places it is recorded. */
export function childThinkingLevel(...sources: Array<{ thinking?: string } | undefined>): ThinkingLevel | undefined {
	for (const source of sources) {
		const level = THINKING_LEVELS.find((candidate) => candidate === source?.thinking);
		if (level) return level;
	}
	return undefined;
}

export function splitKnownThinkingSuffix(model: string): { baseModel: string; thinkingSuffix: string } {
	const colonIdx = model.lastIndexOf(":");
	if (colonIdx === -1) return { baseModel: model, thinkingSuffix: "" };
	const suffix = THINKING_LEVELS.find((level) => level === model.substring(colonIdx + 1));
	if (!suffix) return { baseModel: model, thinkingSuffix: "" };
	return {
		baseModel: model.substring(0, colonIdx),
		thinkingSuffix: `:${suffix}`,
	};
}

/**
 * Combine an observed model id with the provider that served it into `provider/id`.
 * When the registry is available a known id resolves to its canonical `fullId`, so a
 * provider-local id that repeats its provider (OpenRouter's `openrouter/auto-beta`,
 * full id `openrouter/openrouter/auto-beta`) keeps that full form. Without the
 * registry, an id already qualified for this provider is returned unchanged.
 */
export function qualifyModelWithProvider(
	model: string | undefined,
	provider: string | undefined,
	availableModels?: ReadonlyArray<Pick<ModelInfo, "provider" | "id" | "fullId">>,
): string | undefined {
	if (!model) return undefined;
	if (!provider) return model;
	const exactFullId = availableModels?.find((entry) => entry.provider === provider && entry.fullId === model);
	if (exactFullId) return exactFullId.fullId;
	const idMatch = availableModels?.find((entry) => entry.provider === provider && entry.id === model);
	if (idMatch) return idMatch.fullId;
	if (model.startsWith(`${provider}/`)) return model;
	return `${provider}/${model}`;
}

export function findModelInfo(model: string | undefined, availableModels: ModelInfo[] | undefined, preferredProvider?: string): ModelInfo | undefined {
	if (!model || !availableModels || availableModels.length === 0) return undefined;
	const { baseModel } = splitKnownThinkingSuffix(model);
	const exact = availableModels.find((entry) => entry.fullId === baseModel);
	if (exact) return exact;

	const matches = availableModels.filter((entry) => entry.id === baseModel);
	if (preferredProvider) {
		const preferred = matches.find((entry) => entry.provider === preferredProvider);
		if (preferred) return preferred;
	}
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Minimal model identity from a `provider/id[:thinking]` reference. Registry-less
 * contexts (the detached runner) derive the provider this way so they apply the
 * same launch rules as the parent; returns undefined when the reference has no
 * provider prefix (a bare id is ambiguous and maps to no provider).
 */
export function modelInfoFromModelReference(model: string | undefined): Pick<ModelInfo, "provider" | "id" | "fullId"> | undefined {
	if (!model) return undefined;
	const { baseModel } = splitKnownThinkingSuffix(model);
	const slash = baseModel.indexOf("/");
	if (slash <= 0 || slash === baseModel.length - 1) return undefined;
	const provider = baseModel.slice(0, slash);
	const id = baseModel.slice(slash + 1);
	return { provider, id, fullId: `${provider}/${id}` };
}

export function getSupportedThinkingLevels(model: ModelInfo | undefined): ThinkingLevel[] {
	if (!model) return THINKING_LEVELS.filter((level) => level !== "max");
	if (model.reasoning === false) return ["off"];

	if (!model.thinkingLevelMap) return THINKING_LEVELS.filter((level) => level !== "max");

	const levels = THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
	return levels;
}
