/** The nine tools a session uses to launch and manage child agents. */
export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
	"subagent",
	"subagent_agents",
	"subagent_status",
	"subagent_steer",
	"subagent_resume",
	"subagent_stop",
	"subagent_wait",
	"subagent_reply",
	"subagent_workflow",
]);

export function isSubagentToolName(name: unknown): boolean {
	return typeof name === "string" && SUBAGENT_TOOL_NAMES.has(name);
}
