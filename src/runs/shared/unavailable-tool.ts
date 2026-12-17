import type { Message } from "@earendil-works/pi-ai";
import { extractTextFromContent } from "../../shared/utils.ts";

const UNAVAILABLE_TOOL_RESULT = /^Tool ([A-Za-z0-9_.:-]+) not found\.?$/;

/**
 * A fork declares the parent's tools and is told they fail if called, and a model that guesses a tool name
 * usually recovers on its next turn, so one missed turn is not a loop. Pi runs all calls of a turn before the
 * model sees any result, so the count is per turn: three parallel misses in one turn are still one turn.
 */
const UNAVAILABLE_TOOL_LIMIT = 3;

/** Pi reports an unknown tool as a failed toolResult. It is not a retryable provider error. */
export function unavailableToolName(message: Message): string | undefined {
	if (message.role !== "toolResult" || message.isError !== true) return undefined;
	const match = UNAVAILABLE_TOOL_RESULT.exec(extractTextFromContent(message.content).trim());
	if (!match || message.toolName !== match[1]) return undefined;
	return match[1];
}

/**
 * Feed every message of a child's turn loop. Returns the stop error once `UNAVAILABLE_TOOL_LIMIT` turns in a row
 * got only unavailable-tool results.
 */
export function unavailableToolStreak(): (message: Message) => string | undefined {
	let missedTurns = 0;
	let missedNames: string[] = [];
	let turnCalls = 0;
	let turnNames: string[] = [];
	return (message) => {
		if (message.role === "assistant") {
			turnCalls = message.content.filter((part) => part.type === "toolCall").length;
			turnNames = [];
			return undefined;
		}
		if (message.role !== "toolResult") return undefined;
		const name = unavailableToolName(message);
		if (!name) {
			missedTurns = 0;
			missedNames = [];
			turnCalls = Number.POSITIVE_INFINITY;
			return undefined;
		}
		turnNames.push(name);
		// A result with no announced turn (turnCalls 0) counts as a turn of its own.
		if (turnNames.length < turnCalls) return undefined;
		missedTurns++;
		missedNames.push(...turnNames);
		turnCalls = 0;
		turnNames = [];
		if (missedTurns < UNAVAILABLE_TOOL_LIMIT) return undefined;
		const tools = [...new Set(missedNames)].map((tool) => `'${tool}'`).join(", ");
		return `Child called only unavailable tools for ${UNAVAILABLE_TOOL_LIMIT} turns in a row (${tools}). Stopping to prevent an unavailable-tool retry loop.`;
	};
}
