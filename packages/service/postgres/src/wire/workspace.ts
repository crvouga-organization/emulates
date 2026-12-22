import { PostgresError } from "../errors/error.ts";
import { CatalogMap, type DatabaseState, type RowChange, type TableData } from "../storage/database-state.ts";
import type { Datum } from "../types/value.ts";

export const serializationFailure = (dependencies = false): PostgresError =>
  new PostgresError(
    "internal",
    dependencies
      ? "could not serialize access due to read/write dependencies among transactions"
      : "could not serialize access due to concurrent update",
    "40001",
  );

export function capture(state: DatabaseState): DatabaseState {
  state.freezeShared();
  return state.cloneShallow();
}

/** A table that two states have different versions of: `before` is absent when it is new, `after` when it is gone. */
export interface TableChange {
  before?: TableData;
  after?: TableData;
}

export function tableChanges(before: DatabaseState, after: DatabaseState): TableChange[] {
  const changes: TableChange[] = [];
  for (const name of new Set([...before.schemas.keys(), ...after.schemas.keys()])) {
    const old = before.schemas.get(name)?.tables;
    const next = after.schemas.get(name)?.tables;
    for (const key of changedNames(old, next)) changes.push({ before: old?.get(key), after: next?.get(key) });
  }
  return changes;
}

/** The names whose entries differ between two versions of a catalog map; new ones in the order they were made. */
function changedNames<V extends object>(before = new Map<string, V>(), after = new Map<string, V>()): string[] {
  const names: string[] = [];
  let added = 0;
  for (const { key } of CatalogMap.of(after).changes(CatalogMap.of(before))) {
    if (before.get(key) === after.get(key)) continue;
    if (!before.has(key)) added++;
    names.push(key);
  }
  if (added < 2) return names;
  const changed = new Set(names);
  return [...[...after.keys()].filter((name) => changed.has(name)), ...names.filter((name) => !after.has(name))];
}

/** What became of a table's rows from one version of it to another, found by comparing them when it has to be. */
export function rowChanges(before: TableData | undefined, after: TableData | undefined): RowChange[] {
  const known = before && after?.changesSince(before);
  if (known) return known;
  const olds = before?.serializationRows() ?? [];
  const news = after?.serializationRows() ?? [];
  const kept = new Set(olds);
  const left = new Set(news);
  // in tables of the same size a row that is new took the place of the one that was there
  const inPlace = olds.length === news.length;
  const changes: RowChange[] = [];
  olds.forEach((row, id) => {
    if (left.has(row)) return;
    const next = inPlace ? news[id]! : null;
    changes.push({ id, before: row, after: next && !kept.has(next) ? next : null });
  });
  news.forEach((row, at) => {
    if (kept.has(row) || (inPlace && !left.has(olds[at]!))) return;
    changes.push({ id: -1, before: null, after: row });
  });
  return changes;
}

const removedRows = (rows: readonly RowChange[]): Datum[][] => rows.flatMap(({ before }) => (before ? [before] : []));
const addedRows = (rows: readonly RowChange[]): Datum[][] => rows.flatMap(({ after }) => (after ? [after] : []));

/** What `after` did to its version `from` of the table, done to `onto` instead. */
function rebased(after: TableData, from: TableData, onto: TableData, rows: readonly RowChange[]): TableData {
  const table = after.rebase(from, onto, rows);
  if (!table) throw serializationFailure();
  return table;
}

/** Apply concrete tuples/catalog objects, never SQL or volatile expressions, to a new committed view. */
export function mergeWorkspace(base: DatabaseState, work: DatabaseState, committed: DatabaseState): DatabaseState {
  return merge(base, work, committed, (before, after, current) => {
    const rows = rowChanges(before, after);
    const table = rebased(after, before, current, rows);
    table.inheritDurability(current, removedRows(rows), addedRows(rows));
    return table;
  });
}

function merge(
  base: DatabaseState,
  work: DatabaseState,
  committed: DatabaseState,
  mergeTable: (before: TableData, after: TableData, current: TableData) => TableData,
): DatabaseState {
  const merged = capture(committed);
  for (const schemaName of new Set([...base.schemas.keys(), ...work.schemas.keys()])) {
    const old = base.schemas.get(schemaName),
      next = work.schemas.get(schemaName);
    if (!next) {
      if (old) merged.schemas.delete(schemaName);
      continue;
    }
    if (!old) {
      merged.schemas.set(schemaName, next.cloneShallow());
      continue;
    }
    const dest = merged.schemas.get(schemaName);
    if (!dest) throw serializationFailure();
    for (const field of ["views", "sequences", "enums", "domains", "functions", "indexes"] as const) {
      const b = next[field] as Map<string, object>;
      const out = dest[field] as Map<string, object>;
      for (const key of changedNames(old[field] as Map<string, object>, b)) {
        const value = b.get(key);
        if (!value) {
          out.delete(key);
          continue;
        }
        const current = field === "sequences" && old.sequences.has(key) ? dest.sequences.get(key) : undefined;
        const updated = next.sequences.get(key);
        out.set(
          key,
          current && updated && current.oid === updated.oid
            ? { ...updated, lastValue: current.lastValue, isCalled: current.isCalled, logCount: current.logCount }
            : value,
        );
      }
    }
  }
  for (const { before, after } of tableChanges(base, work)) {
    const table = after ?? before!;
    const schema = merged.schemas.get(table.schema);
    if (!schema) continue;
    if (!after) {
      schema.tables.delete(table.name);
      continue;
    }
    if (!before) {
      schema.tables.set(table.name, after.untrackedFork());
      continue;
    }
    const current = committed.schemas.get(table.schema)?.tables.get(table.name);
    if (!current || current.oid !== before.oid) throw serializationFailure();
    schema.tables.set(table.name, mergeTable(before, after, current));
  }
  if (base.defaultCollation !== work.defaultCollation) merged.defaultCollation = work.defaultCollation;
  for (const [name, value] of work.collations)
    if (base.collations.get(name) !== value) merged.collations.set(name, value);
  for (const name of base.collations.keys()) if (!work.collations.has(name)) merged.collations.delete(name);
  for (const name of work.catalogExtensions) if (!base.catalogExtensions.has(name)) merged.catalogExtensions.add(name);
  for (const name of base.catalogExtensions)
    if (!work.catalogExtensions.has(name)) merged.catalogExtensions.delete(name);
  for (const [oid, stats] of work.tableStats) if (base.tableStats.get(oid) !== stats) merged.tableStats.set(oid, stats);
  if (base.catalogExt !== work.catalogExt) merged.catalogExt = work.catalogExt;
  merged.changes += work.changes - base.changes;
  merged.mayHaveOnCommitActions ||= work.mayHaveOnCommitActions;
  merged.restoreOidCounter(Math.max(committed.snapshotOidCounter(), work.snapshotOidCounter()));
  merged.xidCounter = Math.max(committed.xidCounter, work.xidCounter);
  return merged;
}

/**
 * Keep session and transaction metadata while adopting refreshed relational state, and return the new
 * base. `refreshed` is the workspace as it was after an earlier refresh: a table that nobody else has
 * written to since only needs what the workspace has done to it since.
 */
export function refreshWorkspace(
  base: DatabaseState,
  work: DatabaseState,
  committed: DatabaseState,
  refreshed: DatabaseState = base,
): DatabaseState {
  const merged = merge(base, work, committed, (before, after, current) => {
    const earlier = current === before ? refreshed.schemas.get(after.schema)?.tables.get(after.name) : undefined;
    if (!earlier) return rebased(after, before, current, rowChanges(before, after));
    return earlier === after ? after : rebased(after, earlier, earlier, rowChanges(earlier, after));
  });
  work.freezeShared();
  work.schemas = merged.schemas;
  work.catalogExt = merged.catalogExt;
  work.collations = merged.collations;
  work.catalogExtensions = merged.catalogExtensions;
  work.defaultCollation = merged.defaultCollation;
  work.tableStats = merged.tableStats;
  work.changes = merged.changes;
  work.restoreOidCounter(merged.snapshotOidCounter());
  return capture(committed);
}

/** Existing sequences are allocated from the database-wide state, independently of commit/rollback. */
export function syncSequences(source: DatabaseState, target: DatabaseState): void {
  for (const schema of source.schemas.values()) {
    for (const sequence of schema.sequences.values()) {
      const found = target.schemas.get(schema.name)?.sequences.get(sequence.name);
      if (!found || found === sequence || found.oid !== sequence.oid) continue;
      if (
        found.lastValue === sequence.lastValue &&
        found.isCalled === sequence.isCalled &&
        found.logCount === sequence.logCount
      )
        continue;
      const writable = target.ensureWritableSequence(found);
      writable.lastValue = sequence.lastValue;
      writable.isCalled = sequence.isCalled;
      writable.logCount = sequence.logCount;
    }
  }
}
