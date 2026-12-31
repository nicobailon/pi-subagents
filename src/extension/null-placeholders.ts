import type { TSchema } from "typebox";
import { isRecord } from "../shared/is-record.ts";

type SchemaNode = {
	properties?: Record<string, SchemaNode>;
	items?: SchemaNode;
	required?: readonly string[];
	anyOf?: readonly SchemaNode[];
};

function normalizeValue(schema: SchemaNode, value: unknown, preserve?: readonly string[]): unknown {
	const { items } = schema;
	if (Array.isArray(value)) return items ? value.map((item) => normalizeValue(items, item)) : value;
	const object = schema.properties ? schema : schema.anyOf?.find((branch) => branch.properties);
	if (!isRecord(value) || !object?.properties) return value;
	const normalized = { ...value };
	for (const [key, propertySchema] of Object.entries(object.properties)) {
		if (!Object.hasOwn(value, key)) continue;
		if (value[key] === "null" && !object.required?.includes(key) && !preserve?.includes(key)) delete normalized[key];
		else normalized[key] = normalizeValue(propertySchema, value[key]);
	}
	return normalized;
}

/**
 * Drops exact `"null"` placeholders some providers fill into unused optional tool fields (#3285).
 * Required values, unknown fields, real JSON null, and strings that only contain "null" stay untouched.
 */
export function stripNullPlaceholders(schema: TSchema, value: Record<string, unknown>, preserve?: readonly string[]): Record<string, unknown> {
	// SAFETY: TypeBox schemas carry their JSON Schema properties on the object; callers pass plain argument objects.
	return normalizeValue(schema as SchemaNode, value, preserve) as Record<string, unknown>;
}
