import { isDeepStrictEqual } from "node:util";
import type { TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import type { SubagentParamsLike } from "../runs/foreground/subagent-executor.ts";
import type { DisabledFeatureSurface } from "../shared/disabled-features.ts";
import { stripNullPlaceholders } from "./null-placeholders.ts";
import { SubagentExtraFields, SubagentFlatParams, SubagentOptionParams } from "./schemas.ts";

const optionsValidator = Compile(SubagentOptionParams);
const FLAT_FIELDS: Record<string, TSchema> = SubagentFlatParams.properties;
const EXTRA_FIELDS: Record<string, TSchema> = SubagentExtraFields;
const OPTION_PLACEHOLDER_SCHEMA: TSchema = {
	type: "object",
	properties: SubagentOptionParams.properties,
	required: ["replyTo", "to", "childId", "additional"],
};
const PLACEHOLDER_SCHEMA: TSchema = {
	type: "object",
	properties: { ...FLAT_FIELDS, ...EXTRA_FIELDS, options: OPTION_PLACEHOLDER_SCHEMA },
	// Keep targets and old-shape discriminators intact so flattening cannot turn an invalid
	// "null" into a missing value that selects a different run, request or workflow child.
	required: ["action", "workflow", "args", "id", "message", "replyTo", "to", "childId", "additional"],
};
const fieldValidators = new Map<TSchema, ReturnType<typeof Compile>>();
const fieldValidator = (schema: TSchema) => {
	let validator = fieldValidators.get(schema);
	if (!validator) fieldValidators.set(schema, validator = Compile(schema));
	return validator;
};

function checkTopLevelFields(params: Record<string, unknown>): void {
	const unknown = Object.keys(params).filter((key) => !Object.hasOwn(EXTRA_FIELDS, key) && !Object.hasOwn(FLAT_FIELDS, key));
	if (unknown.length > 0) throw new Error(`subagent: unknown field(s) ${unknown.map((key) => `'${key}'`).join(", ")}`);
	const errors = Object.entries(params).flatMap(([key, value]) => {
		const validator = fieldValidator(EXTRA_FIELDS[key] ?? FLAT_FIELDS[key]!);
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
	params = stripNullPlaceholders(PLACEHOLDER_SCHEMA, params);
	const { options, ...topLevel } = params;
	checkTopLevelFields(topLevel);
	if (options === undefined) return topLevel;
	if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("subagent: options must be an object.");
	const entries = Object.entries(options);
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
