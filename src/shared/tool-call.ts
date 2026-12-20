/** The nine tools a session uses to launch and manage child agents. */
const CORE_TOOL_NAMES = ["subagent", "subagent_agents", "subagent_status", "subagent_steer", "subagent_resume", "subagent_stop", "subagent_wait", "subagent_reply", "subagent_workflow"] as const;

export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set(CORE_TOOL_NAMES);

export function isSubagentToolName(name: unknown): boolean {
	return typeof name === "string" && SUBAGENT_TOOL_NAMES.has(name);
}

/** Tools a reply, notice, error or hint can tell the model to call. */
type SubagentToolCallName =
	| typeof CORE_TOOL_NAMES[number]
	| "subagent_schedule"
	| "subagent_mission"
	| "subagent_lane"
	| "subagent_worktree"
	| "subagent_agent_edit"
	| "subagent_refine"
	| "subagent_watchdog"
	| "subagent_inspector"
	| "subagent_project"
	| "subagent_spawn_budget"
	| "subagent_child_command"
	| "subagent_dismiss";

/** A field the model fills in itself, written as shorthand: `{message}`. */
export const FILL_IN: unique symbol = Symbol("fill-in");

export type ToolCallFields = Readonly<Record<string, string | number | boolean | readonly string[] | typeof FILL_IN | undefined>>;

/** The one written shape of a tool call in any text: `subagent_status({id:"a1b2c3d4"})`. Undefined fields are left out. */
export function toolCall(name: SubagentToolCallName, fields: ToolCallFields = {}): string {
	const parts = Object.entries(fields).flatMap(([key, value]) => {
		if (value === undefined) return [];
		return [value === FILL_IN ? key : `${key}:${JSON.stringify(value)}`];
	});
	return `${name}({${parts.join(", ")}})`;
}
