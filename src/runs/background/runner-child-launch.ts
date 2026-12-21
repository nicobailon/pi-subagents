/** Native runner construction, separate from its executable entrypoint and attempt loop. */
import * as path from "node:path";
import { buildInProcessChildLaunch, type BuildInProcessChildLaunchInput, type InheritedChildRuntime } from "../shared/child-launch.ts";
import { deriveForkPromptCacheKey } from "../shared/child-tool-plan.ts";
import { normalizeExtensionBindings } from "../shared/extension-bindings.ts";
import type { RunnerSubagentStep } from "../shared/parallel-utils.ts";
import { formatAcceptancePrompt } from "../shared/acceptance.ts";
import { isAgentContract } from "../shared/agent-contract.ts";

export interface RunnerChildLaunchContext {
	cwd: string;
	id: string;
	flatIndex: number;
	artifactsDir?: string;
	childIntercomTarget?: string;
	orchestratorIntercomTarget?: string;
	nestedRoute?: BuildInProcessChildLaunchInput["nestedRoute"];
	runFanoutBudget?: BuildInProcessChildLaunchInput["runFanoutBudget"];
	capabilityCeiling?: BuildInProcessChildLaunchInput["capabilityCeiling"];
	inheritedChildRuntime?: InheritedChildRuntime;
	projectTrusted?: boolean;
}

export function buildRunnerChildLaunch(step: RunnerSubagentStep, ctx: RunnerChildLaunchContext, attempt: {
	model?: string;
	sessionEnabled: boolean;
	sessionDir?: string;
	sessionName?: string;
	/** A retry that resumes the child's session from the failed attempt. */
	retryOfOwnSession?: boolean;
	structuredOutput?: BuildInProcessChildLaunchInput["structuredOutput"];
	childWatchdog?: BuildInProcessChildLaunchInput["childWatchdog"];
	watchdogStatus: NonNullable<BuildInProcessChildLaunchInput["watchdogStatus"]>;
}) {
	// Resource-backed system instructions survive SDK split-turn compaction verbatim.
	const acceptancePrompt = step.effectiveAcceptance
		? formatAcceptancePrompt(step.effectiveAcceptance, { reportOptional: isAgentContract(step.agentContract), structuredOutput: Boolean(step.structuredOutput?.acceptanceReportPath) })
		: "";
	return buildInProcessChildLaunch({
		machine: step.machine,
		remoteSkillNames: step.skills,
		remoteReads: step.remoteReads,
		acceptancePrompt,
		parentSessionId: step.parentSessionId,
		parentSessionFile: step.parentSessionFile,
		inheritedFork: step.inheritedFork,
		forkCacheKey: step.context === "fork" ? deriveForkPromptCacheKey(step.inheritedFork?.parentId ?? step.parentSessionId) : undefined,
		sessionEnabled: attempt.sessionEnabled,
		sessionDir: attempt.sessionDir,
		sessionFile: step.sessionFile,
		...(step.restoresOwnSession || attempt.retryOfOwnSession ? { restoresOwnSession: true } : {}),
		model: attempt.model,
		inheritProjectContext: step.inheritProjectContext,
		inheritGlobalContext: step.inheritGlobalContext,
		inheritSkills: step.inheritSkills,
		requireReadTool: Boolean(step.skills?.length),
		tools: step.tools,
		excludeTools: step.excludeTools,
		allowNestedSubagents: step.allowNestedSubagents,
		descendantAllowedAgents: step.allowedAgents,
		extensions: step.extensions,
		subagentOnlyExtensions: step.subagentOnlyExtensions,
		requiredExtensions: step.requiredExtensions,
		fast: step.fast,
		systemPrompt: acceptancePrompt ? `${step.systemPrompt ?? ""}\n${acceptancePrompt}` : step.systemPrompt ?? "",
		systemPromptMode: step.systemPromptMode,
		mcpDirectTools: step.mcpDirectTools,
		builtinMcpTools: step.builtinMcpTools,
		extensionBindings: normalizeExtensionBindings(step.extensionBindings)?.value,
		capabilityCeiling: step.capabilityCeiling ?? ctx.capabilityCeiling,
		cwd: step.cwd ?? ctx.cwd,
		intercomSessionName: ctx.childIntercomTarget,
		projectTrusted: ctx.projectTrusted,
		sessionName: attempt.sessionName,
		orchestratorIntercomTarget: ctx.orchestratorIntercomTarget,
		runId: ctx.id,
		childAgentName: step.agent,
		childIndex: ctx.flatIndex,
		nestedRoute: ctx.nestedRoute,
		revivedNestedScopes: step.revivedNestedScopes,
		runFanoutBudget: ctx.runFanoutBudget ? {
			...ctx.runFanoutBudget,
			...(step.runFanoutPath ? { parentPath: `${ctx.runFanoutBudget.parentPath ? `${ctx.runFanoutBudget.parentPath}/` : ""}${step.runFanoutPath}` } : {}),
		} : undefined,
		structuredOutput: attempt.structuredOutput,
		toolBudget: step.toolBudget,
		permissionRules: step.permissionRules,
		permissionAuditPath: step.permissionRules && ctx.artifactsDir
			? path.join(ctx.artifactsDir, "permission-audit", `${ctx.id}-${ctx.flatIndex}.jsonl`) : undefined,
		childWatchdog: attempt.childWatchdog,
		// registerChildWatchdog returns before reading the sink when unconfigured.
		...(attempt.childWatchdog ? { watchdogStatus: attempt.watchdogStatus } : {}),
		thinkingCeiling: step.thinkingCeiling,
		maxSubagentDepth: step.maxSubagentDepth,
		inherited: ctx.inheritedChildRuntime,
		host: "runner",
	});
}
