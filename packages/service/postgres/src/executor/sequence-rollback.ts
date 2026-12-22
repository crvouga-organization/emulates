import { CatalogMap, type DatabaseState, type SequenceData } from "../storage/database-state.ts";

/** Capture changed sequence values without visiting unrelated catalog entries. */
function captureSequenceValues(state: DatabaseState, snapshot: DatabaseState): SequenceData[] {
  const sequences: SequenceData[] = [];
  for (const [name, schema] of state.schemas) {
    const previous = snapshot.schemas.get(name);
    if (!previous) continue;
    for (const change of CatalogMap.of(schema.sequences).changes(CatalogMap.of(previous.sequences))) {
      if (change.deleted) continue;
      const sequence = change.value;
      if (previous.sequences.get(change.key)?.oid === sequence.oid) sequences.push({ ...sequence });
    }
  }
  return sequences;
}

/**
 * Take `state` back to `snapshot`, a hold it took of itself that is still alive, all but what PostgreSQL
 * does not take back with a failed or rolled-back write: sequences and prepared statements belong to
 * the session. `source` is what the state is restored from, when `snapshot` itself is needed again.
 */
export function restoreSnapshot(state: DatabaseState, snapshot: DatabaseState, source = snapshot): void {
  const { sequenceCurrval, lastSequence, prepared } = state;
  const sequences = captureSequenceValues(state, snapshot);
  state.restoreFrom(source, true);
  state.sequenceCurrval = sequenceCurrval;
  state.lastSequence = lastSequence;
  state.prepared = prepared;
  for (const { schema, name, oid, lastValue, isCalled, logCount } of sequences) {
    const restored = state.schemas.get(schema)?.sequences.get(name);
    if (restored?.oid !== oid) continue;
    Object.assign(state.ensureWritableSequence(restored), { lastValue, isCalled, logCount });
  }
}
