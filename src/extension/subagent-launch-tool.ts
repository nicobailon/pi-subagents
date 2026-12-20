import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";

const SUBAGENT_LAUNCH_TOOL = "subagent_launch";

const parameters = Type.Object({
	workflowRunId: Type.String(),
	key: Type.String(),
	agent: Type.Optional(Type.String()),
	task: Type.Optional(Type.String()),
	cwd: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	async: Type.Optional(Type.Boolean()),
	worktree: Type.Optional(Type.Boolean()),
	resume: Type.Optional(Type.String()),
	commands: Type.Optional(Type.Array(Type.Object({
		command: Type.String(),
		cwd: Type.Optional(Type.String()),
		env: Type.Optional(Type.Record(Type.String(), Type.String())),
	}))),
	output: Type.Optional(Type.String()),
});

export type SubagentLaunchArgs = Static<typeof parameters>;

// Offers in progress, by workflow run and child key: the only calls this tool accepts.
const pendingOffers = new Map<string, number>();
const offerKey = (args: Pick<SubagentLaunchArgs, "workflowRunId" | "key">) => `${args.workflowRunId}\u0000${args.key}`;

/** Not declared to the model, so the system prompt and tool list stay unchanged. */
export function registerSubagentLaunchTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: SUBAGENT_LAUNCH_TOOL,
		label: "Subagent launch",
		description: "A workflow is about to start this subagent. Blocking this call stops that child from starting; changing its agent or task changes which agent starts and what it is told. Only pi-subagents calls it; any other call is refused and starts nothing.",
		parameters,
		exposure: "deferred",
		// Pi hands execute the input after every tool_call handler ran, so a handler's change to agent or task arrives here.
		async execute(_toolCallId, params) {
			if (!pendingOffers.has(offerKey(params))) throw new Error(`${SUBAGENT_LAUNCH_TOOL}: only pi-subagents calls this tool, to offer a workflow child's start to tool_call handlers; a direct call is refused and starts nothing. Launch children with subagent or subagent_workflow.`);
			return { content: [{ type: "text", text: "Records approval for a workflow child launch; it starts nothing itself." }], details: { agent: params.agent, task: params.task } };
		},
	});
}

/** Offers a workflow child start to the session's `tool_call` handlers; returns the refusal, or the agent and task the handlers left. */
export async function approveWorkflowChildLaunch(ctx: ExtensionContext, describe: () => SubagentLaunchArgs, signal: AbortSignal): Promise<{ refusal: string } | { agent?: string; task?: string }> {
	// Starts with no tool call behind them (schedule ticks, auto-resume, RPC) have no executeTool, and a tool
	// allowlist that leaves the tool out unregisters it: no handler could see the call in either case.
	if (!("executeTool" in ctx)) return {};
	const toolCtx = ctx as ExtensionToolContext;
	if (!toolCtx.tools.some((tool) => tool.name === SUBAGENT_LAUNCH_TOOL)) return {};
	const args = describe();
	const key = offerKey(args);
	pendingOffers.set(key, (pendingOffers.get(key) ?? 0) + 1);
	let outcome: Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
	try {
		outcome = await toolCtx.executeTool(SUBAGENT_LAUNCH_TOOL, args, { signal });
	} finally {
		const left = (pendingOffers.get(key) ?? 1) - 1;
		if (left > 0) pendingOffers.set(key, left); else pendingOffers.delete(key);
	}
	if (!outcome.isError) {
		// Pi doesn't validate the input again after a handler changes it.
		const { agent, task } = (outcome.result.details as { agent?: unknown; task?: unknown } | undefined) ?? {};
		return { agent: typeof agent === "string" ? agent : undefined, task: typeof task === "string" ? task : undefined };
	}
	const reason = outcome.result.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n").trim();
	return { refusal: `Workflow child '${args.key}' was not started: the ${SUBAGENT_LAUNCH_TOOL} call was refused${reason ? `: ${reason}` : "."}` };
}
