import type { Usage as PiUsage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionMessageEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { splitKnownThinkingSuffix } from "../../shared/model-info.ts";
import type { ModelUsageAttribution, Usage } from "../../shared/types.ts";
import { toAgentToolUsage } from "../../shared/utils.ts";

/** Usage-entry kind Pi uses for extension-recorded, model-attributed usage. */
export const SUBAGENT_USAGE_KIND = "subagent";
/** Custom session entry that records how much of a child result was already accounted. */
export const SUBAGENT_USAGE_ACCOUNTING_ENTRY = "pi-subagents.usage-accounting";
const MARKER_PREFIX = "pi-subagents:usage";
const EPSILON = 1e-9;

/** Pi 1.10 added these optional fields to Usage; the repo's dev dependency may be older. */
type PiUsageWithSplits = PiUsage & {
	cacheWrite1h?: number;
	reasoning?: number;
	imageOutput?: number;
	cost: PiUsage["cost"] & { totalFromProvider?: boolean };
};

/** Structural subset of Pi 1.10's ExtensionAPI usage surface (absent from the older dev dependency). */
export type UsageAppendApi = {
	appendUsage(record: { kind: string; provider: string; model: string; usage: PiUsage; note?: string }): void;
};
export type UsageAccountingApi = UsageAppendApi & {
	appendEntry?<T = unknown>(customType: string, data?: T): void;
};

export function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
}

export function emptyPiUsage(): PiUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function usageHasValue(usage: Usage): boolean {
	return usage.input !== 0 || usage.output !== 0 || usage.cacheRead !== 0 || usage.cacheWrite !== 0 || usage.cost !== 0 || usage.turns !== 0;
}

function addUsage(a: Usage, b: Usage): Usage {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		cost: roundAccounting(a.cost + b.cost),
		turns: a.turns + b.turns,
	};
}

function subtractUsage(a: Usage, b: Usage): Usage {
	return {
		input: a.input - b.input,
		output: a.output - b.output,
		cacheRead: a.cacheRead - b.cacheRead,
		cacheWrite: a.cacheWrite - b.cacheWrite,
		cost: roundAccounting(a.cost - b.cost),
		turns: a.turns - b.turns,
	};
}

function nonNegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Keep floating-point cost subtraction/addition free of binary noise without changing token counts. */
function roundAccounting(value: number): number {
	return Math.round(value * 1_000_000_000_000) / 1_000_000_000_000;
}

function normalizePiUsage(value: unknown): PiUsage | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const input = nonNegative(raw.input) ?? nonNegative(raw.inputTokens);
	const output = nonNegative(raw.output) ?? nonNegative(raw.outputTokens);
	const cacheRead = nonNegative(raw.cacheRead) ?? nonNegative(raw.cacheReadTokens);
	const cacheWrite = nonNegative(raw.cacheWrite) ?? nonNegative(raw.cacheWriteTokens);
	if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return undefined;
	const rawCost = raw.cost;
	const costRecord = rawCost && typeof rawCost === "object" && !Array.isArray(rawCost)
		? rawCost as Record<string, unknown>
		: undefined;
	const cost = {
		input: nonNegative(costRecord?.input) ?? 0,
		output: nonNegative(costRecord?.output) ?? 0,
		cacheRead: nonNegative(costRecord?.cacheRead) ?? 0,
		cacheWrite: nonNegative(costRecord?.cacheWrite) ?? 0,
		total: nonNegative(costRecord?.total) ?? nonNegative(rawCost) ?? 0,
		...(typeof costRecord?.totalFromProvider === "boolean" ? { totalFromProvider: costRecord.totalFromProvider } : {}),
	};
	const usage: PiUsageWithSplits = {
		input: input ?? 0,
		output: output ?? 0,
		cacheRead: cacheRead ?? 0,
		cacheWrite: cacheWrite ?? 0,
		totalTokens: nonNegative(raw.totalTokens) ?? (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0),
		cost,
	};
	const cacheWrite1h = nonNegative(raw.cacheWrite1h);
	const reasoning = nonNegative(raw.reasoning);
	const imageOutput = nonNegative(raw.imageOutput);
	if (cacheWrite1h !== undefined) usage.cacheWrite1h = cacheWrite1h;
	if (reasoning !== undefined) usage.reasoning = reasoning;
	if (imageOutput !== undefined) usage.imageOutput = imageOutput;
	return usage;
}

function sumPiUsages(usages: readonly PiUsage[]): PiUsage {
	const total = emptyPiUsage() as PiUsageWithSplits;
	if (usages.length === 0) return total;
	let cacheWrite1h = 0;
	let reasoning = 0;
	let imageOutput = 0;
	let hasCacheWrite1h = true;
	let hasReasoning = true;
	let hasImageOutput = true;
	let sawProviderFlag = false;
	let allProviderReported = true;
	for (const usage of usages) {
		const extended = usage as PiUsageWithSplits;
		total.input += extended.input;
		total.output += extended.output;
		total.cacheRead += extended.cacheRead;
		total.cacheWrite += extended.cacheWrite;
		total.totalTokens += extended.totalTokens;
		total.cost.input += extended.cost.input;
		total.cost.output += extended.cost.output;
		total.cost.cacheRead += extended.cost.cacheRead;
		total.cost.cacheWrite += extended.cost.cacheWrite;
		total.cost.total += extended.cost.total;
		if (extended.cacheWrite1h === undefined) hasCacheWrite1h = false;
		else cacheWrite1h += extended.cacheWrite1h;
		if (extended.reasoning === undefined) hasReasoning = false;
		else reasoning += extended.reasoning;
		if (extended.imageOutput === undefined) hasImageOutput = false;
		else imageOutput += extended.imageOutput;
		if (extended.cost.totalFromProvider !== undefined) sawProviderFlag = true;
		if (extended.cost.totalFromProvider !== true) allProviderReported = false;
	}
	if (hasCacheWrite1h) total.cacheWrite1h = cacheWrite1h;
	if (hasReasoning) total.reasoning = reasoning;
	if (hasImageOutput) total.imageOutput = imageOutput;
	if (sawProviderFlag) total.cost.totalFromProvider = allProviderReported;
	total.cost.input = roundAccounting(total.cost.input);
	total.cost.output = roundAccounting(total.cost.output);
	total.cost.cacheRead = roundAccounting(total.cost.cacheRead);
	total.cost.cacheWrite = roundAccounting(total.cost.cacheWrite);
	total.cost.total = roundAccounting(total.cost.total);
	return total;
}

function piUsageToReduced(usage: PiUsage): Usage {
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		cost: usage.cost.total,
		turns: 0,
	};
}

function attributionKey(provider: string, model: string): string {
	return `${provider}\u0000${model}`;
}

function messageTimestamp(message: { timestamp?: unknown }): string | number | undefined {
	const value = message.timestamp;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.length > 0) return value;
	return undefined;
}

/**
 * Extract exact per-model usage from a child session's real entries.
 *
 * Only assistant messages make up the child total pi-subagents reports, so they
 * are the primary attribution. Usage entries (for example a nested subagent's
 * already model-attributed usage) are returned separately with origin "usage";
 * callers include them only when they fit inside the child total, which keeps
 * nested and tool-result usage from being counted twice.
 */
export function collectModelUsageFromEntries(entries: readonly SessionEntry[]): ModelUsageAttribution[] {
	const grouped = new Map<string, { provider: string; model: string; origin: "assistant" | "usage"; usages: PiUsage[] }>();
	const add = (provider: string, model: string, origin: "assistant" | "usage", usage: PiUsage) => {
		const key = `${origin}\u0000${attributionKey(provider, model)}`;
		const existing = grouped.get(key);
		if (existing) existing.usages.push(usage);
		else grouped.set(key, { provider, model, origin, usages: [usage] });
	};
	let previous: { role?: unknown; timestamp?: unknown } | undefined;
	for (const entry of entries) {
		if (entry.type === "usage") {
			const usage = normalizePiUsage(entry.usage);
			if (usage && entry.provider && entry.model) add(entry.provider, entry.model, "usage", usage);
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") {
			const timestamp = messageTimestamp(message);
			const duplicate = previous?.role === "assistant" && timestamp !== undefined && messageTimestamp(previous) === timestamp;
			if (!duplicate) {
				const usage = normalizePiUsage(message.usage);
				const provider = typeof message.provider === "string" ? message.provider : "";
				const model = typeof (message.responseModel ?? message.model) === "string" ? (message.responseModel ?? message.model) : "";
				if (usage && provider && model) add(provider, model, "assistant", usage);
			}
		}
		previous = message;
	}
	return [...grouped.values()].map(({ provider, model, origin, usages }) => ({
		provider,
		model,
		usage: sumPiUsages(usages),
		origin,
	}));
}

/** Same extraction for a live message stream when session entries are unavailable. */
function collectModelUsageFromMessages(messages: readonly unknown[]): ModelUsageAttribution[] {
	return collectModelUsageFromEntries(messages.map((message, index) => ({
		type: "message",
		id: `message-${index}`,
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: message as SessionMessageEntry["message"],
	}) as SessionEntry));
}

/** The parts of a child session that per-model attribution reads. */
export interface ChildModelUsageSource {
	readonly messages: readonly unknown[];
	/** Absent for sessions without a local session manager, such as Herdr- and Rex-placed children. */
	readSessionEntries?(): readonly SessionEntry[];
}

/** Where a child attempt's attribution starts; recorded just before its prompt. */
export interface ChildModelUsageBaseline {
	messages: number;
	/** Undefined when the session has no entry reader or reading entries failed. */
	entries?: number;
	/** Why the session entries could not be read at the baseline. */
	entryReadError?: string;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Records the message and entry positions an attempt's attribution starts from, keeping any entry-read error. */
export function captureChildModelUsageBaseline(session: ChildModelUsageSource): ChildModelUsageBaseline {
	if (!session.readSessionEntries) return { messages: session.messages.length };
	try {
		return { messages: session.messages.length, entries: session.readSessionEntries().length };
	} catch (error) {
		return { messages: session.messages.length, entryReadError: `Could not read child session entries: ${errorText(error)}` };
	}
}

/**
 * Per-model usage for one attempt. Session entries are exact (they include usage
 * entries nested subagents recorded); without them the attempt's assistant
 * messages still carry provider and model. A failed entry read falls back to
 * messages and is returned as `error` so the caller can report it.
 */
export function collectChildModelUsage(session: ChildModelUsageSource, baseline: ChildModelUsageBaseline): { modelUsage: ModelUsageAttribution[]; error?: string } {
	let error = baseline.entryReadError;
	if (baseline.entries !== undefined && session.readSessionEntries) {
		try {
			const entries = session.readSessionEntries();
			if (entries.length > 0) return { modelUsage: collectModelUsageFromEntries(entries.slice(baseline.entries)) };
		} catch (readError) {
			error = `Could not read child session entries: ${errorText(readError)}`;
		}
	}
	const modelUsage = collectModelUsageFromMessages(session.messages.slice(baseline.messages));
	return error ? { modelUsage, error } : { modelUsage };
}

/** Merge per-model attributions, preserving provider/model/origin identity and full usage shape. */
export function mergeModelUsageAttributions(...lists: ReadonlyArray<readonly ModelUsageAttribution[] | undefined>): ModelUsageAttribution[] {
	const grouped = new Map<string, { provider: string; model: string; origin: "assistant" | "usage" | undefined; usages: PiUsage[] }>();
	for (const list of lists) {
		for (const attribution of list ?? []) {
			const origin = attribution.origin;
			const key = `${origin ?? "assistant"}\u0000${attributionKey(attribution.provider, attribution.model)}`;
			const existing = grouped.get(key);
			if (existing) existing.usages.push(attribution.usage);
			else grouped.set(key, { provider: attribution.provider, model: attribution.model, origin, usages: [attribution.usage] });
		}
	}
	return [...grouped.values()].map(({ provider, model, origin, usages }) => ({
		provider,
		model,
		usage: sumPiUsages(usages),
		...(origin ? { origin } : {}),
	}));
}

function fitsInside(total: Usage, part: Usage): boolean {
	return part.input <= total.input + EPSILON
		&& part.output <= total.output + EPSILON
		&& part.cacheRead <= total.cacheRead + EPSILON
		&& part.cacheWrite <= total.cacheWrite + EPSILON
		&& part.cost <= total.cost + EPSILON;
}

/**
 * Choose the model attributions that fit inside the child total. Assistant
 * (the child's own) usage is considered first; nested/other usage entries are
 * added only when the total actually contains them, so they are never double
 * counted.
 */
export function selectAttributionsForTotal(total: Usage, attributions: readonly ModelUsageAttribution[]): ModelUsageAttribution[] {
	const selected: ModelUsageAttribution[] = [];
	let sum = emptyUsage();
	const tryAdd = (attribution: ModelUsageAttribution) => {
		const reduced = piUsageToReduced(attribution.usage);
		if (!usageHasValue(reduced)) return;
		const next = addUsage(sum, reduced);
		if (!fitsInside(total, next)) return;
		selected.push(attribution);
		sum = next;
	};
	for (const attribution of attributions) if (attribution.origin !== "usage") tryAdd(attribution);
	for (const attribution of attributions) if (attribution.origin === "usage") tryAdd(attribution);
	return selected;
}

function sumAttributions(attributions: readonly ModelUsageAttribution[]): Usage {
	let sum = emptyUsage();
	for (const attribution of attributions) sum = addUsage(sum, piUsageToReduced(attribution.usage));
	return sum;
}

/** The portion of a child total that model attribution does not represent. */
export function residualForAttributions(total: Usage, attributions: readonly ModelUsageAttribution[]): Usage {
	return subtractUsage(total, sumAttributions(selectAttributionsForTotal(total, attributions)));
}

/** Parse a model reference such as `provider/model` (optionally with `:thinking`). */
export function parseModelReference(value: string | undefined): { provider: string; model: string } | undefined {
	if (!value) return undefined;
	const { baseModel } = splitKnownThinkingSuffix(value.trim());
	const slash = baseModel.indexOf("/");
	if (slash <= 0 || slash === baseModel.length - 1) return undefined;
	const provider = baseModel.slice(0, slash);
	const model = baseModel.slice(slash + 1);
	return provider && model ? { provider, model } : undefined;
}

/** Fallback attribution for a child with no per-model session data (external CLIs). */
export function fallbackModelAttribution(model: string | undefined, total: Usage): ModelUsageAttribution[] {
	const reference = parseModelReference(model);
	if (!reference || !usageHasValue(total)) return [];
	return [{ provider: reference.provider, model: reference.model, usage: toAgentToolUsage(total), origin: "assistant" }];
}

export function parseModelUsageAttributions(value: unknown): ModelUsageAttribution[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const parsed: ModelUsageAttribution[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const record = entry as Record<string, unknown>;
		const provider = typeof record.provider === "string" ? record.provider : "";
		const model = typeof record.model === "string" ? record.model : "";
		const usage = normalizePiUsage(record.usage);
		if (!provider || !model || !usage) continue;
		const origin = record.origin === "usage" || record.origin === "assistant" ? record.origin : undefined;
		parsed.push({ provider, model, usage, ...(origin ? { origin } : {}) });
	}
	return parsed.length > 0 ? parsed : undefined;
}

function noteFor(marker: string, total: Usage, agent: string | undefined): string {
	return `${marker} accounted=${JSON.stringify(total)}${agent ? ` ${agent}` : ""}`;
}

function markerMatches(note: string, marker: string): boolean {
	return note === marker || note.startsWith(`${marker} `);
}

function accountedFromNote(note: string): Usage | undefined {
	const match = /(?:^| )accounted=(\{[^}]*\})/.exec(note);
	if (!match) return undefined;
	try {
		const parsed = JSON.parse(match[1]!) as Partial<Usage>;
		const input = nonNegative(parsed.input);
		const output = nonNegative(parsed.output);
		const cacheRead = nonNegative(parsed.cacheRead);
		const cacheWrite = nonNegative(parsed.cacheWrite);
		const cost = nonNegative(parsed.cost);
		const turns = nonNegative(parsed.turns);
		if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined || cost === undefined || turns === undefined) return undefined;
		return { input, output, cacheRead, cacheWrite, cost, turns };
	} catch {
		return undefined;
	}
}

function normalizeReducedUsage(value: unknown): Usage | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const input = nonNegative(record.input);
	const output = nonNegative(record.output);
	const cacheRead = nonNegative(record.cacheRead);
	const cacheWrite = nonNegative(record.cacheWrite);
	const cost = nonNegative(record.cost);
	const turns = nonNegative(record.turns);
	if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined || cost === undefined || turns === undefined) return undefined;
	return { input, output, cacheRead, cacheWrite, cost, turns };
}

interface AccountingState {
	total?: Usage;
	byModel: Map<string, PiUsage>;
	sawMarker: boolean;
	readFailed: boolean;
}

const memoryAccounting = new WeakMap<UsageAppendApi, Map<string, { total: Usage; byModel: Map<string, PiUsage> }>>();

function memoryState(pi: UsageAppendApi, marker: string): { total: Usage; byModel: Map<string, PiUsage> } | undefined {
	return memoryAccounting.get(pi)?.get(marker);
}

function writeMemoryState(pi: UsageAppendApi, marker: string, total: Usage, byModel: Map<string, PiUsage>): void {
	let map = memoryAccounting.get(pi);
	if (!map) {
		map = new Map();
		memoryAccounting.set(pi, map);
	}
	map.set(marker, { total: { ...total }, byModel: new Map(byModel) });
}

function readAccountingState(
	pi: UsageAppendApi,
	sessionManager: Pick<SessionManager, "getEntries"> | undefined,
	marker: string,
): AccountingState {
	const state: AccountingState = { byModel: new Map(), sawMarker: false, readFailed: false };
	let entries: readonly SessionEntry[] = [];
	try {
		entries = sessionManager?.getEntries() ?? [];
	} catch {
		state.readFailed = true;
		entries = [];
	}
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === SUBAGENT_USAGE_ACCOUNTING_ENTRY) {
			const data = entry.data as { marker?: unknown; total?: unknown } | undefined;
			if (data?.marker !== marker) continue;
			const total = normalizeReducedUsage(data.total);
			if (total) {
				state.total = total;
				state.sawMarker = true;
			}
			continue;
		}
		if (entry.type !== "usage" || entry.kind !== SUBAGENT_USAGE_KIND || typeof entry.note !== "string" || !markerMatches(entry.note, marker)) continue;
		state.sawMarker = true;
		const usage = normalizePiUsage(entry.usage);
		if (usage) {
			const key = attributionKey(entry.provider, entry.model);
			const existing = state.byModel.get(key);
			state.byModel.set(key, existing ? sumPiUsages([existing, usage]) : usage);
		}
		const accounted = accountedFromNote(entry.note);
		if (accounted) state.total = accounted;
	}
	const memory = memoryState(pi, marker);
	if (memory) {
		state.sawMarker = true;
		if (!state.total) state.total = { ...memory.total };
		for (const [key, usage] of memory.byModel) {
			if (!state.byModel.has(key)) state.byModel.set(key, usage);
		}
	}
	return state;
}

function writeAccountingState(
	pi: UsageAccountingApi,
	marker: string,
	total: Usage,
	byModel: Map<string, PiUsage>,
): void {
	writeMemoryState(pi, marker, total, byModel);
	if (typeof pi.appendEntry !== "function") return;
	try {
		pi.appendEntry(SUBAGENT_USAGE_ACCOUNTING_ENTRY, { marker, total });
	} catch {
		// A session that cannot persist the marker still has the in-memory guard.
	}
}

function usageEquals(a: Usage, b: Usage): boolean {
	return Math.abs(a.input - b.input) <= EPSILON
		&& Math.abs(a.output - b.output) <= EPSILON
		&& Math.abs(a.cacheRead - b.cacheRead) <= EPSILON
		&& Math.abs(a.cacheWrite - b.cacheWrite) <= EPSILON
		&& Math.abs(a.cost - b.cost) <= EPSILON
		&& a.turns === b.turns;
}

function nonNegativeDelta(a: Usage, b: Usage): Usage | undefined {
	const delta = subtractUsage(a, b);
	if (delta.input < -EPSILON || delta.output < -EPSILON || delta.cacheRead < -EPSILON || delta.cacheWrite < -EPSILON || delta.cost < -EPSILON || delta.turns < 0) return undefined;
	return {
		input: Math.max(0, delta.input),
		output: Math.max(0, delta.output),
		cacheRead: Math.max(0, delta.cacheRead),
		cacheWrite: Math.max(0, delta.cacheWrite),
		cost: roundAccounting(Math.max(0, delta.cost)),
		turns: Math.max(0, delta.turns),
	};
}

/** Subtract an already-recorded per-model usage; undefined when any component would go negative. */
function piUsageDelta(current: PiUsage, previous: PiUsage): PiUsage | undefined {
	const currentExtended = current as PiUsageWithSplits;
	const previousExtended = previous as PiUsageWithSplits;
	const cost = {
		input: roundAccounting(currentExtended.cost.input - previousExtended.cost.input),
		output: roundAccounting(currentExtended.cost.output - previousExtended.cost.output),
		cacheRead: roundAccounting(currentExtended.cost.cacheRead - previousExtended.cost.cacheRead),
		cacheWrite: roundAccounting(currentExtended.cost.cacheWrite - previousExtended.cost.cacheWrite),
		total: roundAccounting(currentExtended.cost.total - previousExtended.cost.total),
	};
	const delta: PiUsageWithSplits = {
		input: currentExtended.input - previousExtended.input,
		output: currentExtended.output - previousExtended.output,
		cacheRead: currentExtended.cacheRead - previousExtended.cacheRead,
		cacheWrite: currentExtended.cacheWrite - previousExtended.cacheWrite,
		totalTokens: currentExtended.totalTokens - previousExtended.totalTokens,
		cost,
	};
	const values = [delta.input, delta.output, delta.cacheRead, delta.cacheWrite, delta.totalTokens, cost.input, cost.output, cost.cacheRead, cost.cacheWrite, cost.total];
	if (values.some((value) => value < -EPSILON)) return undefined;
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
		if (delta[key] < 0) delta[key] = 0;
	}
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
		if (cost[key] < 0) cost[key] = 0;
	}
	if (currentExtended.cacheWrite1h !== undefined || previousExtended.cacheWrite1h !== undefined) {
		if (currentExtended.cacheWrite1h === undefined) return delta;
		const value = currentExtended.cacheWrite1h - (previousExtended.cacheWrite1h ?? 0);
		if (value >= 0) delta.cacheWrite1h = value;
	}
	if (currentExtended.reasoning !== undefined || previousExtended.reasoning !== undefined) {
		if (currentExtended.reasoning === undefined) return delta;
		const value = currentExtended.reasoning - (previousExtended.reasoning ?? 0);
		if (value >= 0) delta.reasoning = value;
	}
	if (currentExtended.imageOutput !== undefined || previousExtended.imageOutput !== undefined) {
		if (currentExtended.imageOutput === undefined) return delta;
		const value = currentExtended.imageOutput - (previousExtended.imageOutput ?? 0);
		if (value >= 0) delta.imageOutput = value;
	}
	if (currentExtended.cost.totalFromProvider !== undefined || previousExtended.cost.totalFromProvider !== undefined) {
		delta.cost.totalFromProvider = currentExtended.cost.totalFromProvider === true && previousExtended.cost.totalFromProvider === true
			? true
			: currentExtended.cost.totalFromProvider === false || previousExtended.cost.totalFromProvider === false
				? false
				: undefined;
	}
	return delta;
}

function sumByModel(attributions: readonly ModelUsageAttribution[]): Map<string, PiUsage> {
	const grouped = new Map<string, PiUsage[]>();
	for (const attribution of attributions) {
		const key = attributionKey(attribution.provider, attribution.model);
		const list = grouped.get(key);
		if (list) list.push(attribution.usage);
		else grouped.set(key, [attribution.usage]);
	}
	return new Map([...grouped].map(([key, usages]) => [key, sumPiUsages(usages)]));
}

function modelFromKey(key: string): { provider: string; model: string } {
	const [provider = "", model = ""] = key.split("\u0000");
	return { provider, model };
}

export function subagentUsageMarker(runId: string, childKey: string | number): string {
	return `${MARKER_PREFIX}:${runId}:${childKey}`;
}

export interface RecordSubagentUsageInput {
	pi: UsageAccountingApi;
	sessionManager?: Pick<SessionManager, "getEntries">;
	marker: string;
	total: Usage;
	attributions: readonly ModelUsageAttribution[];
	agent?: string;
}

export interface RecordSubagentUsageResult {
	/** Usage left for toolResult.usage so appended model attribution plus residual equals the old total. */
	residual: Usage;
	/** Model attribution newly appended by this call (empty on an idempotent replay). */
	appended: ModelUsageAttribution[];
	/** True when this exact child total was already accounted in the session. */
	alreadyAccounted: boolean;
}

/**
 * Record a child's model-attributed usage once and return the residual that
 * belongs on toolResult.usage. The note carries the correlation marker; custom
 * session entries carry the accounted total so repeated results and resumes do
 * not append old totals again.
 */
export function recordSubagentUsage(input: RecordSubagentUsageInput): RecordSubagentUsageResult {
	const { pi, marker, total, agent } = input;
	if (typeof pi.appendUsage !== "function") {
		return { residual: { ...total }, appended: [], alreadyAccounted: false };
	}
	const state = readAccountingState(pi, input.sessionManager, marker);
	if (state.readFailed && !memoryState(pi, marker)) {
		// The session may already carry this marker, but it cannot be read. Leave the
		// total in residual instead of appending a possibly duplicate attribution.
		return { residual: { ...total }, appended: [], alreadyAccounted: false };
	}
	if (state.total && usageEquals(state.total, total)) {
		return { residual: emptyUsage(), appended: [], alreadyAccounted: true };
	}
	if (state.total) {
		const deltaTotal = nonNegativeDelta(total, state.total);
		if (!deltaTotal) return { residual: emptyUsage(), appended: [], alreadyAccounted: true };
		const desired = sumByModel(selectAttributionsForTotal(total, input.attributions));
		const deltaAttributions: ModelUsageAttribution[] = [];
		for (const [key, desiredUsage] of desired) {
			const previous = state.byModel.get(key);
			if (!previous) {
				deltaAttributions.push({ ...modelFromKey(key), usage: desiredUsage });
				continue;
			}
			const delta = piUsageDelta(desiredUsage, previous);
			if (delta) deltaAttributions.push({ ...modelFromKey(key), usage: delta });
		}
		const deltaSum = sumAttributions(deltaAttributions);
		const append = fitsInside(deltaTotal, deltaSum) ? deltaAttributions : [];
		const appended = appendUsageEntries(pi, marker, total, append, agent);
		if (appended.length > 0) {
			const byModel = new Map(state.byModel);
			for (const attribution of appended) {
				const key = attributionKey(attribution.provider, attribution.model);
				const existing = byModel.get(key);
				byModel.set(key, existing ? sumPiUsages([existing, attribution.usage]) : attribution.usage);
			}
			writeAccountingState(pi, marker, total, byModel);
		} else {
			writeAccountingState(pi, marker, total, state.byModel);
		}
		return {
			residual: subtractUsage(deltaTotal, sumAttributions(appended)),
			appended,
			alreadyAccounted: false,
		};
	}

	const selected = selectAttributionsForTotal(total, input.attributions);
	const appended = appendUsageEntries(pi, marker, total, selected, agent);
	const byModel = sumByModel(appended);
	writeAccountingState(pi, marker, total, byModel);
	return {
		residual: subtractUsage(total, sumAttributions(appended)),
		appended,
		alreadyAccounted: false,
	};
}

function appendUsageEntries(
	pi: UsageAppendApi,
	marker: string,
	total: Usage,
	attributions: readonly ModelUsageAttribution[],
	agent: string | undefined,
): ModelUsageAttribution[] {
	const appended: ModelUsageAttribution[] = [];
	for (const attribution of attributions) {
		if (!usageHasValue(piUsageToReduced(attribution.usage))) continue;
		try {
			pi.appendUsage({
				kind: SUBAGENT_USAGE_KIND,
				provider: attribution.provider,
				model: attribution.model,
				usage: attribution.usage,
				note: noteFor(marker, total, agent),
			});
			appended.push(attribution);
		} catch {
			// If the host cannot record this entry, leave it in residual rather than losing it.
		}
	}
	return appended;
}

export interface ChildUsageAttributionInput {
	usage: Usage;
	model?: string;
	modelUsage?: ModelUsageAttribution[];
	runId?: string;
	agent?: string;
	/** External CLI/job children have no Pi session; their known model is the only reliable attribution. */
	allowModelFallback?: boolean;
}

/**
 * Attribute every child result of one tool call. The returned residual is what
 * belongs on the aggregate toolResult.usage; appended entries plus residual
 * preserve each child's old total exactly once.
 */
export function attributeChildrenUsage(input: {
	children: readonly ChildUsageAttributionInput[];
	parentRunId: string;
	pi: UsageAccountingApi;
	sessionManager?: Pick<SessionManager, "getEntries">;
}): Usage {
	let residual = emptyUsage();
	for (const [index, child] of input.children.entries()) {
		const attributions = child.modelUsage?.length
			? child.modelUsage
			: child.allowModelFallback === true
				? fallbackModelAttribution(child.model, child.usage)
				: [];
		const result = recordSubagentUsage({
			pi: input.pi,
			...(input.sessionManager ? { sessionManager: input.sessionManager } : {}),
			marker: subagentUsageMarker(input.parentRunId, child.runId ?? index),
			total: child.usage,
			attributions,
			...(child.agent ? { agent: child.agent } : {}),
		});
		residual = addUsage(residual, result.residual);
	}
	return residual;
}