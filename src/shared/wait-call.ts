import { toolCall, type ToolCallFields } from "./tool-call.ts";

export function waitCall(fields: ToolCallFields = {}): string {
	return toolCall("subagent_wait", fields);
}

export function waitForRunText(id: string): string {
	return `wait with ${waitCall({ id })}`;
}
