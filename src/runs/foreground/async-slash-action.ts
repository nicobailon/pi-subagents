import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { requestAsyncSlash, slashReplyPath, type SlashReply } from "../background/control-channel.ts";
import { parseChildSlashCommand } from "../shared/child-slash.ts";
import { ownsRun } from "../shared/run-ownership.ts";
import { formatTokens } from "../../shared/formatters.ts";
import type { Details, SubagentState } from "../../shared/types.ts";
import { readStatus } from "../../shared/utils.ts";

const REPLY_TIMEOUT_MS = 15_000;
const REPLY_POLL_MS = 50;

function slashError(text: string): AgentToolResult<Details> {
	return { content: [{ type: "text", text }], isError: true, details: { mode: "management", results: [] } };
}

/** One line per fact from Pi's session statistics (AgentSession.getSessionStats, or a placed child's bridge). */
export function formatChildSessionStats(stats: unknown): string[] {
	const value = (stats ?? {}) as {
		sessionName?: string; model?: string; thinkingLevel?: string; userMessages?: number; assistantMessages?: number; toolCalls?: number; totalMessages?: number;
		tokens?: { input?: number; output?: number; total?: number }; cost?: number;
		contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null };
	};
	const lines: string[] = [];
	if (value.sessionName) lines.push(`Name: ${value.sessionName}`);
	if (value.model) lines.push(`Model: ${value.model}${value.thinkingLevel ? ` · thinking ${value.thinkingLevel}` : ""}`);
	const usage = value.contextUsage;
	if (usage?.contextWindow && typeof usage.tokens === "number") lines.push(`Context: ${formatTokens(usage.tokens)}/${formatTokens(usage.contextWindow)} (${Math.round((usage.tokens / usage.contextWindow) * 100)}%)`);
	if (value.totalMessages !== undefined) lines.push(`Messages: ${value.totalMessages} (${value.userMessages ?? 0} user, ${value.assistantMessages ?? 0} assistant, ${value.toolCalls ?? 0} tool calls)`);
	if (value.tokens?.total !== undefined) lines.push(`Tokens: ${formatTokens(value.tokens.total)} (${formatTokens(value.tokens.input ?? 0)} in, ${formatTokens(value.tokens.output ?? 0)} out)`);
	if (typeof value.cost === "number") lines.push(`Cost: $${value.cost.toFixed(4)}`);
	return lines;
}

/**
 * `subagent({ action: "slash", id, message: "/compact ..." })`: run a Pi slash command in a running background
 * child, as the user types it in Pi. The runner hands it to the child and writes a reply; `/compact` is scheduled
 * for the end of the child's current turn, after which the child continues its task.
 */
export async function slashAsyncRun(input: { state: SubagentState; runId: string; asyncDir: string; command: string; index?: number; signal?: AbortSignal; now?: () => number }): Promise<AgentToolResult<Details>> {
	try { parseChildSlashCommand(input.command); } catch (error) { return slashError(error instanceof Error ? error.message : String(error)); }
	const status = readStatus(input.asyncDir);
	if (!status) return slashError(`Run '${input.runId}' has no status to deliver a slash command to.`);
	if (!ownsRun(input.state.currentSessionId, status.sessionId)) return slashError(`Run '${input.runId}' belongs to another session; only that session can run commands in it.`);
	if (status.state !== "running") return slashError(`Run '${input.runId}' is ${status.state}; slash commands reach a running child (resume a finished one first).`);
	const now = input.now ?? Date.now;
	const id = randomUUID(), deadlineAt = now() + REPLY_TIMEOUT_MS;
	requestAsyncSlash(input.asyncDir, { type: "slash", id, command: input.command.trim(), ...(input.index !== undefined ? { targetIndex: input.index } : {}), deadlineAt });
	const replyFile = slashReplyPath(input.asyncDir, id);
	try {
		while (now() < deadlineAt) {
			if (input.signal?.aborted) return slashError("Waiting for the child's reply was cancelled; the command may still run.");
			let reply: SlashReply | undefined;
			try { reply = JSON.parse(fs.readFileSync(replyFile, "utf8")) as SlashReply; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
			if (reply) {
				if (!reply.ok) return slashError(`${input.command.trim()}: ${reply.text}`);
				const lines = [reply.text, ...(reply.stats !== undefined ? formatChildSessionStats(reply.stats) : [])];
				return { content: [{ type: "text", text: lines.join("\n") }], details: { mode: "management", results: [] } };
			}
			await new Promise((resolve) => setTimeout(resolve, REPLY_POLL_MS));
		}
		return slashError(`The child did not answer ${input.command.trim()} within ${REPLY_TIMEOUT_MS / 1000}s; it may still run it. Check with {action:"status", id:"${input.runId}"}.`);
	} finally {
		fs.rmSync(replyFile, { force: true });
	}
}
