import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { isSubagentToolName } from "../shared/subagent-tool-names.ts";
import type { ResolvedSubagentCapabilityCeiling } from "../runs/shared/capability-ceiling.ts";
import { applyRuntimeAgentSettings, BUILTIN_AGENT_NAMES, findBlockingAgentDiagnostic, type AgentConfig, type AgentDiscoveryDiagnostic, type RuntimeAgentSettingsContext } from "./agents.ts";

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

export const LaunchToolNames = Type.Array(Type.String({ pattern: "^[a-zA-Z0-9_-]+$", maxLength: 128 }), { minItems: 1, maxItems: 256 });

export function launchToolCeiling(agent: AgentConfig | undefined, tools: string[], inline = false): ResolvedSubagentCapabilityCeiling {
	if (!agent?.tools || agent.machine || agent.launcher || (agent.runner && agent.runner.type !== "pi")) {
		throw new Error("options.tools requires one local Pi agent with an explicit tools list and no launcher.");
	}
	if (!inline && !Value.Check(LaunchToolNames, tools)) throw new Error("options.tools must be a nonempty array of tool names.");
	for (const tool of tools) {
		if (!agent.tools.includes(tool) || agent.excludeTools?.includes(tool) || isSubagentToolName(tool)) {
			throw new Error(`options.tools: '${tool}' is not a selectable tool of '${agent.name}'.`);
		}
	}
	return { version: 1, allowedTools: [...tools], denyExtensions: false, sources: [inline ? "agent.tools" : "options.tools"] };
}

export function resolveInlineAgent(
	definition: InlineAgent,
	discovered: { agents: AgentConfig[]; disabledAgents?: string[]; agentDiagnostics?: AgentDiscoveryDiagnostic[]; maxThinking?: AgentConfig["maxThinking"] },
	settings: RuntimeAgentSettingsContext,
	activeTools: readonly string[],
): AgentConfig {
	checkInlineAgent(definition);
	const { name, instructions, tools } = definition;
	const matches = (key: string) => key.toLowerCase() === name.toLowerCase();
	if (findBlockingAgentDiagnostic(name, undefined, discovered.agentDiagnostics)
		|| BUILTIN_AGENT_NAMES.some(matches) || discovered.disabledAgents?.some(matches)
		|| discovered.agents.some((agent) => matches(agent.name) || (agent.localName && matches(agent.localName)) || agent.aliases?.some(matches))) {
		throw new Error(`Inline agent '${name}' conflicts with an existing agent or alias. Choose a new name or pass the existing name as a string.`);
	}
	for (const tool of tools) {
		if (["bash", "edit", "write"].includes(tool) && !activeTools.includes(tool)) {
			throw new Error(`Inline agent '${name}' cannot use '${tool}': it is not active in the parent.`);
		}
	}
	return applyRuntimeAgentSettings([{
		name, description: name, source: "runtime", filePath: `runtime:${name}`,
		systemPrompt: instructions, systemPromptMode: "append", tools: [...tools],
		inheritGlobalContext: true, inheritProjectContext: true, inheritSkills: false,
		allowNestedSubagents: false, maxThinking: discovered.maxThinking,
	}], settings)[0]!;
}
