import { isDeepStrictEqual } from "node:util";
import type { TSchema } from "typebox";
import { checkInlineAgent } from "../agents/inline-agent.ts";
import { LaunchToolNames } from "../runs/shared/launch-tools.ts";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import type { DisabledFeatureSurface } from "../shared/disabled-features.ts";
import { closestMatch } from "../shared/edit-distance.ts";
import { SubagentFlatParams, SubagentOptionParams, createSubagentParamsSchema } from "./schemas.ts";

const optionsValidator = Compile(SubagentOptionParams);
const FLAT_FIELDS: Record<string, TSchema> = SubagentFlatParams.properties;
const LAUNCH_FIELDS = "agent, task, cwd, context, model, output, label, worktree";
const fieldValidators = new Map<TSchema, ReturnType<typeof Compile>>();
const fieldValidator = (schema: TSchema) => {
	let validator = fieldValidators.get(schema);
	if (!validator) fieldValidators.set(schema, validator = Compile(schema));
	return validator;
};

function checkTopLevelFields(params: Record<string, unknown>, disabled: DisabledFeatureSurface | undefined): void {
	const modelFields: Record<string, TSchema> = createSubagentParamsSchema(disabled).properties;
	const known = (key: string) => Object.hasOwn(modelFields, key) || Object.hasOwn(FLAT_FIELDS, key);
	const unknown = Object.keys(params).filter((key) => !known(key));
	if (unknown.length > 0) {
		const hints = unknown.map((key) => {
			const suggestion = closestMatch(key, [...new Set([...Object.keys(modelFields), ...Object.keys(FLAT_FIELDS)])]);
			return `unknown field '${key}'.${suggestion ? ` Did you mean '${suggestion}'?` : ""}`;
		});
		throw new Error(`subagent: ${hints.join(" ")} Launch fields: ${LAUNCH_FIELDS}. Every field: docs/tool-reference.md.`);
	}
	const errors = Object.entries(params).filter(([key]) => key !== "action").flatMap(([key, value]) => {
		const validator = fieldValidator(modelFields[key] ?? FLAT_FIELDS[key]!);
		if (validator.Check(value)) return [];
		const error = [...validator.Errors(value)][0];
		return [`'${key}${error?.instancePath.replaceAll("/", ".") ?? ""}' ${error?.message ?? "is invalid"} (got ${JSON.stringify(value)?.slice(0, 80)})`];
	});
	if (errors.length > 0) throw new Error(`subagent: ${errors.slice(0, 4).join("; ")}.`);
}

/**
 * Lowers a typed tool's call into the flat params the executor reads: checks its fields against the
 * flat API's schemas and moves the keys of `options` to the top level.
 */
export function flattenSubagentToolOptions(params: Record<string, unknown>, disabled?: DisabledFeatureSurface): SubagentParamsLike {
	const { options, ...topLevel } = params;
	const inlineAgent = typeof topLevel.agent === "object" ? topLevel.agent : undefined;
	if (inlineAgent !== undefined) {
		checkInlineAgent(inlineAgent);
		topLevel.agent = inlineAgent.name;
	}
	const request = mergeOptions(topLevel, options, disabled);
	if (inlineAgent === undefined) return request;
	if (request.tasks || request.chain || request.action || request.workflow || request.tools !== undefined) {
		throw new Error("subagent: pass one inline agent with its own tools, without options.tools, tasks or a workflow.");
	}
	return { ...request, inlineAgent };
}

function mergeOptions(topLevel: Record<string, unknown>, options: unknown, disabled?: DisabledFeatureSurface): SubagentParamsLike {
	checkTopLevelFields(topLevel, disabled);
	if (options === undefined) return topLevel;
	if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("subagent: options must be an object.");
	const entries = Object.entries(options);
	const disabledKey = entries.find(([key]) => disabled?.params.has(key))?.[0];
	if (disabledKey) throw new Error(`subagent option 'options.${disabledKey}' is disabled by config ${disabled!.params.get(disabledKey)}.`);
	if ("tools" in options && !Value.Check(LaunchToolNames, options.tools)) throw new Error("subagent: options.tools must be a nonempty array of tool names.");
	// Some providers send nested scalars as strings.
	const converted = Value.Convert(SubagentOptionParams, structuredClone(options));
	if (!optionsValidator.Check(converted)) {
		const errors = [...optionsValidator.Errors(converted)].slice(0, 4).map((error) => `options${error.instancePath.replaceAll("/", ".")} ${error.message}`);
		throw new Error(`subagent: ${errors.join("; ")}.`);
	}
	const conflicts = Object.entries(converted).filter(([key, value]) => topLevel[key] !== undefined && !isDeepStrictEqual(topLevel[key], value)).map(([key]) => `'${key}'`);
	if (conflicts.length > 0) throw new Error(`subagent: ${conflicts.join(", ")} given both at the top level and in options with different values; give each once.`);
	return { ...topLevel, ...converted } as SubagentParamsLike;
}
