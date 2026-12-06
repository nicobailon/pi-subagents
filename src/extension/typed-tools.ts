import type { TSchema } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, ToolAnnotations, ToolDefinition, ToolExposure, ToolNamespace } from "@earendil-works/pi-coding-agent";
import { managementActionAuthority, type AuthorityPolicyConfig } from "../policy/authority.ts";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import type { Details } from "../shared/types.ts";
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
	/** The flat request; `workflowScript` carries script source past the flattening. */
	call(params: Record<string, unknown>): Record<string, unknown>;
	/** Why a codemode script may not make this call, beyond the refusals every front shares. */
	scriptRefusal?(params: Record<string, unknown>): string | undefined;
}

type Run = (id: string, request: SubagentParamsLike, nested: boolean, signal: AbortSignal | undefined, onUpdate: ((result: AgentToolResult<Details>) => void) | undefined, ctx: ExtensionContext) => Promise<AgentToolResult<Details>>;

export interface FrontDeps {
	flatten(params: Record<string, unknown>): SubagentParamsLike;
	run: Run;
	authorityPolicy?: AuthorityPolicyConfig;
	renderResult?: ToolDefinition<TSchema, Details>["renderResult"];
}

export const errorResult = (text: string): AgentToolResult<Details> => ({ content: [{ type: "text", text }], isError: true, details: { mode: "management", results: [] } });

/** `./` before a script path without a directory, so the executor reads it as a file, not a named workflow. */
export const scriptPath = (file: string): string => /[\\/]/.test(file) ? file : `./${file}`;

/** Drops the fields a call left out. */
export const defined = (fields: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

/**
 * A codemode script has no reply to read a ```js block from and nobody to answer a confirm dialog,
 * and a foreground child would outlive the script. Returns the request a script may run, or why not.
 */
export function scriptRequest(label: string, request: SubagentParamsLike, authorityPolicy: AuthorityPolicyConfig | undefined): SubagentParamsLike | string {
	if (request.workflow === true && request.workflowScript === undefined) {
		return `${label} reads a \`\`\`js block from the reply, which a codemode script has none of. Pass the script source as script, or a path as file.`;
	}
	const action = request.action?.trim();
	if (action) {
		const authority = managementActionAuthority(action, request.mode, authorityPolicy);
		return authority?.decision === "confirm"
			? `${label} cannot run from a codemode script: authorityPolicy.${authority.authority} is "confirm", so it would wait for the user to confirm.`
			: request;
	}
	if (request.async === false) {
		return `${label} launches from a codemode script must be async: omit async or pass async:true. A foreground child would block the script until it finished, and be cancelled when the script ends.`;
	}
	return { ...request, async: true };
}

function toolLabel(name: string): string {
	const words = name.split("_");
	return [words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1), ...words.slice(1)].join(" ");
}

/** Registers the fronts; returns their names. */
export function registerFronts(pi: ExtensionAPI, fronts: readonly Front[], deps: FrontDeps): string[] {
	const names = new Set(fronts.map((front) => front.name));
	// Codemode runs a script's tool calls as nested calls of its own; they arrive with a parent call id.
	const nestedCallIds = new Set<string>();
	pi.on("tool_call", (event) => {
		if (names.has(event.toolName) && event.parentToolCallId) nestedCallIds.add(event.toolCallId);
	});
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
			...(prepare ? {
				prepareArguments: (args: unknown) => {
					if (typeof args === "object" && args !== null && !Array.isArray(args)) prepare(args as Record<string, unknown>);
					return args as Record<string, unknown>;
				},
			} : {}),
			async execute(toolCallId, rawParams, signal, onUpdate, ctx) {
				const nested = nestedCallIds.delete(toolCallId);
				const params = rawParams as Record<string, unknown>;
				const op = typeof params.op === "string" ? ` ${params.op}` : "";
				const label = `${front.name}${op}`;
				let request: SubagentParamsLike;
				try {
					const { workflowScript, ...call } = front.call(params);
					request = deps.flatten(call);
					if (workflowScript !== undefined) request = { ...request, workflowScript: workflowScript as string };
				} catch (error) {
					return finalizeToolResult(errorResult(error instanceof Error ? error.message : String(error)));
				}
				let result: AgentToolResult<Details>;
				try {
					if (!nested) {
						result = await deps.run(toolCallId, request, false, signal, onUpdate, ctx);
					} else {
						const refused = front.scriptRefusal?.(params);
						const allowed = refused ?? scriptRequest(label, request, deps.authorityPolicy);
						if (typeof allowed === "string") result = errorResult(allowed);
						else if (signal?.aborted) result = errorResult(`${label} call was cancelled before it started; nothing ran.`);
						else result = await deps.run(toolCallId, allowed, true, signal, onUpdate, ctx);
					}
				} catch (error) {
					result = errorResult(error instanceof Error ? error.message : String(error));
				}
				return finalizeToolResult(result);
			},
			...(deps.renderResult ? { renderResult: deps.renderResult } : {}),
		};
		pi.registerTool(tool);
	}
	return [...names];
}
