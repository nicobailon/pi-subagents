import type { Message } from "@earendil-works/pi-ai";
import { extractTextFromContent } from "../../shared/utils.ts";

const UNAVAILABLE_TOOL_RESULT = /^Tool ([A-Za-z0-9_.:-]+) not found\.?$/;

/**
 * A fork declares the parent's tools and is told they fail if called, and a model that guesses a tool name
 * usually recovers on its next turn, so one miss is not a loop. Only a run of misses with no other tool
 * result between them stops the child.
 */
export const UNAVAILABLE_TOOL_LIMIT = 3;

/** Pi reports an unknown tool as a failed toolResult. It is not a retryable provider error. */
export function unavailableToolName(message: Message): string | undefined {
	if (message.role !== "toolResult" || message.isError !== true) return undefined;
	const match = UNAVAILABLE_TOOL_RESULT.exec(extractTextFromContent(message.content).trim());
	if (!match || message.toolName !== match[1]) return undefined;
	return match[1];
}

/**
 * Counts unavailable-tool results in a row across a child's messages. Any other tool result resets the count.
 * Returns the stop error once `UNAVAILABLE_TOOL_LIMIT` results in a row named tools the child does not have.
 */
export function unavailableToolStreak(): (message: Message) => string | undefined {
	let names: string[] = [];
	return (message) => {
		if (message.role !== "toolResult") return undefined;
		const name = unavailableToolName(message);
		if (!name) {
			names = [];
			return undefined;
		}
		names.push(name);
		if (names.length < UNAVAILABLE_TOOL_LIMIT) return undefined;
		const tools = [...new Set(names)].map((tool) => `'${tool}'`).join(", ");
		return `Child called unavailable tools ${UNAVAILABLE_TOOL_LIMIT} times in a row (${tools}). Stopping to prevent an unavailable-tool retry loop.`;
	};
}
