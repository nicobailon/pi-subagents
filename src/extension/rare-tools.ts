import { Type, type TSchema } from "typebox";
import type { ExtensionAPI, ToolNamespace } from "@earendil-works/pi-coding-agent";
import type { DisabledFeatureSurface, SubagentSurfaceFeature } from "../shared/disabled-features.ts";
import { SubagentFlatParams } from "./schemas.ts";
import { defined, registerFronts, scriptPath, type Front, type FrontDeps } from "./typed-tools.ts";

// Rarely used tool families: not declared to the model until tool_search loads them.
export const SUBAGENTS_NAMESPACE: ToolNamespace = {
	name: "subagents",
	description: "pi-subagents: schedules, missions, worktrees and lanes, agent files, watchdog, panes, spawn budget, child commands",
};

const FLAT: Record<string, TSchema> = SubagentFlatParams.properties;

/** The flat API's schema for each field, so a rare tool checks its fields as RPC and slash callers do. */
function fields(names: readonly string[], own: Record<string, TSchema> = {}): Record<string, TSchema> {
	return Object.fromEntries(names.map((name) => [name, own[name] ?? FLAT[name]!]));
}

const ops = (values: readonly string[]) => Type.String({ enum: [...values] });
const optionalString = (description: string) => Type.Optional(Type.String({ description }));
// The project folder an action reads files from and resolves relative paths against; default: the session's.
const cwd = Type.Optional(Type.String());
const opActions = (prefix: string, values: readonly string[]) => Object.fromEntries(values.map((op) => [op, `${prefix}${op}`]));

interface Family {
	name: string;
	/** The feature whose removal removes this tool; none for tools every session keeps. */
	feature?: SubagentSurfaceFeature;
	description: string;
	/** Old action per op value. */
	actions: Record<string, string>;
	properties: Record<string, TSchema>;
	call?(params: Record<string, unknown>, action: string): Record<string, unknown>;
	scriptRefusal?: Front["scriptRefusal"];
}

const SCHEDULE: Family = {
	name: "subagent_schedule",
	feature: "schedules",
	description: "Run a workflow script on a schedule. create needs a script (script, file, or with neither this reply's ```js workflow block) and one trigger: at alone (once), every alone (repeats), or every \"day\" or \"week\" with at \"HH:mm\" and timezone (\"week\" also needs on). Then list, show, history, pause, resume, run, run-due or delete by id.",
	actions: opActions("schedule.", ["create", "list", "show", "history", "pause", "resume", "run", "run-due", "delete"]),
	properties: fields(["id", "name", "script", "file", "args", "cwd", "at", "every", "on", "timezone", "catchUp", "overlap", "sessionOnly", "quiet", "missionId", "baseRef", "timeoutMs"], {
		id: optionalString("Schedule id."),
		script: optionalString("Workflow script source."),
		file: optionalString("Workflow script path."),
		cwd,
		at: optionalString("Once: \"+10m\" or an ISO time with offset. With every \"day\"/\"week\": \"HH:mm\"."),
		every: optionalString("\"30m\", \"6h\", \"2d\", \"2w\"; or \"day\"/\"week\" with at and timezone."),
		on: Type.Optional(Type.Array(Type.String({ enum: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] }), { minItems: 1, description: "Days, for every \"week\" only." })),
		timezone: optionalString("\"UTC\" or an IANA name such as \"Europe/Berlin\"; for every \"day\"/\"week\" only."),
		missionId: optionalString("Mission to attach each run to."),
		baseRef: optionalString("Git ref that worktree children start from, such as HEAD or refs/heads/main."),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 1, description: "Deadline for each run." })),
	}),
	call: ({ script, file, ...rest }, action) => defined({
		...rest,
		action,
		workflow: typeof file === "string" ? scriptPath(file) : action === "schedule.create" && script === undefined ? true : undefined,
		workflowScript: script,
	}),
};

const MISSION: Family = {
	name: "subagent_mission",
	feature: "missions",
	description: "Track a goal across runs: create with mission {title}; list; show, update (missionUpdate), resolve-decision (id, summary), attach-run (runId) or close by missionId.",
	actions: opActions("mission.", ["create", "list", "show", "update", "resolve-decision", "attach-run", "close"]),
	properties: fields(["missionId", "mission", "missionUpdate", "missionStatus", "missionScope", "id", "runId", "runMode", "runStatus", "agent", "summary", "cwd"], {
		cwd,
		missionId: optionalString("Mission id."),
		mission: Type.Optional(Type.Unsafe({ type: "object", additionalProperties: true, description: "create: {title, objective?, labels?}." })),
		missionUpdate: Type.Optional(Type.Unsafe({ type: "object", additionalProperties: true, description: "Mission patch." })),
		id: optionalString("resolve-decision: the decision's id."),
		runId: optionalString("Run id to attach."),
		summary: optionalString("resolve-decision: the answer. close: a closing note."),
	}),
};

const LANE: Family = {
	name: "subagent_lane",
	feature: "lane-management",
	description: "Read or record a parallel lane's outcome in its handoff manifest: status, recordMerge, recordSupersession. Each takes laneId and handoffPath.",
	actions: opActions("lane.", ["status", "recordMerge", "recordSupersession"]),
	properties: fields(["handoffPath", "laneId", "merge", "supersession", "cwd"], {
		cwd,
		merge: Type.Optional(Type.Unsafe({ type: "object", additionalProperties: true, description: "recordMerge: {prNumber, reviewedHead, mergeCommit, treeEquivalent: true|false|\"unknown\", postMergeChecks: \"recorded\"|\"unknown\", attestedBy, attestedAt}." })),
		supersession: Type.Optional(Type.Unsafe({ type: "object", additionalProperties: true, description: "recordSupersession: {supersededBy, attestedBy, attestedAt}." })),
	}),
};

const WORKTREE: Family = {
	name: "subagent_worktree",
	feature: "lane-management",
	description: "Clean up subagent git worktrees (cleanup: mode plan, then apply with repo and the reviewed planId) or discard a lane's worktree by handoffPath.",
	actions: opActions("worktree.", ["cleanup", "discard"]),
	properties: fields(["repo", "mode", "planId", "handoffPath", "cwd"], { mode: Type.Optional(Type.String({ enum: ["plan", "apply"] })), cwd }),
};

const AGENT_EDIT: Family = {
	name: "subagent_agent_edit",
	feature: "agent-management",
	description: "Write agent files. create: config with name and description (both needed), scope \"user\" (default) or \"project\", systemPrompt, model, and tools or skills as one comma-separated string (\"read, bash\"). update: agent and the config fields to change. delete, eject, disable, enable or reset by agent.",
	actions: opActions("", ["create", "update", "delete", "eject", "disable", "enable", "reset"]),
	properties: fields(["agent", "config", "agentScope", "cwd"], { cwd }),
};

const REFINE: Family = {
	name: "subagent_refine",
	feature: "agent-management",
	description: "Improve an agent's prompt from its past runs (refine), show the proposal, or roll it back.",
	actions: { refine: "refine", show: "refine.show", rollback: "refine.rollback" },
	properties: fields(["agent", "cwd"], { cwd }),
	scriptRefusal: () => "subagent_refine cannot run from a codemode script: it waits for a foreground reviewer child to finish.",
};

const WATCHDOG: Family = {
	name: "subagent_watchdog",
	feature: "watchdog",
	description: "The watchdog that checks runs for stalls and drift: status, check, configure, recommend-model. configure sets model and/or thinking for target main (this session, or scope user/project); target children, or child with agent, needs scope user or project.",
	actions: opActions("watchdog.", ["status", "check", "configure", "recommend-model"]),
	properties: fields(["model", "thinking", "scope", "target", "agent"], { model: optionalString("provider/id, or \"recommended\"."), agent: optionalString("With target \"child\": the agent whose watchdog to set.") }),
};

const INSPECTOR: Family = {
	name: "subagent_inspector",
	feature: "panes",
	description: "Open a run's child in a terminal pane to watch it (open, status, close by run id), or print the command that opens it (command).",
	actions: opActions("inspector.", ["open", "command", "status", "close"]),
	properties: fields(["id", "index", "focus", "cwd"], { id: optionalString("Run id."), cwd }),
};

const PROJECT: Family = {
	name: "subagent_project",
	feature: "panes",
	description: "Open an interactive Pi session for another folder in a terminal pane with a first message (open), or check (status) or close it.",
	actions: opActions("project.", ["open", "status", "close"]),
	properties: fields(["cwd", "message", "focus"], { message: optionalString("First message for the session.") }),
};

const SPAWN_BUDGET: Family = {
	name: "subagent_spawn_budget",
	feature: "spawn-budget-grants",
	description: "Ask the user to allow more child launches in this session than the configured cap.",
	actions: { "grant-spawn-budget": "grant-spawn-budget" },
	properties: { additional: Type.Integer({ minimum: 1 }) },
};

const CHILD_COMMAND: Family = {
	name: "subagent_child_command",
	description: "A long command a child started with subagent_command: status, yield (the child goes on while it runs), cancel.",
	actions: opActions("command.", ["status", "yield", "cancel"]),
	properties: fields(["id", "index", "toolCallId"], { id: optionalString("Run id.") }),
};

const DISMISS: Family = {
	name: "subagent_dismiss",
	description: "Close the panes finished pane-placed children left open (their runs stay resumable), or clear a recovered workflow.",
	actions: { dismiss: "dismiss" },
	properties: { ids: Type.Array(Type.String(), { minItems: 1 }) },
	call: ({ ids }, action) => ({ action, id: ids }),
};

const FAMILIES: readonly Family[] = [SCHEDULE, MISSION, LANE, WORKTREE, AGENT_EDIT, REFINE, WATCHDOG, INSPECTOR, PROJECT, SPAWN_BUDGET, CHILD_COMMAND, DISMISS];

/** Every rare tool's name, whichever of them this session's config keeps. */
export const RARE_TOOL_NAMES: ReadonlySet<string> = new Set(FAMILIES.map((family) => family.name));

function front(family: Family): Front {
	const opValues = Object.keys(family.actions);
	const single = opValues.length === 1;
	return {
		name: family.name,
		description: family.description,
		parameters: Type.Object(single ? family.properties : { op: ops(opValues), ...family.properties }, { additionalProperties: false }),
		exposure: "deferred",
		namespace: SUBAGENTS_NAMESPACE,
		...(family.scriptRefusal ? { scriptRefusal: family.scriptRefusal } : {}),
		call: ({ op, ...rest }) => {
			const action = family.actions[single ? opValues[0]! : op as string]!;
			return family.call ? family.call(rest, action) : { ...rest, action };
		},
	};
}

/** The rare tools this session's config keeps. */
export function rareFronts(disabled: DisabledFeatureSurface | undefined): Front[] {
	return FAMILIES.filter((family) => !family.feature || !disabled?.features.has(family.feature)).map(front);
}

/**
 * Registers the rare tools and turns on tool_search, which finds them, in every session that has any.
 * Without Pi's tool_search (Pi started with --no-extensions, or settings removing the built-in) nothing
 * could load them, so the session declares them all from the start instead.
 * A codemode script finds and calls them without tool_search, so a session that starts with codemode
 * active does not get tool_search, and `scriptOnlyLoadout` leaves declared ones out of its requests.
 * If codemode is gone at a later run, that run gets what the session would have had without it.
 */
export function registerRareTools(pi: ExtensionAPI, deps: FrontDeps, disabled: DisabledFeatureSurface | undefined): string[] {
	const names = registerFronts(pi, rareFronts(disabled), deps);
	if (names.length === 0) return names;
	let leftOutForCodemode = false;
	const reach = (skipForCodemode: boolean) => {
		// A stand-in ExtensionAPI (the package's own test doubles) may answer with no tool list at all.
		const registered: ReturnType<ExtensionAPI["getAllTools"]> | undefined = pi.getAllTools();
		const active: string[] | undefined = pi.getActiveTools();
		if (!registered || !active) return;
		const toolSearch = registered.some((tool) => tool.name === "tool_search");
		leftOutForCodemode = skipForCodemode && toolSearch && active.includes("codemode");
		if (leftOutForCodemode) return;
		const wanted = toolSearch ? ["tool_search"] : names;
		const missing = wanted.filter((name) => !active.includes(name));
		if (missing.length > 0) pi.setActiveTools([...active, ...missing]);
	};
	pi.on("session_start", () => reach(true));
	pi.on("before_agent_start", () => {
		if (leftOutForCodemode && !pi.getActiveTools().includes("codemode")) reach(false);
	});
	return names;
}
