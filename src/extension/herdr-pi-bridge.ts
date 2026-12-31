import { spawnSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { Type } from "typebox";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import packageJson from "../../package.json" with { type: "json" };
import { encodeHerdrPiFrame, HERDR_PI_MAX_ACCEPTANCE_PROMPT_BYTES, HERDR_PI_MAX_FRAME_BYTES, HERDR_PI_PROTOCOL, HERDR_PI_RUN_ENV, HERDR_PI_RUNTIME_DIR_ENV, HERDR_PI_TOKEN_ENV, HerdrPiFrameDecoder, validateHerdrPiRunId, type HerdrPiFrame } from "../runs/shared/herdr-pi-protocol.ts";
import { configuredPackageIdentities, discoverAgents, plainPackageIdentity, resolveDiscoveredAgent } from "../agents/agents.ts";
import { buildSkillInjection, resolveSkills } from "../agents/skills.ts";
import { buildAgentMemoryInjection } from "../agents/agent-memory.ts";
import { appendAgentRefinementOverlay } from "../agents/agent-refinements.ts";
import { rewriteSubagentPrompt } from "../runs/shared/subagent-prompt-runtime.ts";
import { assertNoToolModifierEntries } from "../runs/shared/child-tool-plan.ts";
import { resolveExistingReadPaths } from "../shared/settings.ts";
import { MODEL_ONLY_TOOL } from "../shared/extension-context.ts";
import { captureWatchdogDiffBaseline, createWatchdogDiffTool, WATCHDOG_DIFF_TOOL_NAME } from "../watchdog/diff-tool.ts";

interface PendingRequest { operation: "prompt" | "steer" | "follow-up" | "abort" | "supervisor-reply"; text?: string; supervisorId?: string; error?: string }
interface BridgeContext {
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	abort(): void;
	isProjectTrusted?(): boolean;
	sessionManager?: { getSessionId?(): string; getSessionFile?(): string | undefined };
	model?: { provider?: string; id?: string };
	ui?: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

function gitEvidence(cwd: string): Record<string, unknown> | undefined {
	const run = (args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", timeout: 5_000, maxBuffer: 128 * 1024 });
	const inside = run(["rev-parse", "--is-inside-work-tree"]);
	if (inside.status !== 0) return undefined;
	const head = run(["rev-parse", "HEAD"]); const branch = run(["symbolic-ref", "--quiet", "--short", "HEAD"]); const dirty = run(["status", "--porcelain"]);
	return { ...(head.status === 0 ? { head: head.stdout.trim() } : {}), ...(branch.status === 0 ? { branch: branch.stdout.trim() } : {}), dirty: Boolean(dirty.stdout.trim()) };
}

const TOOL_ARGS_FRAME_BUDGET = 64 * 1024;
// A frame over HERDR_PI_MAX_FRAME_BYTES throws on write and on every journal replay, so oversized args (a whole file
// for write) keep only short top-level scalars: the path, command and supervisor reason are what the parent reads.
function boundedToolArgs(args: unknown): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args) || Buffer.byteLength(JSON.stringify(args)) <= TOOL_ARGS_FRAME_BUDGET) return args;
	const shortened = Object.fromEntries(Object.entries(args).flatMap(([key, value]): [string, unknown][] => typeof value === "string" ? [[key, value.slice(0, 4096)]] : typeof value === "number" || typeof value === "boolean" ? [[key, value]] : []));
	return Buffer.byteLength(JSON.stringify(shortened)) <= TOOL_ARGS_FRAME_BUDGET ? shortened : {};
}

// Leaves room under HERDR_PI_MAX_FRAME_BYTES for the frame around the message. A read image alone can be 4.5 MB of base64.
const MESSAGE_FRAME_BUDGET = HERDR_PI_MAX_FRAME_BYTES - 64 * 1024;
const fitsMessageBudget = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= MESSAGE_FRAME_BUDGET;
const omittedText = (what: string, bytes: number) => `[${what} omitted by the pi-subagents bridge: ${bytes} bytes did not fit in one bridge frame]`;
function boundedMessage(message: AgentMessage): AgentMessage {
	if (fitsMessageBudget(message)) return message;
	const record = message as Record<string, unknown>;
	const content = Array.isArray(record.content) ? record.content.map((block: Record<string, unknown>) => {
		if (block.type === "image") return { type: "text", text: omittedText(`Image (${String(block.mimeType)})`, Buffer.byteLength(String(block.data))) };
		if (block.type === "text" && typeof block.text === "string" && block.text.length > 65_536) return { type: "text", text: `${block.text.slice(0, 65_536)}\n${omittedText("The rest of this text", Buffer.byteLength(block.text.slice(65_536)))}` };
		if (block.type === "thinking" && typeof block.thinking === "string") return { type: "thinking", thinking: block.thinking.length > 4096 ? `${block.thinking.slice(0, 4096)}\n${omittedText("The rest of this thinking", Buffer.byteLength(block.thinking.slice(4096)))}` : block.thinking };
		if (block.type === "toolCall") return { ...block, arguments: boundedToolArgs(block.arguments) };
		return block;
	}) : record.content;
	const shrunk = { ...record, content, details: undefined };
	if (fitsMessageBudget(shrunk)) return shrunk as AgentMessage;
	const kept = Object.fromEntries(["role", "toolCallId", "toolName", "isError", "api", "provider", "model", "usage", "stopReason", "timestamp"].filter((key) => key in record).map((key) => [key, record[key]]));
	return { ...kept, ...(typeof record.errorMessage === "string" ? { errorMessage: record.errorMessage.slice(0, 4096) } : {}), content: [{ type: "text", text: omittedText("This message", Buffer.byteLength(JSON.stringify(message))) }] } as AgentMessage;
}

/** The parent does not transfer subagentOnlyExtensions to a placed child, so the machine must already load each one as a configured package. */
export function assertMachineLoadsSubagentOnlyExtensions(agentName: string, sources: readonly string[], configured: () => Set<string>): void {
	if (!sources.length) return;
	const loaded = configured();
	const missing = sources.filter((source) => { const identity = plainPackageIdentity(source); return identity === undefined || !loaded.has(identity); });
	if (missing.length) throw new Error(`Remote agent '${agentName}' lists subagentOnlyExtensions this machine does not load as packages: ${missing.join(", ")}. Install them on the machine (pi install <source>), or remove machine placement. Sources are compared only as npm:<name>[@<version>], git:<host>/<owner>/<repo>[@<ref>] or https://<host>/<owner>/<repo>.`);
}

export function resolveRemoteHerdrResources(cwd: string, resources: { agent: string; skills?: string[]; toolCeiling?: string[]; reads?: string[] | false }, remoteDefaultTools: string[] = [], projectTrusted = false): { agent: string; skills: string[]; tools: string[]; systemPrompt: string; inheritProjectContext: boolean; inheritGlobalContext: boolean; inheritSkills: boolean } {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(resources.agent) || resources.skills?.some((name) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name)) || resources.toolCeiling?.some((name) => !/^[A-Za-z0-9_-]{1,64}$/u.test(name)) || (resources.reads !== undefined && resources.reads !== false && (!Array.isArray(resources.reads) || resources.reads.some((name) => typeof name !== "string")))) throw new Error("Remote logical resource names are invalid.");
	const { agent, diagnostic } = resolveDiscoveredAgent(resources.agent, discoverAgents(cwd, "both"));
	if (diagnostic) throw new Error(`Agent '${resources.agent}' has invalid configuration: ${diagnostic.error}`);
	if (!agent) throw new Error(`Remote agent '${resources.agent}' was not found unambiguously in ${cwd}.`);
	const names = resources.skills ?? agent.skills ?? [];
	assertMachineLoadsSubagentOnlyExtensions(agent.name, agent.subagentOnlyExtensions ?? [], () => configuredPackageIdentities(cwd, projectTrusted));
	const skills = resolveSkills(names, cwd); if (skills.missing.length) throw new Error(`Remote Pi skills not found: ${skills.missing.join(", ")}. Configure them on the saved machine.`);
	const skillPrompt = buildSkillInjection(skills.resolved);
	const reads = resources.reads === undefined ? agent.defaultReads ?? false : resources.reads; const readPaths = Array.isArray(reads) ? resolveExistingReadPaths(reads, cwd) : [];
	const systemPrompt = appendAgentRefinementOverlay(`${agent.systemPrompt}${buildAgentMemoryInjection(agent, cwd)}${skillPrompt ? `\n\n${skillPrompt}` : ""}${readPaths.length ? `\n\n[Read from: ${readPaths.join(", ")}]` : ""}`, { cwd, agentName: agent.name });
	assertNoToolModifierEntries(agent.name, agent.tools ?? []);
	const denied = new Set(agent.excludeTools ?? []); const tools = (agent.tools === undefined ? remoteDefaultTools : agent.tools).filter((tool) => !denied.has(tool) && (!resources.toolCeiling || resources.toolCeiling.includes(tool))); if (agent.tools === undefined && !tools.length) throw new Error(`Remote agent '${agent.name}' resolved no default active tools within the inherited ceiling.`);
	return { agent: agent.name, skills: names, tools, systemPrompt, inheritProjectContext: agent.inheritProjectContext, inheritGlobalContext: agent.inheritGlobalContext, inheritSkills: agent.inheritSkills };
}

export default function registerHerdrPiBridge(pi: ExtensionAPI): void {
	const runId = validateHerdrPiRunId(process.env[HERDR_PI_RUN_ENV]);
	const runDir = process.env[HERDR_PI_RUNTIME_DIR_ENV];
	if (!runDir || !path.isAbsolute(runDir) || fs.lstatSync(runDir).isSymbolicLink()) throw new Error("Herdr bridge runtime directory was not authoritatively provisioned.");
	// Windows has no unix socket files, so the bridge endpoint is a named pipe there; the parent reads whichever
	// name the manifest carries, so both sides agree without another environment variable.
	const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\pi-subagents-bridge-${runId}` : path.join(runDir, "bridge.sock");
	const manifestPath = path.join(runDir, "manifest.json");
	// An in-process SDK session (createAgentSession without a resourceLoader) runs this factory again in the same child and may
	// start its own session, so the factory touches no files: the first session to start claims the runtime directory for the process.
	const claims = ((globalThis as Record<symbol, Set<string>>)[Symbol.for("pi-subagents.herdr-bridge-claims")] ??= new Set<string>());
	let claimed = false;
	let token: Buffer | undefined;
	let client: net.Socket | undefined;
	let context: BridgeContext | undefined;
	let nativeSessionId: string | undefined;
	let finalAssistant: AgentMessage | undefined;
	let activeRequestId: string | undefined;
	let resolvedSystemPrompt: string | undefined;
	let resolvedContextPolicy: { agent: string; inheritProjectContext: boolean; inheritGlobalContext: boolean; inheritSkills: boolean } | undefined;
	let configured = false;
	const pending = new Map<string, PendingRequest>();
	const supervisor = new Map<string, { reason: "need_decision" | "interview_request" | "progress_update"; resolve(answer: string): void; reject(error: Error): void }>();
	let evidenceCursor = 0; let journalBytes = 0; const journal: HerdrPiFrame[] = [];
	const send = (frame: { type: string; [key: string]: unknown }) => {
		// Checked before journaling: the journal replays on every reconnect, where an unencodable record would end this Pi.
		const record = { protocol: HERDR_PI_PROTOCOL, runId, ...frame, cursor: evidenceCursor + 1 } as HerdrPiFrame; const size = Buffer.byteLength(JSON.stringify(record)); if (size >= HERDR_PI_MAX_FRAME_BYTES) throw new Error(`pi-subagents bridge frame '${frame.type}' is ${size} bytes, over the ${HERDR_PI_MAX_FRAME_BYTES}-byte limit.`); evidenceCursor++; journal.push(record); journalBytes += size; while (journal.length > 512 || journalBytes > 8 * 1024 * 1024) { const removed = journal.shift(); if (removed) journalBytes -= Buffer.byteLength(JSON.stringify(removed)); }
		if (!client || client.destroyed) return;
		client.write(encodeHerdrPiFrame(record));
	};
	const sendReady = (ctx: BridgeContext) => send({ type: "ready", packageVersion: packageJson.version, nativeSessionId, sessionFile: ctx.sessionManager?.getSessionFile?.(), cwd: process.cwd(), tools: pi.getActiveTools(), model: ctx.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined, configured, activeRequestId, evidenceCursor, evidenceFloor: journal[0]?.cursor ?? evidenceCursor + 1, initialGit: gitEvidence(process.cwd()) });
	const sessionId = (ctx: BridgeContext) => ctx.sessionManager?.getSessionId?.();

	pi.registerTool({
		name: "contact_supervisor",
		...MODEL_ONLY_TOOL,
		label: "Contact supervisor",
		description: "Contact the parent/supervisor session for a blocking decision, structured interview, or progress update.",
		parameters: Type.Object({ reason: Type.Union([Type.Literal("need_decision"), Type.Literal("interview_request"), Type.Literal("progress_update")]), message: Type.Optional(Type.String({ maxLength: 65_536 })), interview: Type.Optional(Type.Unknown()) }, { additionalProperties: false }),
		execute: async (_toolCallId, input: { reason: "need_decision" | "interview_request" | "progress_update"; message?: string; interview?: unknown }) => {
			if (input.reason !== "interview_request" && !input.message?.trim()) throw new Error("message is required for supervisor decisions and progress updates.");
			const id = `sup_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
			send({ type: "supervisor-request", requestId: id, reason: input.reason, message: input.message?.slice(0, 65_536) ?? "", ...(input.interview !== undefined ? { interview: input.interview } : {}), expectsReply: input.reason !== "progress_update", nativeSessionId });
			if (input.reason === "progress_update") { await new Promise<string>((resolve, reject) => supervisor.set(id, { reason: input.reason, resolve, reject })); return { content: [{ type: "text", text: "Supervisor progress update queued." }], details: { delivered: true, requestId: id, reason: input.reason } }; }
			const reason = input.reason; const answer = await new Promise<string>((resolve, reject) => supervisor.set(id, { reason, resolve, reject })); const details: Record<string, unknown> = { requestId: id, reason }; if (reason === "interview_request") try { details.structuredReply = JSON.parse(answer.replace(/^```(?:json)?\s*|\s*```$/giu, "")); } catch { details.structuredReplyParseError = "Supervisor interview reply was not valid JSON."; }
			return { content: [{ type: "text", text: `**Reply from supervisor:**\n${answer}` }], details };
		},
	});

	const execute = async (requestId: string, ctx: BridgeContext) => {
		const request = pending.get(requestId);
		if (!request) throw new Error(`Unknown or already consumed bridge request '${requestId}'.`);
		pending.delete(requestId);
		if (sessionId(ctx) !== nativeSessionId) throw new Error("Native Pi session identity changed.");
		send({ type: "accepted", requestId, operation: request.operation, nativeSessionId });
		const api = pi as { sendUserMessage(text: string, options?: { deliverAs?: "steer" | "followUp" }): void };
		if (request.operation === "prompt") { activeRequestId = requestId; finalAssistant = undefined; api.sendUserMessage(request.text ?? ""); }
		else if (request.operation === "steer") api.sendUserMessage(request.text ?? "", { deliverAs: "steer" });
		else if (request.operation === "follow-up") api.sendUserMessage(request.text ?? "", { deliverAs: "followUp" });
		else if (request.operation === "abort") ctx.abort();
		else {
			const entry = request.supervisorId ? supervisor.get(request.supervisorId) : undefined;
			if (!entry) throw new Error("Unknown supervisor request.");
			supervisor.delete(request.supervisorId!); if (request.error !== undefined) entry.reject(new Error(request.error)); else entry.resolve(request.text ?? "");
		}
		send({ type: "control-ack", requestId, operation: request.operation, nativeSessionId });
	};
	pi.registerCommand("pi-subagents-bridge", { description: "Internal pane-native request dispatch", handler: (args, ctx) => execute(args.trim(), ctx as BridgeContext) });

	const on = pi.on as unknown as (name: string, handler: (event: Record<string, unknown>, ctx: BridgeContext) => unknown) => void;
	on("before_agent_start", (event) => {
		// The remote Pi fills its append slot from the remote operator's APPEND_SYSTEM.md; it is not the child's
		// prompt, as for local children. Cleared before event.systemPrompt renders from these options.
		const options = event.systemPromptOptions as { appendSystemPrompt?: unknown } | undefined;
		if (typeof options?.appendSystemPrompt === "string") options.appendSystemPrompt = "";
		return resolvedSystemPrompt && resolvedContextPolicy ? { systemPrompt: `${rewriteSubagentPrompt(typeof event.systemPrompt === "string" ? event.systemPrompt : "", { inheritProjectContext: resolvedContextPolicy.inheritProjectContext, inheritGlobalContext: resolvedContextPolicy.inheritGlobalContext, inheritSkills: resolvedContextPolicy.inheritSkills })}\n\n<active_agent name=${JSON.stringify(resolvedContextPolicy.agent)}/>\n\n${resolvedSystemPrompt}` } : undefined;
	});
	on("session_start", (_event, ctx) => {
		if (claims.has(runDir)) return;
		// Only a Windows parent sets a token, and a Windows child never serves its pipe without one.
		const provided = process.env[HERDR_PI_TOKEN_ENV];
		if ((provided !== undefined || process.platform === "win32") && !/^[a-f0-9]{64}$/u.test(provided ?? "")) throw new Error("Herdr bridge token was not authoritatively provisioned.");
		context = ctx; nativeSessionId = sessionId(ctx);
		if (!nativeSessionId) throw new Error("Pane-native Pi bridge requires a persisted native session identity.");
		claims.add(runDir); claimed = true;
		// Tool processes this Pi starts do not inherit it.
		token = provided === undefined ? undefined : Buffer.from(provided); delete process.env[HERDR_PI_TOKEN_ENV];
		fs.chmodSync(runDir, 0o700);
		for (const candidate of [socketPath, manifestPath]) {
			try { const stat = fs.lstatSync(candidate); if (stat.isSymbolicLink()) throw new Error(`Refusing symlink at '${candidate}'.`); fs.rmSync(candidate, { force: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
		}
		server.once("error", (error) => {
			// A pipe that never listened leaves no manifest behind, and its cause surfaces instead of an unhandled error event.
			try { fs.rmSync(manifestPath, { force: true }); } catch {}
			try { fs.rmSync(runDir, { recursive: true, force: true }); } catch {}
			throw error;
		});
		server.listen(socketPath, () => {
			if (process.platform !== "win32") fs.chmodSync(socketPath, 0o600);
			// The manifest claims a live bridge only once the endpoint accepts connections.
			fs.writeFileSync(manifestPath, JSON.stringify({ protocol: HERDR_PI_PROTOCOL, packageVersion: packageJson.version, runId, socketPath, nativeSessionId, pid: process.pid }), { mode: 0o600, flag: "wx" });
			sendReady(ctx);
		});
	});
	on("message_end", (event) => {
		const message = boundedMessage(event.message as AgentMessage);
		if (message.role === "assistant") finalAssistant = message;
		send({ type: "event", requestId: activeRequestId, event: { ...event, message }, nativeSessionId });
	});
	// The parent counts tools, arms per-tool timeouts and pauses its run timeout on a supervisor wait from these events.
	// The result itself arrives as the toolResult message_end, so the end event carries no result.
	on("tool_execution_start", (event) => send({ type: "event", requestId: activeRequestId, event: { type: "tool_execution_start", toolCallId: event.toolCallId, toolName: event.toolName, args: boundedToolArgs(event.args) }, nativeSessionId }));
	on("tool_execution_end", (event) => send({ type: "event", requestId: activeRequestId, event: { type: "tool_execution_end", toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError }, nativeSessionId }));
	on("agent_settled", (_event, ctx) => { const requestId = activeRequestId; send({ type: "settled", requestId, nativeSessionId, idle: ctx.isIdle(), pending: ctx.hasPendingMessages(), finalAssistant, finalGit: gitEvidence(process.cwd()) }); if (ctx.isIdle() && !ctx.hasPendingMessages()) activeRequestId = undefined; });
	on("session_shutdown", () => { if (!claimed) return; claimed = false; claims.delete(runDir); server.close(); client?.destroy(); try { fs.rmSync(runDir, { recursive: true, force: true }); } catch {} });

	const admit = (socket: net.Socket, rest: Buffer) => {
		if (client && !client.destroyed) { socket.destroy(); return; }
		client = socket; const decoder = new HerdrPiFrameDecoder(); let total = 0;
		for (const record of journal) socket.write(encodeHerdrPiFrame(record));
		const onData = (chunk: Buffer) => {
			total += chunk.byteLength; if (total > HERDR_PI_MAX_FRAME_BYTES * 32) { socket.destroy(new Error("Bridge byte budget exceeded.")); return; }
			// The configure request a failure answers: its message then reaches the parent instead of a lost connection.
			let configuring: string | undefined;
			try {
				for (const frame of decoder.push(chunk)) {
					if (frame.runId !== runId) throw new Error("Bridge run identity mismatch.");
					if (frame.type === "supervisor-delivered" && typeof frame.requestId === "string") { const entry = supervisor.get(frame.requestId); if (!entry || entry.reason !== "progress_update") throw new Error("Unknown supervisor delivery acknowledgement."); supervisor.delete(frame.requestId); entry.resolve("delivered"); continue; }
					if (frame.type === "configure") {
						if (configured || typeof frame.requestId !== "string" || !frame.resources || typeof frame.resources !== "object") throw new Error("Invalid or duplicate bridge configuration.");
						configuring = frame.requestId;
						const resources = frame.resources as { agent?: unknown; skills?: unknown; toolCeiling?: unknown; reads?: unknown; acceptancePrompt?: unknown };
						const invalidSkills = resources.skills !== undefined && (!Array.isArray(resources.skills) || resources.skills.some((name) => typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(name)));
						const invalidReads = resources.reads !== undefined && resources.reads !== false && (!Array.isArray(resources.reads) || resources.reads.some((name) => typeof name !== "string"));
						if (typeof resources.agent !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(resources.agent) || invalidSkills || invalidReads) throw new Error("Remote logical resource names are invalid.");
						const acceptancePrompt = resources.acceptancePrompt;
						if (acceptancePrompt !== undefined && (typeof acceptancePrompt !== "string" || Buffer.byteLength(acceptancePrompt) > HERDR_PI_MAX_ACCEPTANCE_PROMPT_BYTES)) throw new Error("Bridge acceptance instructions are invalid or too large.");
						const resolved = resolveRemoteHerdrResources(process.cwd(), { agent: resources.agent, ...(resources.skills ? { skills: resources.skills as string[] } : {}), ...(resources.toolCeiling ? { toolCeiling: resources.toolCeiling as string[] } : {}), ...(resources.reads !== undefined ? { reads: resources.reads as string[] | false } : {}) }, context ? pi.getActiveTools() : [], context?.isProjectTrusted?.() ?? false); resolvedContextPolicy = resolved;
						// Appended after the remote agent's own prompt, as a local child's system prompt carries it.
						resolvedSystemPrompt = acceptancePrompt ? `${resolved.systemPrompt}\n${acceptancePrompt}` : resolved.systemPrompt;
						// A local child gets watchdog_diff from the prompt runtime, which a placed child never loads.
						if (resolved.tools.includes(WATCHDOG_DIFF_TOOL_NAME) && !pi.getAllTools().some((tool) => tool.name === WATCHDOG_DIFF_TOOL_NAME)) pi.registerTool(createWatchdogDiffTool(captureWatchdogDiffBaseline(process.cwd()), { workingTreeAtLaunch: true }));
						pi.setActiveTools(resolved.tools); const acknowledged = context ? pi.getActiveTools() : []; const missing = resolved.tools.filter((tool) => !acknowledged.includes(tool)), extra = acknowledged.filter((tool) => !resolved.tools.includes(tool));
						if (missing.length || extra.length) throw new Error(`Remote Pi did not apply the resolved active-tool set exactly (${[...(missing.length ? [`not available: ${missing.join(", ")}`] : []), ...(extra.length ? [`unexpected: ${extra.join(", ")}`] : [])].join("; ")}).`);
						configuring = undefined;
						configured = true; send({ type: "configured", requestId: frame.requestId, nativeSessionId, agent: resolved.agent, skills: resolved.skills, model: context?.model?.provider && context.model.id ? `${context.model.provider}/${context.model.id}` : undefined, thinkingLevel: pi.getThinkingLevel?.(), tools: acknowledged }); continue;
					}
					if (frame.type !== "prepare" || typeof frame.requestId !== "string" || pending.has(frame.requestId) || !configured) throw new Error("Invalid, duplicate, or unconfigured bridge request.");
					const operation = frame.operation;
					if (!(["prompt", "steer", "follow-up", "abort", "supervisor-reply"] as unknown[]).includes(operation)) throw new Error("Unsupported bridge operation.");
					const text = frame.text; if (text !== undefined && (typeof text !== "string" || Buffer.byteLength(text) > 256 * 1024)) throw new Error("Bridge request text is invalid or too large.");
					const error = frame.error; if (error !== undefined && (operation !== "supervisor-reply" || typeof error !== "string" || Buffer.byteLength(error) > 256 * 1024)) throw new Error("Bridge supervisor error is invalid or too large.");
					pending.set(frame.requestId, { operation: operation as PendingRequest["operation"], ...(text !== undefined ? { text } : {}), ...(typeof frame.supervisorId === "string" ? { supervisorId: frame.supervisorId } : {}), ...(error !== undefined ? { error } : {}) });
					send({ type: "prepared", requestId: frame.requestId, nativeSessionId });
				}
			} catch (error) {
				context?.ui?.notify(`pi-subagents bridge: ${(error as Error).message}`, "error");
				// end() flushes the frame before the socket closes; it is not journaled, so a reconnect does not replay it.
				if (configuring !== undefined) socket.end(encodeHerdrPiFrame({ protocol: HERDR_PI_PROTOCOL, runId, type: "configure-failed", requestId: configuring, message: (error as Error).message.slice(0, 4096) }));
				else socket.destroy(error as Error);
			}
		};
		socket.on("data", onData);
		socket.on("close", () => { if (client === socket) client = undefined; });
		if (context && nativeSessionId) sendReady(context);
		if (rest.byteLength) onData(rest);
	};
	const server = net.createServer((socket) => {
		// Without a listener, a protocol error or peer reset is an uncaught exception that ends the child Pi.
		socket.on("error", () => {});
		if (!token) { admit(socket, Buffer.alloc(0)); return; }
		// Until its first line carries this run's token, a socket gets no client slot, journal or ready frame, and a wrong,
		// oversized or late first line drops it without touching the client.
		const expected = token; let buffered = Buffer.alloc(0);
		const timer = setTimeout(() => socket.destroy(), 10_000); timer.unref?.();
		socket.once("close", () => clearTimeout(timer));
		const authenticate = (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]); const newline = buffered.indexOf(10);
			if ((newline < 0 ? buffered.byteLength : newline) > 1024) { socket.destroy(); return; }
			if (newline < 0) return;
			clearTimeout(timer); socket.off("data", authenticate);
			let frame: Record<string, unknown> | undefined; try { frame = JSON.parse(buffered.subarray(0, newline).toString("utf8")) as Record<string, unknown>; } catch {}
			const offered = typeof frame?.token === "string" ? Buffer.from(frame.token) : undefined;
			if (frame?.type !== "auth" || frame.runId !== runId || !offered || offered.byteLength !== expected.byteLength || !timingSafeEqual(offered, expected)) { socket.destroy(); return; }
			admit(socket, buffered.subarray(newline + 1));
		};
		socket.on("data", authenticate);
	});
}
