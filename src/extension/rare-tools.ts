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

interface Family {
	name: string;
	/** The feature whose removal removes this tool; none for tools every session keeps. */
	feature?: SubagentSurfaceFeature;
	description: string;
	/** Old action per op value. */
	actions: Record<string, string>;
	properties: Record<string, TSchema>;
	call?(params: Record<string, unknown>, action: string): Record<string, unknown>;
}

const SCHEDULE: Family = {
	name: "subagent_schedule",
	feature: "schedules",
	description: "Run a workflow script on a schedule: create with at, every or on; then list, show, history, pause, resume, run, run-due or delete by id. create with no script or file runs this reply's ```js workflow block.",
	actions: Object.fromEntries(["create", "list", "show", "history", "pause", "resume", "run", "run-due", "delete"].map((op) => [op, `schedule.${op}`])),
	properties: fields(["id", "name", "script", "file", "args", "cwd", "at", "every", "on", "timezone", "catchUp", "overlap", "sessionOnly", "quiet", "missionId"], {
		id: optionalString("Schedule id."),
		script: optionalString("Workflow script source."),
		file: optionalString("Workflow script path."),
		missionId: optionalString("Mission to attach each run to."),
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
	description: "Track a goal across runs: create, list, show, update, resolve-decision, attach-run, close.",
	actions: Object.fromEntries(["create", "list", "show", "update", "resolve-decision", "attach-run", "close"].map((op) => [op, `mission.${op}`])),
	properties: fields(["missionId", "mission", "missionUpdate", "missionStatus", "missionScope", "id", "runId", "runMode", "runStatus", "agent", "summary"], {
		missionId: optionalString("Mission id."),
		missionUpdate: Type.Optional(Type.Unsafe({ type: "object", additionalProperties: true, description: "Mission patch." })),
		id: optionalString("Run id."),
		runId: optionalString("Run id to attach."),
	}),
};

const FAMILIES: readonly Family[] = [SCHEDULE, MISSION];

function front(family: Family): Front {
	const opValues = Object.keys(family.actions);
	const single = opValues.length === 1;
	return {
		name: family.name,
		description: family.description,
		parameters: Type.Object(single ? family.properties : { op: ops(opValues), ...family.properties }, { additionalProperties: false }),
		exposure: "deferred",
		namespace: SUBAGENTS_NAMESPACE,
		call: ({ op, ...rest }) => {
			const action = family.actions[single ? opValues[0]! : op as string]!;
			return family.call ? family.call(rest, action) : { ...rest, action };
		},
	};
}

/** The rare tools this session's config keeps. */
/** The rare tool that took over an old action, if one did. */
export function rareToolFor(action: string): string | undefined {
	return FAMILIES.find((family) => Object.values(family.actions).includes(action))?.name;
}

/**
 * Without Pi's tool_search (Pi started with --no-extensions, or settings removing the built-in) a rare
 * tool can't be loaded, so a call in the old shape gets told how to reach it instead.
 */
export function unreachableRareToolText(action: string): string | undefined {
	const tool = rareToolFor(action);
	if (!tool) return undefined;
	return `subagent: '${action}' is done by ${tool}, a tool this session loads through Pi's tool_search, and tool_search is not registered here. Start Pi with -e builtin:tool-search (or remove the -builtin:tool-search entry from settings), or call it from a codemode script, whose searchTools() finds it too.`;
}

/** The rare tools this session's config keeps. */
export function rareFronts(disabled: DisabledFeatureSurface | undefined): Front[] {
	return FAMILIES.filter((family) => !family.feature || !disabled?.features.has(family.feature)).map(front);
}

/** Registers the rare tools and turns on tool_search, which finds them, in every session that has any. */
export function registerRareTools(pi: ExtensionAPI, deps: FrontDeps, disabled: DisabledFeatureSurface | undefined): string[] {
	const names = registerFronts(pi, rareFronts(disabled), deps);
	if (names.length === 0) return names;
	pi.on("session_start", () => {
		// A stand-in ExtensionAPI (the package's own test doubles) may answer with no tool list at all.
		const registered: ReturnType<ExtensionAPI["getAllTools"]> | undefined = pi.getAllTools();
		const active: string[] | undefined = pi.getActiveTools();
		if (!registered?.some((tool) => tool.name === "tool_search") || !active || active.includes("tool_search")) return;
		pi.setActiveTools([...active, "tool_search"]);
	});
	return names;
}
