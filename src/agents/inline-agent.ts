import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { applyRuntimeAgentSettings, BUILTIN_AGENT_NAMES, findBlockingAgentDiagnostic, type AgentConfig, type AgentDiscoveryResult, type RuntimeAgentSettingsContext } from "./agents.ts";

export const InlineAgent = Type.Object({
	name: Type.String({ pattern: "^[a-zA-Z][a-zA-Z0-9_-]{0,63}$" }),
	instructions: Type.String({ minLength: 1, maxLength: 16384 }),
	tools: Type.Array(Type.String({ enum: ["read", "grep", "find", "ls", "bash", "edit", "write"] }), { uniqueItems: true }),
}, { additionalProperties: false });

export type InlineAgent = Static<typeof InlineAgent>;

export function checkInlineAgent(value: unknown): asserts value is InlineAgent {
	if (!Value.Check(InlineAgent, value) || !value.instructions.trim() || value.instructions.includes("\0")) {
		throw new Error("subagent: an inline agent takes only name (letter first, then letters, digits, - or _, up to 64 characters), instructions (1–16384 characters) and tools (a list of distinct Pi builtins: read, grep, find, ls, bash, edit, write).");
	}
}

export function resolveInlineAgent(
	definition: InlineAgent,
	discovered: Pick<AgentDiscoveryResult, "agents" | "disabledAgents" | "agentDiagnostics" | "maxThinking">,
	settings: RuntimeAgentSettingsContext,
	mode: "launch" | "resume",
	params: { agent?: string; agentScope?: unknown; machine?: string; requireLauncher?: unknown; extensionBindings?: unknown; tools?: string[] },
): AgentConfig {
	if (params.agent !== definition.name || params.agentScope !== undefined || params.machine !== undefined
		|| params.requireLauncher || params.extensionBindings || params.tools !== undefined) {
		throw new Error("Inline agents require a local launch without agentScope, machine, requireLauncher, extensionBindings or options.tools.");
	}
	const { name, instructions, tools } = definition;
	const matches = (key: string) => key.toLowerCase() === name.toLowerCase();
	if (mode === "launch" && (findBlockingAgentDiagnostic(name, undefined, discovered.agentDiagnostics)
		|| BUILTIN_AGENT_NAMES.some(matches) || discovered.disabledAgents?.some(matches)
		|| discovered.agents.some((agent) => matches(agent.name) || (agent.localName && matches(agent.localName)) || agent.aliases?.some(matches)))) {
		throw new Error(`Inline agent '${name}' conflicts with an existing agent or alias. Choose a new name or pass the existing name as a string.`);
	}
	return applyRuntimeAgentSettings([{
		name, description: name, source: "runtime", filePath: `runtime:${name}`,
		systemPrompt: instructions, systemPromptMode: "append", tools: [...tools],
		inheritGlobalContext: true, inheritProjectContext: true, inheritSkills: false,
		allowNestedSubagents: false, maxThinking: discovered.maxThinking,
	}], settings)[0]!;
}
