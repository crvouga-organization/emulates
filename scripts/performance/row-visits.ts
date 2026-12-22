type Heap = { readonly count: number; at(position: number): unknown; toArray(): unknown }
type Observer = { build(heap: Heap): void; follow(): void; reach(): number }
export type StoredTable = {
  derive(name: string, create: () => Observer, context: undefined): Observer
  serializationRows(): readonly unknown[][]
}

/**
 * Count rows read from the Postgres engine's storage, whoever reads them: scans, writes and index
 * builds alike. It watches the storage's own two ways of reading. Taking `table.rows` instead
 * would hand out an array anyone may change, and the engine then stops trusting its indexes.
 */
export function watchRowVisits(table: StoredTable): { visits(): number; stop(): void } {
  let prototype: Heap | undefined
  table.derive(
    "performance-probe",
    () => ({
      build(heap) {
        prototype = Object.getPrototypeOf(heap) as Heap
      },
      follow() {},
      reach: () => 0,
    }),
    undefined,
  )
  if (!prototype) throw new Error("Missing row storage for the work-count probe")
  const storage = prototype
  const { at, toArray } = storage
  let visits = 0
  storage.at = function (position) {
    visits++
    return at.call(this, position)
  }
  storage.toArray = function () {
    visits += this.count
    return toArray.call(this)
  }
  return {
    visits: () => visits,
    stop() {
      storage.at = at
      storage.toArray = toArray
    },
  }
}

/** Count entries copied in bulk between maps and between arrays as long as a table. */
export function watchCopies(rows: number): {
  hashEntries(): number
  rowReferences(): number
  stop(): void
} {
  const NativeMap = globalThis.Map
  const { slice } = Array.prototype
  let hashEntries = 0
  let rowReferences = 0
  globalThis.Map = class<K, V> extends NativeMap<K, V> {
    constructor(entries?: Iterable<readonly [K, V]> | null) {
      if (entries instanceof NativeMap) hashEntries += entries.size
      super(entries)
    }
  } as MapConstructor
  Array.prototype.slice = function (from, to) {
    const copy = slice.call(this, from, to)
    if (copy.length >= rows / 2) rowReferences += copy.length
    return copy
  }
  return {
    hashEntries: () => hashEntries,
    rowReferences: () => rowReferences,
    stop() {
      globalThis.Map = NativeMap
      Array.prototype.slice = slice
    },
  }
}
