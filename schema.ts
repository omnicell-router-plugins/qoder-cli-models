import { z, type ZodTypeAny } from 'zod';

/** JSON Schema object → the Zod raw shape `tool()` wants. Unknown keywords become `z.unknown()`. */
export function jsonSchemaToShape(schema: unknown): Record<string, ZodTypeAny> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};
  const row = schema as Record<string, unknown>;
  const props = row.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return {};
  const required = new Set(Array.isArray(row.required) ? row.required.filter((item) => typeof item === 'string') : []);
  const shape: Record<string, ZodTypeAny> = {};
  for (const [key, prop] of Object.entries(props)) {
    let parsed = jsonSchemaToZod(prop);
    if (!required.has(key)) parsed = parsed.optional();
    shape[key] = parsed;
  }
  return shape;
}

function jsonSchemaToZod(schema: unknown): ZodTypeAny {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return z.unknown();
  const row = schema as Record<string, unknown>;
  if (Array.isArray(row.enum) && row.enum.length > 0 && row.enum.every((item) => typeof item === 'string')) {
    return describe(z.enum(row.enum as [string, ...string[]]), row);
  }
  switch (row.type) {
    case 'string':
      return describe(z.string(), row);
    case 'number':
      return describe(z.number(), row);
    case 'integer':
      return describe(z.number().int(), row);
    case 'boolean':
      return describe(z.boolean(), row);
    case 'array':
      return describe(z.array(jsonSchemaToZod(row.items)), row);
    case 'object': {
      const nested = jsonSchemaToShape(row);
      const obj = Object.keys(nested).length > 0 ? z.object(nested).passthrough() : z.record(z.unknown());
      return describe(obj, row);
    }
    default:
      break;
  }
  if (Array.isArray(row.anyOf) && row.anyOf.length > 0) {
    const options = row.anyOf.map((item) => jsonSchemaToZod(item));
    if (options.length === 1) return options[0]!;
    return z.union(options as [ZodTypeAny, ZodTypeAny, ...ZodTypeAny[]]);
  }
  return describe(z.unknown(), row);
}

function describe(schema: ZodTypeAny, row: Record<string, unknown>): ZodTypeAny {
  return typeof row.description === 'string' && row.description ? schema.describe(row.description) : schema;
}
