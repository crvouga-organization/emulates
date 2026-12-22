/**
 * One collection's records in memory, in sequence order.
 *
 * The records sit in short leaves. A write copies the leaf it changes and the list of leaves, and
 * only when a {@link RowsVersion} still needs the old ones. So keeping a version costs nothing up
 * front, and comparing two versions looks only at the leaves they do not share.
 */

/** A record as `emulates_records` holds it: `value` is the JSON text of `{seq, value}`. */
export type RecordRow = { collection: string; id: string; seq: number; value: string }

/** What the text of a record says. `value` belongs to the service. */
export type RecordDocument = { seq: number; value: unknown }

/** Longer texts are parsed each time instead of being held in memory twice. */
const KEEP_PARSED_BELOW = 16_384

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null

const freezeDeep = <T>(root: T): T => {
  const pending: unknown[] = [root]
  while (pending.length > 0) {
    const next = pending.pop()
    if (!isObject(next)) continue
    Object.freeze(next)
    for (const each of Object.values(next)) if (isObject(each)) pending.push(each)
  }
  return root
}

/** A copy the caller may change. Only for parsed JSON; about three times faster than parsing it. */
const copyJson = (value: object, depth = 0): object => {
  // Deeper than any real record: leave it to the parser, which does not use this stack.
  if (depth > 100) return JSON.parse(JSON.stringify(value)) as object
  if (Array.isArray(value)) {
    const copy: unknown[] = value.slice()
    for (let index = 0; index < copy.length; index++) {
      const each = copy[index]
      if (isObject(each)) copy[index] = copyJson(each, depth + 1)
    }
    return copy
  }
  const copy: Record<string, unknown> = { ...value }
  for (const key in copy) {
    const each = copy[key]
    if (isObject(each) && Object.hasOwn(copy, key)) copy[key] = copyJson(each, depth + 1)
  }
  return copy
}

/** A record in memory. It never changes: a write makes a new one, so versions can share it. */
export class StoredRow {
  readonly row: RecordRow
  private parsed: RecordDocument | undefined
  private wasRead = false

  constructor(row: RecordRow) {
    this.row = Object.freeze(row)
  }

  /** The document every reader shares. Deeply frozen: a caller that changes it throws. */
  view(): RecordDocument {
    if (this.parsed) return this.parsed
    const parsed = freezeDeep(JSON.parse(this.row.value) as RecordDocument)
    if (this.row.value.length < KEEP_PARSED_BELOW) this.parsed = parsed
    return parsed
  }

  /** A document of the caller's own. */
  read(): RecordDocument {
    if (!this.parsed && !this.wasRead) {
      // Most records are read once or never, so only a second read is worth keeping a copy for.
      this.wasRead = true
      return JSON.parse(this.row.value) as RecordDocument
    }
    const shared = this.view()
    return isObject(shared) ? (copyJson(shared) as RecordDocument) : shared
  }
}

const LEAF_ROWS = 64

type Leaf = { owner: object; rows: StoredRow[] }

/** The records as they were at one moment. */
export type RowsVersion = { readonly leaves: readonly Leaf[]; readonly size: number }

const NO_ROWS: RowsVersion = Object.freeze({ leaves: [], size: 0 })

const sameRow = (left: StoredRow, right: StoredRow): boolean =>
  left === right || (left.row.seq === right.row.seq && left.row.value === right.row.value)

/** The records to write and the ids to delete to turn `from` into `to`. */
export const rowChanges = (
  from: RowsVersion = NO_ROWS,
  to: RowsVersion = NO_ROWS,
): { put: StoredRow[]; remove: string[] } => {
  if (from === to) return { put: [], remove: [] }
  // A few writes leave most leaves where they are, so first pass over those at both ends.
  const [old, now] = [from.leaves, to.leaves]
  let [start, end, nowEnd] = [0, old.length, now.length]
  while (start < end && start < nowEnd && old[start] === now[start]) start++
  while (end > start && nowEnd > start && old[end - 1] === now[nowEnd - 1]) {
    end--
    nowEnd--
  }
  const shared = new Set(old.slice(start, end))
  const added: StoredRow[] = []
  for (const leaf of now.slice(start, nowEnd)) if (!shared.delete(leaf)) added.push(...leaf.rows)
  // What is left in `shared` is only in `from`. An id is in one leaf, so it cannot be in both.
  const before = new Map<string, StoredRow>()
  for (const leaf of shared) for (const each of leaf.rows) before.set(each.row.id, each)
  const put: StoredRow[] = []
  for (const each of added) {
    const held = before.get(each.row.id)
    if (held) before.delete(each.row.id)
    if (!held || !sameRow(held, each)) put.push(each)
  }
  return { put, remove: [...before.keys()] }
}

/** Two records of one collection share a sequence number, so their order is not defined here. */
export class SharedSequenceError extends Error {}

export class Rows {
  private owner: object = {}
  private leaves: Leaf[] = []
  private leavesOwner: object = this.owner
  private kept: RowsVersion | undefined
  private byId = new Map<string, StoredRow>()

  /**
   * @param rows records in sequence order, each id once.
   * @throws {SharedSequenceError}
   */
  static from(rows: readonly StoredRow[]): Rows {
    const made = new Rows()
    for (let at = 0; at < rows.length; at += LEAF_ROWS)
      made.leaves.push({ owner: made.owner, rows: rows.slice(at, at + LEAF_ROWS) })
    let last = Number.NEGATIVE_INFINITY
    for (const each of rows) {
      if (!(each.row.seq > last)) throw new SharedSequenceError()
      last = each.row.seq
      made.byId.set(each.row.id, each)
    }
    return made
  }

  get size(): number {
    return this.byId.size
  }

  get(id: string): StoredRow | undefined {
    return this.byId.get(id)
  }

  /** The records as they are now, which later writes leave alone. */
  version(): RowsVersion {
    if (!this.kept) {
      this.kept = Object.freeze({ leaves: this.leaves, size: this.size })
      this.owner = {}
    }
    return this.kept
  }

  /** Become `target`; `changes` is what {@link rowChanges} says it takes. */
  become(target: RowsVersion, changes: { put: StoredRow[]; remove: string[] }): void {
    for (const id of changes.remove) this.byId.delete(id)
    for (const each of changes.put) this.byId.set(each.row.id, each)
    // The leaves belong to `target`, so the next write copies what it touches.
    this.owner = {}
    this.leaves = target.leaves as Leaf[]
    this.kept = target
  }

  /** @throws {SharedSequenceError} when another record has this sequence number. Nothing changes. */
  put(next: StoredRow): void {
    const old = this.byId.get(next.row.id)
    if (old?.row.seq === next.row.seq) {
      const { leaf, at } = this.find(next.row.seq)
      this.writable(leaf).rows[at] = next
    } else {
      const { leaf, at } = this.find(next.row.seq)
      if (this.leaves[leaf]?.rows[at]?.row.seq === next.row.seq) throw new SharedSequenceError()
      this.insert(leaf, at, next)
      if (old) this.remove(old)
    }
    this.byId.set(next.row.id, next)
    this.kept = undefined
  }

  delete(id: string): void {
    const old = this.byId.get(id)
    if (!old) return
    this.remove(old)
    this.byId.delete(id)
    this.kept = undefined
  }

  /**
   * Visit the records in sequence order, or last first, until `visit` returns `false`. It sees
   * the list as it was at the start, whatever it writes on the way.
   */
  each(newestFirst: boolean, visit: (row: StoredRow) => boolean | undefined): void {
    const { leaves } = this.version()
    if (newestFirst) {
      for (let at = leaves.length - 1; at >= 0; at--) {
        const { rows } = leaves[at] as Leaf
        for (let index = rows.length - 1; index >= 0; index--)
          if (visit(rows[index] as StoredRow) === false) return
      }
      return
    }
    for (const { rows } of leaves) for (const each of rows) if (visit(each) === false) return
  }

  /** Where the record numbered `seq` is, or belongs. */
  private find(seq: number): { leaf: number; at: number } {
    let low = 0
    let high = this.leaves.length
    while (low < high) {
      const middle = (low + high) >>> 1
      const rows = (this.leaves[middle] as Leaf).rows
      if ((rows[rows.length - 1] as StoredRow).row.seq < seq) low = middle + 1
      else high = middle
    }
    const leaf = low
    const rows = this.leaves[leaf]?.rows
    if (!rows) return { leaf, at: 0 }
    low = 0
    high = rows.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if ((rows[middle] as StoredRow).row.seq < seq) low = middle + 1
      else high = middle
    }
    return { leaf, at: low }
  }

  private writableLeaves(): Leaf[] {
    if (this.leavesOwner !== this.owner) {
      this.leaves = this.leaves.slice()
      this.leavesOwner = this.owner
    }
    return this.leaves
  }

  private writable(leaf: number): Leaf {
    const leaves = this.writableLeaves()
    const found = leaves[leaf] as Leaf
    if (found.owner === this.owner) return found
    const copy = { owner: this.owner, rows: found.rows.slice() }
    leaves[leaf] = copy
    return copy
  }

  private insert(leaf: number, at: number, next: StoredRow): void {
    const leaves = this.writableLeaves()
    if (leaf === leaves.length) {
      // After every record: the usual case, a new one.
      const last = leaves[leaf - 1]
      if (last && last.rows.length < LEAF_ROWS) this.writable(leaf - 1).rows.push(next)
      else leaves.push({ owner: this.owner, rows: [next] })
      return
    }
    const target = this.writable(leaf)
    target.rows.splice(at, 0, next)
    if (target.rows.length > LEAF_ROWS * 2)
      leaves.splice(leaf + 1, 0, { owner: this.owner, rows: target.rows.splice(LEAF_ROWS) })
  }

  private remove(old: StoredRow): void {
    const { leaf, at } = this.find(old.row.seq)
    const leaves = this.writableLeaves()
    if ((leaves[leaf] as Leaf).rows.length === 1) {
      leaves.splice(leaf, 1)
      return
    }
    const target = this.writable(leaf)
    target.rows.splice(at, 1)
    // Keep a collection that shrinks from ending up as many nearly empty leaves.
    const previous = leaves[leaf - 1]
    if (previous && previous.rows.length + target.rows.length <= LEAF_ROWS / 2) {
      this.writable(leaf - 1).rows.push(...target.rows)
      leaves.splice(leaf, 1)
    }
  }
}
