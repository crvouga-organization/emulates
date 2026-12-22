type JsonSchemaObject = Record<string, unknown>

const isRecord = (value: unknown): value is JsonSchemaObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const FORMAT_SAMPLES: Record<string, string> = {
  "date-time": "2026-01-01T00:00:00.000Z",
  date: "2026-01-01",
  time: "00:00:00Z",
  duration: "PT0S",
  email: "fixture@example.test",
  hostname: "example.test",
  ipv4: "127.0.0.1",
  uri: "https://example.test",
  url: "https://example.test",
  uuid: "00000000-0000-4000-8000-000000000000",
}

function resolveRef(root: JsonSchemaObject, schema: JsonSchemaObject): JsonSchemaObject {
  const seen = new Set<JsonSchemaObject>()
  let current = schema
  while (typeof current.$ref === "string") {
    if (seen.has(current)) return {}
    seen.add(current)
    const ref = current.$ref
    if (ref === "#") {
      current = root
      continue
    }
    if (!ref.startsWith("#/")) return {}
    let target: unknown = root
    for (const part of ref
      .slice(2)
      .split("/")
      .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))) {
      target = isRecord(target) && Object.hasOwn(target, part) ? target[part] : undefined
    }
    if (!isRecord(target)) return {}
    current = target
  }
  return current
}

function synthesizeNode(root: JsonSchemaObject, input: unknown, depth: number): unknown {
  if (depth > 24 || !isRecord(input)) return null
  const schema = resolveRef(root, input)

  if (Object.hasOwn(schema, "const")) return schema.const
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0]
  if (Object.hasOwn(schema, "default")) return schema.default

  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined
  if (branches && branches.length > 0) {
    const nonNull = branches.find((b) => isRecord(b) && b.type !== "null") ?? branches[0]
    return synthesizeNode(root, nonNull, depth + 1)
  }

  const rawType = schema.type
  const types = Array.isArray(rawType)
    ? rawType.map(String)
    : typeof rawType === "string"
      ? [rawType]
      : isRecord(schema.properties)
        ? ["object"]
        : schema.items !== undefined
          ? ["array"]
          : ["string"]

  const primaryType = types.find((t) => t !== "null") ?? types[0]

  switch (primaryType) {
    case "null":
      return null
    case "boolean":
      return true
    case "integer":
    case "number": {
      const step =
        typeof schema.multipleOf === "number" && schema.multipleOf > 0 ? schema.multipleOf : 1
      let value = 0
      if (typeof schema.minimum === "number") value = Math.max(value, schema.minimum)
      if (typeof schema.exclusiveMinimum === "number") {
        value =
          primaryType === "integer"
            ? Math.max(value, Math.floor(schema.exclusiveMinimum) + 1)
            : Math.max(value, schema.exclusiveMinimum + step)
      }
      if (typeof schema.maximum === "number") value = Math.min(value, schema.maximum)
      if (typeof schema.exclusiveMaximum === "number") {
        value =
          primaryType === "integer"
            ? Math.min(value, Math.ceil(schema.exclusiveMaximum) - 1)
            : Math.min(value, schema.exclusiveMaximum - step)
      }
      if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
        value = Math.round(value / step) * step
      }
      return primaryType === "integer" ? Math.trunc(value) : value
    }
    case "string": {
      if (typeof schema.format === "string" && Object.hasOwn(FORMAT_SAMPLES, schema.format)) {
        return FORMAT_SAMPLES[schema.format]
      }
      const minLength =
        typeof schema.minLength === "number" && schema.minLength > 0
          ? Math.min(Math.trunc(schema.minLength), 1024)
          : 0
      const maxLength =
        typeof schema.maxLength === "number" && schema.maxLength >= 0
          ? Math.trunc(schema.maxLength)
          : undefined
      let sample = "fixture"
      if (minLength > sample.length) sample = "a".repeat(minLength)
      if (maxLength !== undefined && sample.length > maxLength) sample = sample.slice(0, maxLength)
      return sample
    }
    case "array": {
      const minItems =
        typeof schema.minItems === "number" && schema.minItems > 0
          ? Math.min(Math.trunc(schema.minItems), 32)
          : 1
      const maxItems =
        typeof schema.maxItems === "number" && schema.maxItems >= 0
          ? Math.trunc(schema.maxItems)
          : minItems
      const count = Math.min(minItems, maxItems)
      return Array.from({ length: count }, () => synthesizeNode(root, schema.items, depth + 1))
    }
    case "object": {
      const properties = isRecord(schema.properties) ? schema.properties : {}
      const required = Array.isArray(schema.required)
        ? schema.required.filter((k): k is string => typeof k === "string")
        : Object.keys(properties)
      const keys = new Set<string>([...required, ...Object.keys(properties)])
      const result: Record<string, unknown> = {}
      for (const key of keys) {
        if (Object.hasOwn(properties, key)) {
          result[key] = synthesizeNode(root, properties[key], depth + 1)
        } else {
          result[key] = "fixture"
        }
      }
      return result
    }
    default:
      return "fixture"
  }
}

/**
 * Deterministically synthesize a JSON value satisfying a JSON Schema object.
 */
export function synthesizeFromSchema(schema: Record<string, unknown>): unknown {
  return synthesizeNode(schema, schema, 0)
}
