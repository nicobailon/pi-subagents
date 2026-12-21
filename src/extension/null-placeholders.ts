import type { TSchema } from "typebox";

type SchemaNode = {
	properties?: Record<string, SchemaNode>;
	items?: SchemaNode;
	required?: readonly string[];
	anyOf?: readonly SchemaNode[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectSchema(schema: SchemaNode): SchemaNode | undefined {
	return schema.properties ? schema : schema.anyOf?.find((branch) => branch.properties);
}

function normalizeValue(schema: SchemaNode, value: unknown, preserve?: readonly string[]): unknown {
	if (Array.isArray(value)) {
		if (!schema.items) return value;
		let normalized: unknown[] | undefined;
		for (let index = 0; index < value.length; index++) {
			const next = normalizeValue(schema.items, value[index]);
			if (next !== value[index]) (normalized ??= [...value])[index] = next;
		}
		return normalized ?? value;
	}
	if (!isRecord(value)) return value;
	const object = objectSchema(schema);
	if (!object?.properties) return value;
	let normalized: Record<string, unknown> | undefined;
	for (const [key, propertySchema] of Object.entries(object.properties)) {
		if (!Object.hasOwn(value, key)) continue;
		const current = value[key];
		if (current === "null" && !object.required?.includes(key) && !preserve?.includes(key)) {
			delete (normalized ??= { ...value })[key];
			continue;
		}
		const next = normalizeValue(propertySchema, current);
		if (next !== current) (normalized ??= { ...value })[key] = next;
	}
	return normalized ?? value;
}

/**
 * Drops exact `"null"` placeholders some providers fill into unused optional tool fields (#3285).
 * Required values, unknown fields, real JSON null, and strings that only contain "null" stay untouched.
 */
export function stripNullPlaceholders(schema: TSchema, value: Record<string, unknown>, preserve?: readonly string[]): Record<string, unknown> {
	// SAFETY: TypeBox schemas carry their JSON Schema properties on the object; callers pass plain argument objects.
	return normalizeValue(schema as SchemaNode, value, preserve) as Record<string, unknown>;
}
