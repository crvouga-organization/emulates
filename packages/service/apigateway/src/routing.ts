import type { Method, Resource } from "./model.js"

export const VARIABLE_PART = /^\{([a-zA-Z0-9._-]+)\}$/
export const GREEDY_PART = /^\{([a-zA-Z0-9._-]+)\+\}$/
/** `CreateResource` path parts: a literal, `{name}` or a greedy `{name+}`. */
export const PATH_PART = /^(?:[a-zA-Z0-9._:-]+|\{[a-zA-Z0-9._-]+\+?\})$/

export type RouteMatch = {
  resource: Resource
  method: Method
  pathParameters: Record<string, string> | null
}

const decodeSegment = (segment: string) => {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/**
 * Resolve a request path against a deployed resource tree. At every level a literal path part
 * wins over a `{param}`, which wins over a greedy `{proxy+}`; a more specific branch that
 * cannot consume the rest of the path falls back to the next one. `{proxy+}` needs at least
 * one segment, so it never answers for its own parent path.
 */
export const matchResource = (
  resources: readonly Resource[],
  path: string,
): { resource: Resource; params: Record<string, string> } | undefined => {
  const root = resources.find((resource) => resource.parentId === undefined)
  if (!root) return undefined
  const children = new Map<string, Resource[]>()
  for (const resource of resources)
    if (resource.parentId !== undefined)
      children.set(resource.parentId, [...(children.get(resource.parentId) ?? []), resource])
  const segments = path.split("/").filter(Boolean).map(decodeSegment)
  const walk = (
    node: Resource,
    index: number,
    params: Record<string, string>,
  ): { resource: Resource; params: Record<string, string> } | undefined => {
    if (index === segments.length) return { resource: node, params }
    const segment = segments[index] as string
    const kids = children.get(node.id) ?? []
    const literal = kids.find((kid) => kid.pathPart === segment)
    const exact = literal ? walk(literal, index + 1, params) : undefined
    if (exact) return exact
    for (const kid of kids) {
      const name = VARIABLE_PART.exec(kid.pathPart ?? "")?.[1]
      if (name === undefined) continue
      const found = walk(kid, index + 1, { ...params, [name]: segment })
      if (found) return found
    }
    for (const kid of kids) {
      const name = GREEDY_PART.exec(kid.pathPart ?? "")?.[1]
      if (name !== undefined)
        return { resource: kid, params: { ...params, [name]: segments.slice(index).join("/") } }
    }
    return undefined
  }
  return walk(root, 0, {})
}

/** The resource's method for `httpMethod`, falling back to its `ANY` method. */
export const matchRoute = (
  resources: readonly Resource[],
  httpMethod: string,
  path: string,
): RouteMatch | undefined => {
  const found = matchResource(resources, path)
  if (!found) return undefined
  const methods = found.resource.resourceMethods ?? {}
  const method = methods[httpMethod] ?? methods.ANY
  if (!method) return undefined
  return {
    resource: found.resource,
    method,
    pathParameters: Object.keys(found.params).length ? found.params : null,
  }
}
