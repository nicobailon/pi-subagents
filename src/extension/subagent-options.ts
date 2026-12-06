import { isDeepStrictEqual } from "node:util";
import type { TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import type { DisabledFeatureSurface } from "../shared/disabled-features.ts";
import { closestMatch } from "../shared/edit-distance.ts";
import { SUBAGENT_OPTION_KEYS, SubagentFlatParams, SubagentOptionParams, createSubagentParamsSchema } from "./schemas.ts";

const optionKeys = new Set(SUBAGENT_OPTION_KEYS);
const ALIAS_HINTS: Record<string, string> = { runId: "id (top-level)", maxRuntimeMs: "options.timeoutMs", isolation: "worktree (top-level)" };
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
		throw new Error(`subagent: ${hints.join(" ")} Launch fields: ${LAUNCH_FIELDS}. Every field: subagent({action:"guide", topic:"tool-reference/parameter-reference"}).`);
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
	checkTopLevelFields(topLevel, disabled);
	if (options === undefined) return topLevel;
	if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("subagent: options must be an object.");
	const entries = Object.entries(options);
	const enabledKeys = SUBAGENT_OPTION_KEYS.filter((key) => !disabled?.params.has(key));
	const unknown = entries.map(([key]) => key).filter((key) => !optionKeys.has(key));
	if (unknown.length > 0) {
		const fields = Object.keys(createSubagentParamsSchema(disabled).properties);
		const hints = unknown.map((key) => {
			if (Object.hasOwn(ALIAS_HINTS, key)) return `unknown options key '${key}'; use ${ALIAS_HINTS[key]}.`;
			if (fields.includes(key)) return `'${key}' is a top-level field, not an option.`;
			const suggestion = closestMatch(key, enabledKeys);
			return `unknown options key '${key}'.${suggestion ? ` Did you mean '${suggestion}'?` : ""}`;
		});
		throw new Error(`subagent: ${hints.join(" ")} Valid options: ${enabledKeys.sort().join(", ")}.`);
	}
	const disabledKey = entries.find(([key]) => disabled?.params.has(key))?.[0];
	if (disabledKey) throw new Error(`subagent option 'options.${disabledKey}' is disabled by config ${disabled!.params.get(disabledKey)}.`);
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
