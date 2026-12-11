import type { TokenUsage } from "./types.ts";
import { formatContextUsage, formatDuration, formatTokens, formatTokenUsage } from "./formatters.ts";

/**
 * The facts a run surface states, in the one order every surface states them. A surface may know fewer
 * facts; it never reorders or renames the ones it knows.
 */
export interface RunFacts {
	turns?: number;
	tools?: number;
	tokens?: TokenUsage | number;
	/** Set when the run's context limit is known, so tokens state as `ctx 84k/200k (42%)`. */
	contextLimit?: number;
	durationMs?: number;
}

/** `5 turns` — for activity lines, which never repeat a header's `⟳` count. */
export function formatTurnWords(turns: number): string {
	return `${turns} turn${turns === 1 ? "" : "s"}`;
}

/** `6 tool uses` — one vocabulary, everywhere, singular and plural. */
export function formatToolUseStat(count: number): string {
	return `${count} tool use${count === 1 ? "" : "s"}`;
}

/**
 * `18k token`; `18k window · 1.1k spent` when the window is known; `ctx 84k/200k (42%)` when the
 * context limit is known. No surface states tokens as `tok`.
 */
export function formatTokenStat(tokens: number | Pick<TokenUsage, "total"> & Partial<Pick<TokenUsage, "window" | "windowPeak">>, contextLimit?: number): string | undefined {
	if (typeof tokens === "number") return tokens > 0 ? `${formatTokens(tokens)} token` : undefined;
	const usage: TokenUsage = { input: 0, output: 0, ...tokens };
	const withLimit = contextLimit !== undefined ? formatContextUsage(usage, contextLimit) : undefined;
	return withLimit ?? (usage.total > 0 ? formatTokenUsage(usage, "token") : undefined);
}

/** The canonical segments for a set of facts, in canonical order, with the unset ones left out. */
export function runFactParts(facts: RunFacts): string[] {
	const { turns = 0, tools = 0, durationMs = 0 } = facts;
	const parts: string[] = [];
	if (turns > 0) parts.push(`⟳ ${turns}`);
	if (tools > 0) parts.push(formatToolUseStat(tools));
	const tokens = facts.tokens === undefined ? undefined : formatTokenStat(facts.tokens, facts.contextLimit);
	if (tokens) parts.push(tokens);
	if (durationMs > 0) parts.push(formatDuration(durationMs));
	return parts;
}
