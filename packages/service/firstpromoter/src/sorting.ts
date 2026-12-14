/** Accept the v2 OpenAPI form/explode object and the bracket notation used by clients.
 * Stable sorting preserves the collection order when all requested keys are equal. */
export function sortRows<T>(
  rows: T[],
  query: URLSearchParams,
  fields: Record<string, (row: T) => number | string>,
): boolean {
  const order: { key: (row: T) => number | string; direction: number }[] = []
  for (const [name, value] of query) {
    const field = /^sorting\[([^\]]+)\]$/.exec(name)?.[1] ?? name
    if (!Object.hasOwn(fields, field)) {
      if (name.startsWith("sorting[")) return false
      continue
    }
    const key = fields[field]
    if (!key || (value !== "asc" && value !== "desc")) return false
    order.push({ key, direction: value === "asc" ? 1 : -1 })
  }
  if (order.length)
    rows.sort((a, b) => {
      for (const { key, direction } of order) {
        const x = key(a)
        const y = key(b)
        if (x !== y) return x < y ? -direction : direction
      }
      return 0
    })
  return true
}
