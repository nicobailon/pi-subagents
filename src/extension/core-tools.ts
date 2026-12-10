import { Type, type TSchema } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import type { DisabledFeatureSurface } from "../shared/disabled-features.ts";
import { closestMatch } from "../shared/edit-distance.ts";
import type { Details } from "../shared/types.ts";
import { defined, scriptPath, type Front } from "./typed-tools.ts";

// The nine tools a session launches and manages child agents with. A fork child sends its parent's
// declarations, so parent and children register these definitions unchanged.

const str = (description?: string) => Type.Optional(Type.String(description ? { description } : {}));
const bool = (description?: string) => Type.Optional(Type.Boolean(description ? { description } : {}));
const index = Type.Optional(Type.Integer({ minimum: 0 }));
const timeoutMs = Type.Optional(Type.Integer({ minimum: 1 }));
const object = (description?: string) => Type.Optional(Type.Unsafe<Record<string, unknown>>({ type: "object", ...(description ? { description } : {}) }));
const strict = (properties: Record<string, TSchema>) => Type.Object(properties, { additionalProperties: false });
const childLabel = Type.Optional(Type.String({ minLength: 1, maxLength: 80 }));

const TASK = strict({ agent: Type.String(), task: Type.String(), cwd: str(), model: str(), label: childLabel });

const LAUNCH = strict({
	agent: str("Agent name: scout reads, worker edits, reviewer reviews; subagent_agents lists all"),
	task: str("The child starts cold: goal, paths, what to return"),
	tasks: Type.Optional(Type.Array(TASK, { minItems: 1 })),
	cwd: str(),
	model: str(),
	context: Type.Optional(Type.String({ enum: ["fresh", "fork"], description: "fork: the child gets this chat" })),
	worktree: bool("Own git worktree from a clean checkout; one writer per folder"),
	output: Type.Optional(Type.Union([Type.String(), Type.Boolean()], { description: "Report file; false: none" })),
	label: childLabel,
	timeoutMs,
	async: bool("Omit: runs in the background. false: waits for the result here (not from codemode scripts)"),
	options: object("Rare launch fields: docs/tool-reference.md"),
});

/** Launch fields the model passes in `subagent.options`; `chain` only replaces workflow scripts. */
const LAUNCH_OPTION_KEYS = ["acceptance", "agentContract", "agentScope", "artifacts", "baseRef", "chatProgress", "checkpointBeforeDeadlineMs", "control", "extensionBindings", "fast", "gate", "includeProgress", "lane", "machine", "maxOutput", "mission", "missionId", "outputMode", "outputSchema", "requireLauncher", "sessionDir", "share", "skill", "toolBudget", "toolTimeoutMs", "usageBudget"];
// `tasks` runs as the named workflow "parallel", which takes these two.
const TASKS_OPTION_KEYS = ["globalConcurrencyLimit", "reuseFrom"];
// A workflow's own deadline, its report file and the defaults its children start with.
const WORKFLOW_DEFAULT_KEYS = ["timeoutMs", "model", "output", "context", "label"];
const WORKFLOW_OPTION_KEYS = ["reuseFrom", "globalConcurrencyLimit", "maxSubagentSpawnsPerRun", "preflight", ...WORKFLOW_DEFAULT_KEYS, ...LAUNCH_OPTION_KEYS];
// Every field the executor reads when it continues a run.
const RESUME_OPTION_KEYS = ["model", "timeoutMs", "output", "async", "worktree", "baseRef", "acceptance", "toolBudget", "usageBudget", "machine", "context", "skill", "agentScope", "artifacts", "maxOutput", "share", "agentContract", "fast", "control", "outputSchema", "outputMode", "lane"];

function checkOptions(tool: string, options: unknown, valid: readonly string[]): Record<string, unknown> | undefined {
	if (options === undefined) return undefined;
	const entries = options as Record<string, unknown>;
	const unknown = Object.keys(entries).filter((key) => !valid.includes(key));
	if (unknown.length === 0) return entries;
	const hints = unknown.map((key) => {
		const suggestion = closestMatch(key, valid);
		return `unknown options key '${key}'.${suggestion ? ` Did you mean '${suggestion}'?` : ""}`;
	});
	throw new Error(`${tool}: ${hints.join(" ")} Valid options: ${[...valid].sort().join(", ")}.`);
}

const ACTION_REFUSAL = "subagent: action was replaced by tools of its own: subagent_agents, subagent_status, subagent_steer, subagent_resume, subagent_stop, subagent_wait (not from scripts), subagent_reply.";

// What a codemode script receives from a launch: the run ids as data, so it needs no regex over the text.
const LAUNCH_RESULT = strict({ runIds: Type.Array(Type.String()), background: Type.Boolean(), text: Type.String() });

function launchResult(result: AgentToolResult<Details>): Record<string, unknown> {
	const { asyncId, runId } = result.details;
	return {
		runIds: [...new Set([asyncId, runId].filter((id): id is string => typeof id === "string" && id.length > 0))],
		background: asyncId !== undefined,
		text: result.content.map((part) => part.type === "text" ? part.text : "").join("\n"),
	};
}
const RARE_TOOLS_HINT = ' Schedules, missions, worktrees, agent files and the rest have tools of their own, such as subagent_schedule. If they are not in your tool list, find them with tool_search, by what you want to do (for example "schedule").';
const WORKFLOW_REFUSAL = "subagent: for several children at once pass tasks:[{agent, task}]; for a workflow script use subagent_workflow.";
const STRUCTURED_REFUSAL = "subagent: for several children at once pass tasks:[{agent, task}], or steps in order as options.chain.";

export interface CoreToolOptions {
	disabled?: DisabledFeatureSurface;
	/** Whether this session has the rare tools (subagent_schedule and the rest); children have none. */
	rareTools?: boolean;
}

const WAIT: Front = {
	name: "subagent_wait",
	description: "Block until runs finish; only when this turn needs the result.",
	parameters: strict({ id: str(), all: bool(), nonBlocking: bool(), stopOnAttention: bool(), timeoutMs }),
	exposure: "model-only",
	call: (params) => ({ action: "wait", ...params }),
};

/** The one tool a child that cannot launch runs gets: waiting for its own background work. */
export function waitFront(): Front {
	return WAIT;
}

function rejectMixedBatch(agent: unknown, task: unknown): void {
	const hasAgent = agent !== undefined && agent !== null;
	const hasTask = task !== undefined && task !== null;
	if (!hasAgent && !hasTask) return;
	const fields = hasAgent && hasTask ? "agent and task" : hasAgent ? "agent" : "task";
	throw new Error(`subagent: omit top-level ${fields} when passing tasks. Set agent and task inside each tasks entry.`);
}

function launchFront(options: CoreToolOptions, scripts: boolean): Front {
	return {
		name: "subagent",
		description: "Single: {agent, task}. Parallel: one {tasks: [{agent, task}, {agent, task}]} call. tasks is a JSON array, not a string. Omit top-level agent and task in a batch. Optional per child: cwd, model, label. Background completion wakes you.",
		parameters: LAUNCH,
		exposure: "direct",
		outputSchema: LAUNCH_RESULT,
		structured: launchResult,
		prepare: (params) => {
			const packed = typeof params.options === "object" && params.options !== null ? (params.options as Record<string, unknown>).action : undefined;
			const action = params.action ?? packed;
			if (action !== undefined) throw new Error(`${ACTION_REFUSAL}${options.rareTools ? RARE_TOOLS_HINT : ""}`);
			if (params.workflow !== undefined || params.args !== undefined) throw new Error(scripts ? WORKFLOW_REFUSAL : STRUCTURED_REFUSAL);
			if (typeof params.tasks === "string") throw new Error("subagent: pass tasks as a JSON array of objects, not a string.");
			if (!Array.isArray(params.tasks)) return;
			rejectMixedBatch(params.agent, params.task);
			// Reject coerced labels before Pi validates; an optional JSON null still means omitted.
			for (const [index, entry] of params.tasks.entries()) {
				if (!entry || typeof entry !== "object" || !("label" in entry)) continue;
				const { label } = entry;
				if (label !== undefined && label !== null && typeof label !== "string") throw new Error(`subagent: tasks[${index}].label must be a string; omit it if no label is needed.`);
			}
		},
		call: ({ tasks, agent, task, options: rawOptions, output, ...rest }) => {
			// A tool_call hook can still change the validated input.
			if (tasks !== undefined) rejectMixedBatch(agent, task);
			const { chain, ...launchOptions } = checkOptions("subagent", rawOptions, [...LAUNCH_OPTION_KEYS, ...TASKS_OPTION_KEYS, ...(scripts ? [] : ["chain"])]) ?? {};
			// Pi's validation leaves "false" a string here, since output also takes a path.
			const flat = { ...rest, output: output === "false" ? false : output, ...(chain !== undefined ? { chain } : {}), ...(Object.keys(launchOptions).length ? { options: launchOptions } : {}) };
			if (tasks === undefined) return defined({ agent, task, ...flat });
			return defined(scripts ? { workflow: "parallel", args: { tasks }, ...flat } : { tasks, ...flat });
		},
	};
}

const WORKFLOW: Front = {
	name: "subagent_workflow",
	description: "Run a JS workflow: await runs.run(key, {agent, task, label}); runs.all([...]) runs in parallel. Top-level await, explicit return, no nested async functions. With no script, file or name, runs this reply's ```js workflow block.",
	parameters: strict({
		script: str(),
		file: str(),
		name: str("review, run-ci or one an extension registered"),
		args: object(),
		cwd: str(),
		worktree: bool(),
		async: bool(),
		validate: bool(),
		options: object(),
	}),
	exposure: "direct",
	outputSchema: LAUNCH_RESULT,
	structured: launchResult,
	call: ({ script, file, name, validate, options, ...rest }) => {
		if ([script, file, name].filter((source) => source !== undefined).length > 1) throw new Error("subagent_workflow: pass one of script, file or name.");
		// model, output and label are top-level fields of the flat request, not options.
		const { model, output, label, ...workflowOptions } = checkOptions("subagent_workflow", options, WORKFLOW_OPTION_KEYS) ?? {};
		return defined({
			...rest,
			model,
			output: output === "false" ? false : output,
			label,
			action: validate === true ? "validate" : undefined,
			workflow: typeof file === "string" ? scriptPath(file) : name ?? (script === undefined ? true : undefined),
			workflowScript: script,
			options: Object.keys(workflowOptions).length ? workflowOptions : undefined,
		});
	},
};

/** The nine tools, without subagent_workflow when workflow scripts are disabled. */
export function coreFronts(options: CoreToolOptions = {}): Front[] {
	const scripts = !options.disabled?.features.has("workflow-scripts");
	const fronts: Front[] = [
		launchFront(options, scripts),
		{
			name: "subagent_agents",
			description: "List the agents you can launch, or describe one. Schedules, missions, worktree cleanup, agent files, lanes, watchdog, panes, spawn budgets, child commands and dismissing runs have tools of their own: find them with tool_search if not listed.",
			parameters: strict({ agent: str(), search: str(), agentScope: Type.Optional(Type.String({ enum: ["user", "project", "both"] })), cwd: str() }),
			exposure: "direct",
			call: ({ agent, ...rest }) => defined({ action: agent === undefined ? "list" : "get", agent, ...rest }),
		},
		{
			name: "subagent_status",
			description: "Show runs and child questions, or one run by id or prefix.",
			parameters: strict({ id: str(), view: Type.Optional(Type.String({ enum: ["fleet", "transcript", "children", "debug"] })), index, lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) }),
			exposure: "direct",
			call: ({ view, ...rest }) => {
				if (view === "children") return { ...rest, action: "children.list" };
				if (view === "debug") {
					if (rest.id === undefined) throw new Error('subagent_status: view "debug" needs id.');
					return { ...rest, action: "debug.run" };
				}
				return defined({ ...rest, action: "status", view });
			},
		},
		{
			name: "subagent_steer",
			description: "Redirect a running run; a finished run takes subagent_resume.",
			parameters: strict({ id: Type.String(), message: Type.String(), index, mode: Type.Optional(Type.String({ enum: ["steer", "follow_up", "auto"] })) }),
			exposure: "direct",
			call: (params) => ({ action: "steer", ...params }),
		},
		{
			name: "subagent_resume",
			description: "Continue a finished or paused run; use the new id it returns from then on. Without message it relaunches a stopped workflow.",
			parameters: strict({ id: Type.String(), message: str(), index, options: object() }),
			exposure: "direct",
			call: ({ options, ...rest }) => ({ action: "resume", ...rest, ...checkOptions("subagent_resume", options, RESUME_OPTION_KEYS) }),
		},
		{
			name: "subagent_stop",
			description: "End runs; interrupt pauses them for resume.",
			parameters: strict({ ids: Type.Array(Type.String(), { minItems: 1 }), interrupt: bool(), drain: bool(), childId: str() }),
			exposure: "direct",
			annotations: { destructiveHint: true },
			call: ({ ids, interrupt, ...rest }) => {
				const list = ids as string[];
				if (list.length > 1 && (rest.drain !== undefined || rest.childId !== undefined)) throw new Error("subagent_stop: drain and childId take a single id.");
				return { action: interrupt === true ? "interrupt" : "stop", ...rest, id: list.length === 1 ? list[0] : list };
			},
		},
		WAIT,
		{
			name: "subagent_reply",
			description: "Answer a child's question; replyTo is the id from the notice or subagent_status.",
			parameters: strict({ replyTo: Type.String(), message: Type.String(), to: str() }),
			exposure: "direct",
			call: (params) => ({ action: "reply", ...params }),
		},
	];
	if (scripts) fronts.push(WORKFLOW);
	return fronts;
}

function formatBytes(bytes: number): string {
	const units = ["B", "KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
	return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function forkNote(fork: { sessionBytes: number; folder: string; freeBytes?: number }): string {
	const free = fork.freeBytes === undefined ? "" : `; ${formatBytes(fork.freeBytes)} free on that disk`;
	return `Fork: the child got a copy of this session (${formatBytes(fork.sessionBytes)}) under ${fork.folder}${free}. Each fork adds one. Once a forked child is accepted or dropped and won't be resumed, delete its <run id> folder there; never one whose run is still active.`;
}

/** What the session knows about a launch that its reply should say. */
export interface LaunchFacts {
	liveRunsInCwd?: { cwd: string; runs: Array<{ label: string; id: string }> };
	cappedWriter?: string;
	child?: boolean;
	fork?: { sessionBytes: number; folder: string; freeBytes?: number };
}

export const CHILD_LAUNCH_FACT = "Its result does not wake you: collect it with subagent_wait before you finish.";

/** The fact lines a `subagent` launch reply ends with. */
export function launchFacts(request: SubagentParamsLike, result: AgentToolResult<Details>, facts: LaunchFacts): string[] {
	if (result.isError || request.action !== undefined) return [];
	const lines: string[] = [];
	const details = result.details;
	if (details.mode === "single" && details.runId && details.asyncId === undefined && !details.results.some((run) => run.detached)) {
		const id = details.runId.slice(0, 8);
		const state = details.results.some((run) => run.interrupted) ? "paused" : "done";
		lines.push(`Run ${id} is ${state}. To continue it: subagent_resume({id:"${id}", message})`);
	} else if (facts.child) {
		lines.push(CHILD_LAUNCH_FACT);
	}
	if (facts.fork) lines.push(forkNote(facts.fork));
	if (facts.liveRunsInCwd && facts.liveRunsInCwd.runs.length > 0) {
		const { cwd, runs } = facts.liveRunsInCwd;
		const listed = runs.slice(0, 5).map((run) => `${run.label} ${run.id}`);
		const more = runs.length > 5 ? `, +${runs.length - 5} more` : "";
		lines.push(`⚠ Also running from ${cwd}: ${listed.join(", ")}${more}.`);
	}
	if (facts.cappedWriter) lines.push(`⚠ ${facts.cappedWriter} is a writer (acceptanceRole: writer) with a toolBudget; a capped writer may stop mid-edit. Launch writers without toolBudget.`);
	return lines;
}
