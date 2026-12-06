import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isUnsetPlaceholder, liftArgsFields } from "./subagent-options.ts";

const WORKFLOW_FENCE = /^```(?:js|javascript) workflow[ \t]*$/;
const PLAIN_JS_FENCE = /^```(?:js|javascript)[ \t]*$/;
const OPEN_FENCE = /^(`{3,}|~{3,})/;
const CLOSE_FENCE = /^(`{3,}|~{3,})[ \t]*$/;
// Through the Claude Agent SDK (pi-claude-bridge#35), text written after a tool call in the same turn reaches the session
// only as a server summary, which drops fenced blocks; retrying the block fails again. Tool arguments arrive intact.
const SUMMARY_NOTE = "On some hosts, text written after a tool call in the same turn reaches the session only as a summary without code blocks, so for the rest of this turn pass the script's source as a tool argument, script: \"...\", with the call's other fields unchanged.";

export type ReplyWorkflowScript = { script: string } | { error: string };

/**
 * Pi persists the whole assistant message before running its tool calls, so the
 * message that issued this subagent call is on the branch and carries the script.
 */
export function readReplyWorkflowScript(sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch">, toolCallId: string): ReplyWorkflowScript {
	const branch = sessionManager.getBranch();
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		if (!message.content.some((block) => block.type === "toolCall" && block.id === toolCallId)) continue;
		return scriptFromReply(message.content, () => earlierTurnHasJsBlock(branch, index));
	}
	return { error: "workflow: true only works from a model subagent tool call whose assistant message contains the ```js workflow block; other callers must pass a script path such as workflow: \"./script.js\"." };
}

/** Whether an assistant message earlier in this turn (after the last user message) holds a js block. */
function earlierTurnHasJsBlock(branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>, callIndex: number): boolean {
	for (let index = callIndex - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type !== "message") continue;
		if (entry.message?.role === "user") return false;
		if (entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
		const text = entry.message.content.flatMap((block) => block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
		const { tagged, plain } = workflowBlocks(text);
		if (tagged.length > 0 || plain.length > 0) return true;
	}
	return false;
}

/** Whether flattenSubagentToolOptions will read this call's options.script, which it does after dropping "null" placeholders. */
function hasOptionsScript(options: unknown): boolean {
	if (typeof options !== "object" || options === null || Array.isArray(options)) return false;
	const script = (options as Record<string, unknown>).script;
	return script !== undefined && !isUnsetPlaceholder(script);
}

/** Whether a tool call in the reply runs the reply's ```js block: a subagent_workflow or schedule create with no script source. */
function readsReplyBlock(name: string, args: Record<string, unknown>): boolean {
	if (name === "subagent_workflow") return args.script === undefined && args.file === undefined && args.name === undefined;
	if (name === "subagent_schedule") return args.op === "create" && args.script === undefined && args.file === undefined;
	if (name !== "subagent") return false;
	// A call that also passes options.script runs that script, not the reply's block (#3320).
	const call = liftArgsFields(args);
	return (call.workflow === true || call.workflow === "true") && !hasOptionsScript(call.options);
}

function scriptFromReply(content: AssistantMessage["content"], earlierBlock: () => boolean): ReplyWorkflowScript {
	const replyCalls = content.filter((block) => block.type === "toolCall" && readsReplyBlock(block.name, block.arguments ?? {})).length;
	if (replyCalls > 1) return { error: `This reply has ${replyCalls} calls that run its \`\`\`js workflow block; a reply can carry only one. Pass the other scripts as script or file.` };
	if (!content.some((block) => block.type === "text")) {
		if (earlierBlock()) return { error: "The assistant message that issued this call has no text. A ```js block is in an earlier message of this turn, but a call without script or file reads only the message that issues it. Pass that script's source as script: \"...\", with the call's other fields unchanged, or write the block and the call in one message." };
		return { error: `The assistant message that issued this call has no text in the session, so no \`\`\`js workflow block reached it. ${SUMMARY_NOTE}` };
	}
	const text = content.flatMap((block) => block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
	const { tagged, plain, unclosed } = workflowBlocks(text);
	if (unclosed) return { error: "The script's fenced block in this reply is not closed." };
	// Models often drop the workflow tag, so a lone plain js block is unambiguous enough to run.
	const blocks = tagged.length > 0 ? tagged : plain.length === 1 ? plain : [];
	if (blocks.length !== 1) {
		const untagged = tagged.length === 0 && plain.length > 1 ? ` This reply has ${plain.length} untagged js blocks; open the script's block with the line "\`\`\`js workflow".` : "";
		return { error: `A call without script or file needs one fenced block in the same reply as the tool call, opened with the exact line "\`\`\`js workflow" and closed with "\`\`\`"; found ${tagged.length}.${untagged} If the block is in your reply: ${SUMMARY_NOTE}` };
	}
	const script = blocks[0]!;
	if (!script.trim()) return { error: "The script's fenced block in this reply is empty." };
	return { script };
}

/** Collects tagged (```js workflow) and plain (```js) fenced blocks, skipping the bodies of other fences. */
function workflowBlocks(text: string): { tagged: string[]; plain: string[]; unclosed: boolean } {
	const lines = text.split("\n");
	const tagged: string[] = [];
	const plain: string[] = [];
	let fence: { marker: string; kind: "tagged" | "plain" | undefined; start: number } | undefined;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!.replace(/\r$/, "");
		if (!fence) {
			const open = OPEN_FENCE.exec(line);
			if (open) fence = { marker: open[1]!, kind: WORKFLOW_FENCE.test(line) ? "tagged" : PLAIN_JS_FENCE.test(line) ? "plain" : undefined, start: index + 1 };
			continue;
		}
		const close = CLOSE_FENCE.exec(line);
		if (!close || close[1]![0] !== fence.marker[0] || close[1]!.length < fence.marker.length) continue;
		if (fence.kind) (fence.kind === "tagged" ? tagged : plain).push(lines.slice(fence.start, index).join("\n"));
		fence = undefined;
	}
	return { tagged, plain, unclosed: fence?.kind === "tagged" || (fence?.kind === "plain" && tagged.length === 0) };
}
