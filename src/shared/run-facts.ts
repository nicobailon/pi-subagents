import type { TokenUsage } from "./types.ts";
import { formatContextUsage, formatDuration, formatTokens, formatTokenUsage } from "./formatters.ts";

/**
 * The facts every run surface states — a chat result row, a child row, a workflow card, an async
 * widget row, a fleet row — and the one order they are stated in.
 *
 * Order: turns, tools, tokens, duration. Surfaces differ in which facts they can know and in what
 * they put around these segments, but not in the segments themselves: a fact that is known is
 * stated with the same words and in the same relative position everywhere, and an expanded view
 * states at least what its compact form states.
 */
export interface RunFacts {
	/** Child turns. Headers state it as `⟳ 5`; activity lines state it as `5 turns`. */
	turns?: number;
	tools?: number;
	tokens?: TokenUsage | number;
	/** Set when the run's context limit is known, so tokens state as `ctx 84k/200k (42%)`. */
	contextLimit?: number;
	durationMs?: number;
}

/** `⟳ 5` — a turn count on a row that states its facts. The one header form. */
export function formatTurnStat(turns: number): string {
	return `⟳ ${turns}`;
}

/** `5 turns` — for activity lines, which never repeat a header's `⟳` count. */
export function formatTurnWords(turns: number): string {
	return `${turns} turn${turns === 1 ? "" : "s"}`;
}

/** `6 tool uses` — one vocabulary, everywhere, singular and plural. */
export function formatToolUseStat(count: number): string {
	return `${count} tool use${count === 1 ? "" : "s"}`;
}

/** A token count a surface knows: a bare total, or a total with whichever window it reports. */
export type TokenCounts = Pick<TokenUsage, "total"> & Partial<Pick<TokenUsage, "window" | "windowPeak">>;

/**
 * `18k token`; `18k window · 1.1k spent` when the window is known; `ctx 84k/200k (42%)` when the
 * context limit is known. No surface states tokens as `tok`.
 */
export function formatTokenStat(tokens: number | TokenCounts, contextLimit?: number): string | undefined {
	if (typeof tokens === "number") return Number.isFinite(tokens) && tokens > 0 ? `${formatTokens(tokens)} token` : undefined;
	const usage: TokenUsage = { input: 0, output: 0, ...tokens };
	if (!Number.isFinite(usage.total)) return undefined;
	const withLimit = contextLimit !== undefined ? formatContextUsage(usage, contextLimit) : undefined;
	if (withLimit) return withLimit;
	return usage.total > 0 ? formatTokenUsage(usage, "token") : undefined;
}

/**
 * The canonical segments for a set of facts, in canonical order, with the unset ones left out.
 * `turns` states as `⟳ N` unless the caller asks for the worded form its activity line uses.
 */
export function runFactParts(facts: RunFacts, options: { turnsAs?: "stat" | "words" } = {}): string[] {
	const parts: string[] = [];
	// A NaN or Infinity reaches these builders from a malformed status payload; state nothing rather than a bad count.
	if (Number.isFinite(facts.turns) && facts.turns! > 0) parts.push(options.turnsAs === "words" ? formatTurnWords(facts.turns!) : formatTurnStat(facts.turns!));
	if (Number.isFinite(facts.tools) && facts.tools! > 0) parts.push(formatToolUseStat(facts.tools!));
	const tokens = facts.tokens !== undefined ? formatTokenStat(facts.tokens, facts.contextLimit) : undefined;
	if (tokens) parts.push(tokens);
	if (facts.durationMs !== undefined && Number.isFinite(facts.durationMs) && facts.durationMs > 0) parts.push(formatDuration(facts.durationMs));
	return parts;
}
