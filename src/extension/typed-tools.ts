import { Type, type TSchema } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, ToolAnnotations, ToolDefinition, ToolExposure, ToolNamespace } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { authorityConfirmTitle, managementActionAuthority, type AuthorityPolicyConfig } from "../policy/authority.ts";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import { isSubagentToolName } from "../shared/tool-call.ts";
import type { Details } from "../shared/types.ts";
import { stripNullPlaceholders } from "./null-placeholders.ts";
import { finalizeToolResult } from "./tool-result.ts";

/**
 * One typed tool in front of the executor. It only builds the flat, action-based request that
 * RPC, slash commands and schedules send too; the executor does the work.
 */
export interface Front {
	name: string;
	description: string;
	parameters: TSchema;
	exposure: ToolExposure;
	namespace?: ToolNamespace;
	annotations?: ToolAnnotations;
	/** Refuses a call in an old shape before Pi validates it, so the model reads what replaced it. */
	prepare?(params: Record<string, unknown>): void;
	/** Declared fields inside an opaque `options` object, used only for placeholder normalization. */
	optionSchema?: TSchema;
	/** Fields whose exact `"null"` is a real value, such as a workflow child key. */
	preserveFields?: readonly string[] | ((params: Record<string, unknown>) => readonly string[]);
	/** The flat request; `workflowScript` carries script source past the flattening. */
	call(params: Record<string, unknown>): Record<string, unknown>;
	/** Why a codemode script may not make this call, beyond the refusals every front shares. */
	scriptRefusal?(params: Record<string, unknown>): string | undefined;
	/** Schema of the result scripts receive (`structuredContent`); not part of the model's declaration. */
	outputSchema?: TSchema;
	/** Changes what requests declare while this tool is active; see Pi's `ToolDefinition.prepareLoadout`. */
	prepareLoadout?: ToolDefinition<TSchema, Details>["prepareLoadout"];
	structured?(result: AgentToolResult<Details>): Record<string, unknown>;
	/** Lines an error reply ends with, such as what to do when a launch could not start. */
	errorFacts?(result: AgentToolResult<Details>): string[];
}

type Run = (id: string, request: SubagentParamsLike, nested: boolean, signal: AbortSignal | undefined, onUpdate: ((result: AgentToolResult<Details>) => void) | undefined, ctx: ExtensionContext) => Promise<AgentToolResult<Details>>;

export interface FrontDeps {
	flatten(params: Record<string, unknown>): SubagentParamsLike;
	run: Run;
	authorityPolicy?: AuthorityPolicyConfig;
	/** The result rendering of each tool, by tool name. */
	renderResult?(tool: string, ...args: Parameters<NonNullable<ToolDefinition<TSchema, Details>["renderResult"]>>): Component;
	/** The call row of each tool, by tool name. */
	renderCall?(tool: string, args: Record<string, unknown>, theme: Parameters<NonNullable<ToolDefinition<TSchema, Details>["renderCall"]>>[1]): Component;
	/** Fact lines a successful reply ends with, such as how to continue a finished foreground run. */
	facts?(tool: string, request: SubagentParamsLike, result: AgentToolResult<Details>, ctx: ExtensionContext): string[];
}

export const str = (description?: string) => Type.Optional(Type.String(description ? { description } : {}));
export const strict = (properties: Record<string, TSchema>) => Type.Object(properties, { additionalProperties: false });

export const errorResult = (text: string): AgentToolResult<Details> => ({ content: [{ type: "text", text }], isError: true, details: { mode: "management", results: [] } });

/** `./` before a script path without a directory, so the executor reads it as a file, not a named workflow. */
export const scriptPath = (file: string): string => /[\\/]/.test(file) ? file : `./${file}`;

/** Drops the fields a call left out. */
const defined = (fields: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

/** Normalizes provider `"null"` placeholders before Pi validates arguments or a call lowers them. */
function normalizedArguments(front: Front, args: unknown): Record<string, unknown> {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return args as Record<string, unknown>;
	const preserve = typeof front.preserveFields === "function" ? front.preserveFields(args as Record<string, unknown>) : front.preserveFields;
	let normalized = stripNullPlaceholders(front.parameters, args as Record<string, unknown>, preserve);
	const options = normalized.options;
	if (front.optionSchema && typeof options === "object" && options !== null && !Array.isArray(options)) {
		const next = stripNullPlaceholders(front.optionSchema, options as Record<string, unknown>);
		if (next !== options) normalized = { ...normalized, options: next };
	}
	return normalized;
}

/**
 * A codemode script has no reply to read a ```js block from and nobody to answer a confirm dialog,
 * and a foreground child would outlive the script. Returns the request a script may run, or why not.
 */
function scriptRequest(label: string, request: SubagentParamsLike, authorityPolicy: AuthorityPolicyConfig | undefined): SubagentParamsLike | string {
	if (request.workflow === true && request.workflowScript === undefined) {
		return `${label} reads a \`\`\`js block from the reply, which a codemode script has none of. Pass the script source as script, or a path as file.`;
	}
	const authority = confirmAuthority(request, authorityPolicy);
	if (authority) return `${label} cannot run from a codemode script: authorityPolicy.${authority} is "confirm", so it would wait for the user to confirm.`;
	if (request.action?.trim()) return request;
	if (request.async === false) {
		return `${label} launches from a codemode script must be async: omit async or pass async:true. A foreground child would block the script until it finished, and be cancelled when the script ends.`;
	}
	return { ...request, async: true };
}

/** The authority setting that makes the user confirm this management action, if any. */
function confirmAuthority(request: SubagentParamsLike, authorityPolicy: AuthorityPolicyConfig | undefined): string | undefined {
	const action = request.action?.trim();
	const authority = action ? managementActionAuthority(action, request.mode, authorityPolicy) : undefined;
	return authority?.decision === "confirm" ? authority.authority : undefined;
}

function toolLabel(name: string): string {
	const words = name.split("_");
	return [words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1), ...words.slice(1)].join(" ");
}

/** One request per id, one confirm for the whole list, and one reply line per id. */
async function runList(
	ids: readonly string[],
	request: SubagentParamsLike,
	call: { nested: boolean; signal: AbortSignal | undefined; ctx: ExtensionContext; authorityPolicy: AuthorityPolicyConfig | undefined },
	runOne: (one: SubagentParamsLike, runCtx?: ExtensionContext) => Promise<AgentToolResult<Details>>,
): Promise<AgentToolResult<Details>> {
	const { ctx, signal } = call;
	const action = request.action!;
	const confirm = !call.nested && ctx.hasUI === true && managementActionAuthority(action, request.mode, call.authorityPolicy)?.decision === "confirm";
	if (confirm && !await ctx.ui.confirm(authorityConfirmTitle(action, ids), `Authority policy requires confirmation before '${action}'.`)) {
		return { content: [{ type: "text", text: `Action '${action}' canceled; authority was not granted.` }], details: { mode: "management", results: [] } };
	}
	// The list was confirmed once; the executor's own confirm for each id answers yes.
	const prompt = authorityConfirmTitle(action);
	const runCtx = confirm
		? Object.create(ctx, { ui: { value: Object.assign(Object.create(ctx.ui) as ExtensionContext["ui"], {
			confirm: (...args: Parameters<ExtensionContext["ui"]["confirm"]>) => args[0] === prompt ? Promise.resolve(true) : ctx.ui.confirm(...args),
		}) } }) as ExtensionContext
		: ctx;
	const results: AgentToolResult<Details>[] = [];
	for (const id of ids) results.push(signal?.aborted ? errorResult(`${id}: skipped, the call was cancelled.`) : await runOne({ ...request, id }, runCtx));
	const lines = results.map((result, index) => {
		const text = result.content.map((part) => part.type === "text" ? part.text : "").join(" ").replace(/\s*\n\s*/g, " ").trim();
		return text.includes(ids[index]!) ? text : `${ids[index]}: ${text}`;
	});
	return { content: [{ type: "text", text: lines.join("\n") }], ...(results.every((result) => result.isError) ? { isError: true } : {}), details: { mode: "management", results: [] } };
}

/** Don't expand a role that removed management tools. Launch is independent of management. */
export function managementRegistry(pi: ExtensionAPI, active: string[]): Set<string> | undefined {
	const tools = pi.getAllTools();
	if (!tools) return undefined;
	const registered = new Set(tools.map((tool) => tool.name));
	for (const name of registered) {
		if (name !== "subagent" && isSubagentToolName(name) && !active.includes(name)) return undefined;
	}
	return registered;
}

/** Registers the fronts; returns their names. */
export function registerFronts(pi: ExtensionAPI, fronts: readonly Front[], deps: FrontDeps): string[] {
	const names = new Set(fronts.map((front) => front.name));
	// Codemode runs a script's tool calls as nested calls of its own; they arrive with a parent call id.
	const nestedCallIds = new Set<string>();
	pi.on("tool_call", (event) => {
		if (names.has(event.toolName) && event.parentToolCallId) nestedCallIds.add(event.toolCallId);
	});
	// A refused call depends only on its arguments, so sending it again gets the same refusal; a model
	// that keeps resending it loops until someone aborts (#3542). The same refusal for the very next
	// call ends the turn. Any tool call in between, another extension's too, starts the count again,
	// so each call remembers the top-level call that started before it.
	// Refusals from prepare are not counted: Pi reports them before execute and lets no such result end the turn.
	let lastRefusal: { callId: string; key: string } | undefined;
	let previousCallId: string | undefined;
	const predecessors = new Map<string, string | undefined>();
	pi.on("agent_start", () => { lastRefusal = undefined; });
	pi.on("tool_execution_start", (event) => {
		if (event.parentToolCallId !== undefined) return;
		if (names.has(event.toolName)) predecessors.set(event.toolCallId, previousCallId);
		previousCallId = event.toolCallId;
	});
	pi.on("tool_execution_end", (event) => { predecessors.delete(event.toolCallId); });
	const repeated = (callId: string, name: string, args: unknown, text: string): boolean => {
		const key = JSON.stringify([name, args, text]);
		const repeat = lastRefusal?.key === key && predecessors.get(callId) === lastRefusal.callId;
		lastRefusal = { callId, key };
		return repeat;
	};
	const { renderResult, renderCall } = deps;
	for (const front of fronts) {
		const { prepare } = front;
		const tool: ToolDefinition<TSchema, Details> = {
			name: front.name,
			label: toolLabel(front.name),
			description: front.description,
			parameters: front.parameters,
			exposure: front.exposure,
			...(front.namespace ? { namespace: front.namespace } : {}),
			...(front.annotations ? { annotations: front.annotations } : {}),
			...(front.outputSchema ? { outputSchema: front.outputSchema } : {}),
			...(front.prepareLoadout ? { prepareLoadout: front.prepareLoadout } : {}),
			prepareArguments: (args: unknown) => {
				const normalized = normalizedArguments(front, args);
				if (typeof args === "object" && args !== null && !Array.isArray(args)) prepare?.(normalized);
				return normalized;
			},
			async execute(toolCallId, rawParams, signal, onUpdate, ctx) {
				const nested = nestedCallIds.delete(toolCallId);
				// A tool_call hook can change the validated input after prepareArguments ran.
				const params = normalizedArguments(front, rawParams);
				const op = typeof params.op === "string" ? ` ${params.op}` : "";
				const label = `${front.name}${op}`;
				let request: SubagentParamsLike;
				let ids: string[] | undefined;
				try {
					const { workflowScript, id, ...call } = front.call(params);
					ids = Array.isArray(id) ? id as string[] : undefined;
					request = deps.flatten(defined({ ...call, id: ids ? ids[0] : id }));
					if (workflowScript !== undefined) request = { ...request, workflowScript: workflowScript as string };
				} catch (error) {
					const text = error instanceof Error ? error.message : String(error);
					// Pi drops terminate on a codemode script's calls; the script sees the error and decides.
					if (nested || !repeated(toolCallId, front.name, params, text)) return finalizeToolResult(errorResult(text));
					return { ...errorResult(`${text}\nThis turn stopped: ${front.name} was refused the same call twice in a row, so nothing ran: ${JSON.stringify(params)}. Fix the call as the error says before calling again.`), terminate: true };
				}
				const runOne = async (one: SubagentParamsLike, runCtx: ExtensionContext = ctx): Promise<AgentToolResult<Details>> => {
					try {
						if (!nested) return await deps.run(toolCallId, one, false, signal, onUpdate, runCtx);
						const refused = front.scriptRefusal?.(params);
						const allowed = refused ?? scriptRequest(label, one, deps.authorityPolicy);
						if (typeof allowed === "string") {
							// A call only the model can make (the tool refuses scripts, or the user must confirm it) declares
							// just this tool for the next request; the direct retry still goes through policy.
							const direct = front.exposure === "deferred" && (refused !== undefined || confirmAuthority(one, deps.authorityPolicy) !== undefined);
							if (!direct) return errorResult(allowed);
							const active = pi.getActiveTools();
							if (!active.includes(front.name)) {
								if (!managementRegistry(pi, active)?.has(front.name)) return errorResult(allowed);
								pi.setActiveTools([...active, front.name]);
							}
							return errorResult(`${allowed} Call ${front.name} directly outside codemode.`);
						}
						if (signal?.aborted) return errorResult(`${label} call was cancelled before it started; nothing ran.`);
						return await deps.run(toolCallId, allowed, true, signal, onUpdate, ctx);
					} catch (error) {
						return errorResult(error instanceof Error ? error.message : String(error));
					}
				};
				let result = ids
					? await runList(ids, request, { nested, signal, ctx, authorityPolicy: deps.authorityPolicy }, runOne)
					: await runOne(request);
				const facts = result.isError ? front.errorFacts?.(result) ?? [] : deps.facts?.(front.name, request, result, ctx) ?? [];
				if (facts.length) result = { ...result, content: [...result.content, ...facts.map((text) => ({ type: "text" as const, text }))] };
				if (front.structured && !result.isError) result = { ...result, structuredContent: front.structured(result) as AgentToolResult<Details>["structuredContent"] };
				return finalizeToolResult(result);
			},
			...(renderResult ? { renderResult: (...args: Parameters<NonNullable<ToolDefinition<TSchema, Details>["renderResult"]>>) => renderResult(front.name, ...args) } : {}),
			...(renderCall ? { renderCall: (args: unknown, theme: Parameters<NonNullable<FrontDeps["renderCall"]>>[2]) => renderCall(front.name, normalizedArguments(front, args), theme) } : {}),
		};
		pi.registerTool(tool);
	}
	return [...names];
}
