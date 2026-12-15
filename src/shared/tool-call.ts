/** Tools a reply, notice, error or hint can tell the model to call. */
export type SubagentToolCallName =
	| "subagent"
	| "subagent_agents"
	| "subagent_status"
	| "subagent_steer"
	| "subagent_resume"
	| "subagent_stop"
	| "subagent_wait"
	| "subagent_reply"
	| "subagent_workflow"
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

export function waitCall(fields: ToolCallFields = {}): string {
	return toolCall("subagent_wait", fields);
}

export function waitForRunText(id: string): string {
	return `wait with ${waitCall({ id })}`;
}
