import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AgentConfig } from "../../agents/agents.ts";
import { isSubagentToolName } from "../../shared/subagent-tool-names.ts";
import type { ResolvedSubagentCapabilityCeiling } from "./capability-ceiling.ts";

export const LaunchToolNames = Type.Array(Type.String({ pattern: "^[a-zA-Z0-9_-]+$", maxLength: 128 }), { minItems: 1, maxItems: 256 });

export function toolCeiling(tools: readonly string[], source: "agent.tools" | "options.tools"): ResolvedSubagentCapabilityCeiling {
	return { version: 1, allowedTools: [...tools], denyExtensions: false, sources: [source] };
}

export function namedToolCeiling(agent: AgentConfig | undefined, tools: unknown): ResolvedSubagentCapabilityCeiling | { error: string } {
	if (!agent?.tools || agent.machine || agent.launcher || (agent.runner && agent.runner.type !== "pi")) {
		return { error: "options.tools requires one local Pi agent with an explicit tools list and no launcher." };
	}
	if (!Value.Check(LaunchToolNames, tools)) return { error: "options.tools must be a nonempty array of tool names." };
	for (const tool of tools) {
		if (!agent.tools.includes(tool) || agent.excludeTools?.includes(tool) || isSubagentToolName(tool)) {
			return { error: `options.tools: '${tool}' is not a selectable tool of '${agent.name}'.` };
		}
	}
	return toolCeiling(tools, "options.tools");
}
