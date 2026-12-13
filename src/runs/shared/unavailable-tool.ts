import type { Message } from "@earendil-works/pi-ai";
import { extractTextFromContent } from "../../shared/utils.ts";

const UNAVAILABLE_TOOL_RESULT = /^Tool ([A-Za-z0-9_.:-]+) not found\.?$/;

/** Pi reports an unknown tool as a failed toolResult. It is not a retryable provider error. */
export function unavailableToolName(message: Message): string | undefined {
	if (message.role !== "toolResult" || message.isError !== true) return undefined;
	const match = UNAVAILABLE_TOOL_RESULT.exec(extractTextFromContent(message.content).trim());
	if (!match || message.toolName !== match[1]) return undefined;
	return match[1];
}

export function unavailableToolError(toolName: string): string {
	return `Child called unavailable tool '${toolName}'. Stopping to prevent an unavailable-tool retry loop.`;
}
