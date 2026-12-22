import { coerce } from "@crvouga/emulates-service"
import type {
  CollectionRelationships,
  PayloadDoc,
  PayloadState,
  RelationshipFieldConfig,
} from "./state.js"

/** Payload CMS's default relationship population depth when `depth` is omitted. */
export const DEFAULT_DEPTH = 2

/** Upper bound to prevent accidental runaway recursion on cyclic graphs. */
export const MAX_DEPTH = 50

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

type PolyRef = { relationTo: string; value: number | string | PayloadDoc }

const isPolyRef = (value: unknown): value is PolyRef => {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 2) return false
  if (typeof value.relationTo !== "string" || !("value" in value)) return false
  const v = value.value
  return typeof v === "number" || typeof v === "string" || (isRecord(v) && "id" in v)
}

const extractId = (value: unknown): unknown =>
  isRecord(value) && (typeof value.id === "number" || typeof value.id === "string")
    ? value.id
    : value

const normalizeConfig = (
  config: RelationshipFieldConfig,
): { relationTo: string | readonly string[]; hasMany?: boolean; maxDepth?: number } => {
  if (typeof config === "object" && !Array.isArray(config)) {
    return config as {
      relationTo: string | readonly string[]
      hasMany?: boolean
      maxDepth?: number
    }
  }
  return { relationTo: config }
}

const allowedTarget = (relationTo: string | readonly string[], slug: string): boolean =>
  typeof relationTo === "string" ? relationTo === slug : relationTo.includes(slug)

const findRelatedDoc = (
  state: PayloadState,
  slug: string,
  refId: unknown,
): PayloadDoc | undefined => {
  if (typeof refId !== "number" && typeof refId !== "string") return undefined
  return state.get(slug)?.docs.find((doc) => String(doc.id) === String(refId))
}

/** Parse a `depth` query parameter with Payload's default and non-negative clamping. */
export const parseDepth = (raw: unknown, defaultDepth = DEFAULT_DEPTH): number => {
  if (raw === undefined || raw === "") return defaultDepth
  const parsed = coerce.integer(raw)
  if (!parsed.ok) return defaultDepth
  return Math.min(MAX_DEPTH, Math.max(0, parsed.value))
}

const populateConfiguredField = (
  state: PayloadState,
  value: unknown,
  config: RelationshipFieldConfig,
  remainingDepth: number,
): unknown => {
  if (value === null || value === undefined) return value
  const { relationTo, maxDepth } = normalizeConfig(config)
  const effectiveDepth =
    maxDepth !== undefined ? Math.min(remainingDepth, Math.max(0, maxDepth)) : remainingDepth

  if (Array.isArray(value)) {
    if (effectiveDepth <= 0) {
      return value.map((item) =>
        isPolyRef(item)
          ? { relationTo: item.relationTo, value: extractId(item.value) }
          : extractId(item),
      )
    }
    const populated: unknown[] = []
    for (const item of value) {
      if (isPolyRef(item)) {
        if (!allowedTarget(relationTo, item.relationTo)) continue
        const found = findRelatedDoc(state, item.relationTo, extractId(item.value))
        if (found) {
          populated.push({
            relationTo: item.relationTo,
            value: populateDoc(state, item.relationTo, found, effectiveDepth - 1),
          })
        }
      } else if (typeof relationTo === "string") {
        const found = findRelatedDoc(state, relationTo, extractId(item))
        if (found) {
          populated.push(populateDoc(state, relationTo, found, effectiveDepth - 1))
        }
      }
    }
    return populated
  }

  if (effectiveDepth <= 0) {
    return isPolyRef(value)
      ? { relationTo: value.relationTo, value: extractId(value.value) }
      : extractId(value)
  }

  if (isPolyRef(value)) {
    if (!allowedTarget(relationTo, value.relationTo)) return null
    const found = findRelatedDoc(state, value.relationTo, extractId(value.value))
    return found
      ? {
          relationTo: value.relationTo,
          value: populateDoc(state, value.relationTo, found, effectiveDepth - 1),
        }
      : null
  }

  if (typeof relationTo === "string") {
    const found = findRelatedDoc(state, relationTo, extractId(value))
    return found ? populateDoc(state, relationTo, found, effectiveDepth - 1) : null
  }

  return value
}

const populateLexicalRef = (
  state: PayloadState,
  relationTo: string,
  rawValue: unknown,
  remainingDepth: number,
): unknown => {
  const refId = extractId(rawValue)
  if (remainingDepth <= 0) return refId
  const found = findRelatedDoc(state, relationTo, refId)
  return found ? populateDoc(state, relationTo, found, remainingDepth - 1) : refId
}

const walkValue = (
  state: PayloadState,
  value: unknown,
  relationships: CollectionRelationships | undefined,
  fieldPath: string,
  remainingDepth: number,
): unknown => {
  if (value === null || value === undefined || typeof value !== "object") return value

  if (Array.isArray(value)) {
    if (value.length > 0 && value.every(isPolyRef)) {
      if (remainingDepth <= 0) {
        return value.map((item) => ({ relationTo: item.relationTo, value: extractId(item.value) }))
      }
      const populated: PolyRef[] = []
      for (const item of value) {
        const found = findRelatedDoc(state, item.relationTo, extractId(item.value))
        if (found) {
          populated.push({
            relationTo: item.relationTo,
            value: populateDoc(state, item.relationTo, found, remainingDepth - 1),
          })
        }
      }
      return populated
    }
    return value.map((item) => walkValue(state, item, relationships, fieldPath, remainingDepth))
  }

  if (!isRecord(value)) return value

  // Standalone polymorphic relationship `{ relationTo, value }`
  if (isPolyRef(value)) {
    const refId = extractId(value.value)
    if (remainingDepth <= 0) return { relationTo: value.relationTo, value: refId }
    const found = findRelatedDoc(state, value.relationTo, refId)
    return found
      ? {
          relationTo: value.relationTo,
          value: populateDoc(state, value.relationTo, found, remainingDepth - 1),
        }
      : null
  }

  // Lexical internal link node: `{ type: "link" | "autolink", fields: { linkType: "internal", doc: { relationTo, value } } }`
  if (
    (value.type === "link" || value.type === "autolink") &&
    isRecord(value.fields) &&
    isPolyRef(value.fields.doc)
  ) {
    const docRef = value.fields.doc
    const nextFields: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value.fields)) {
      if (k === "doc") {
        nextFields.doc = {
          relationTo: docRef.relationTo,
          value: populateLexicalRef(state, docRef.relationTo, docRef.value, remainingDepth),
        }
      } else {
        const nextPath = fieldPath ? `${fieldPath}.fields.${k}` : `fields.${k}`
        nextFields[k] = walkValue(state, v, relationships, nextPath, remainingDepth)
      }
    }
    const nextNode: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === "fields") {
        nextNode.fields = nextFields
      } else {
        const nextPath = fieldPath ? `${fieldPath}.${k}` : k
        nextNode[k] = walkValue(state, v, relationships, nextPath, remainingDepth)
      }
    }
    return nextNode
  }

  // Lexical relationship or upload node: `{ type: "relationship" | "upload", relationTo, value }`
  if (
    (value.type === "relationship" || value.type === "upload") &&
    typeof value.relationTo === "string" &&
    "value" in value
  ) {
    const nextNode: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === "value") {
        nextNode.value = populateLexicalRef(state, value.relationTo, v, remainingDepth)
      } else {
        const nextPath = fieldPath ? `${fieldPath}.${k}` : k
        nextNode[k] = walkValue(state, v, relationships, nextPath, remainingDepth)
      }
    }
    return nextNode
  }

  return walkObject(state, value, relationships, fieldPath, remainingDepth)
}

const walkObject = (
  state: PayloadState,
  obj: Record<string, unknown>,
  relationships: CollectionRelationships | undefined,
  prefix: string,
  remainingDepth: number,
): Record<string, unknown> => {
  const result: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(obj)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key
    const fieldConfig = relationships?.[fieldPath]
    result[key] =
      fieldConfig !== undefined
        ? populateConfiguredField(state, val, fieldConfig, remainingDepth)
        : walkValue(state, val, relationships, fieldPath, remainingDepth)
  }
  return result
}

/**
 * Populate a Payload document's relationship, upload, polymorphic, and Lexical rich-text
 * references down to `depth` levels without mutating the stored document.
 */
export const populateDoc = (
  state: PayloadState,
  slug: string,
  doc: PayloadDoc,
  depth: number,
): PayloadDoc => {
  const relationships = state.get(slug)?.relationships
  return walkObject(state, doc, relationships, "", depth) as PayloadDoc
}
