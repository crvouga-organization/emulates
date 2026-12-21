import { describe, expect, test } from "bun:test";
import { decodeBufferedDatabase, wireCodec } from "../../src/api/buffered.ts";
import { Database } from "../../src/index.ts";
import { capture, mergeWorkspace, refreshWorkspace } from "../../src/wire/workspace.ts";
import { encodeDurableCheckpoint, encodeDurableDelta } from "@crvouga/emulates-core";

describe("WorkspaceMergeDurability formal regression", () => {
  test("refreshWorkspace never mutates committed durableIds or collides with concurrent commit IDs", () => {
    const db = new Database();
    db.exec("CREATE TABLE items (id INT PRIMARY KEY, body TEXT)");
    // Exceed 32 KiB so incremental MBDJ deltas are used.
    const pad = "x".repeat(400);
    for (let i = 0; i < 90; i++) {
      db.exec(`INSERT INTO items VALUES (${100 + i}, '${pad}')`);
    }

    const codec = wireCodec();
    const initial = codec.capture(db, undefined, true);
    expect(initial.checkpoint).toBe(true);
    expect(initial.bytes).toBeDefined();
    const frames: Uint8Array[] = [encodeDurableCheckpoint(initial.bytes!)];
    codec.acknowledge(db, initial.token);

    const committed = db.state;
    const committedTable = committed.schemas.get("public")!.tables.get("items")!;
    const nextIdBeforeRefresh = committedTable.durableNextId;

    // Step 1-2: Tx1 begins and inserts uncommitted row r1 on a writable table fork.
    const tx1Base = capture(committed);
    const tx1Work = capture(committed);
    const tx1Schema = tx1Work.schemas.get("public")!.cloneShallow();
    tx1Work.schemas.set("public", tx1Schema);
    const tx1Table = tx1Schema.tables.get("items")!.untrackedFork();
    const r1 = [1, "tx1-row"];
    tx1Table.rows = [...tx1Table.serializationRows(), r1];
    tx1Schema.tables.set("items", tx1Table);

    // Step 3: Tx1 calls refreshWorkspace() (must NOT touch committed durableIds or durableNextId!).
    refreshWorkspace(tx1Base, tx1Work, committed);
    expect(committedTable.durableNextId).toBe(nextIdBeforeRefresh);
    expect(() => committedTable.durableRowId(r1)).toThrow();

    // Step 4: Concurrent Tx2 inserts row r3 and commits directly using committed's next durable ID.
    const tx2Base = capture(committed);
    const tx2Work = capture(committed);
    const tx2Schema = tx2Work.schemas.get("public")!.cloneShallow();
    tx2Work.schemas.set("public", tx2Schema);
    const tx2Table = tx2Schema.tables.get("items")!.untrackedFork();
    const r3 = [3, "tx2-row"];
    tx2Table.rows = [...tx2Table.serializationRows(), r3];
    tx2Schema.tables.set("items", tx2Table);
    const mergedAfterTx2 = mergeWorkspace(tx2Base, tx2Work, committed);
    const r3Id = mergedAfterTx2.schemas.get("public")!.tables.get("items")!.durableRowId(r3);
    expect(r3Id).toBe(nextIdBeforeRefresh);

    // Step 5: Tx1 commits row r1 on top of mergedAfterTx2 -> must receive a DISTINCT durable ID!
    const mergedAfterTx1 = mergeWorkspace(tx1Base, tx1Work, mergedAfterTx2);
    const finalTable = mergedAfterTx1.schemas.get("public")!.tables.get("items")!;
    const r1Id = finalTable.durableRowId(r1);
    const r3IdFinal = finalTable.durableRowId(r3);
    expect(r1Id).not.toBe(r3IdFinal);
    expect(r1Id).toBeGreaterThan(r3IdFinal);

    // Apply merged state back to Database and capture an incremental MBDJ delta frame.
    db.engineState.schemas = mergedAfterTx1.schemas;
    const delta = codec.capture(db, initial.token, false);
    expect(delta.checkpoint).toBe(false);
    expect(delta.bytes).toBeDefined();
    frames.push(encodeDurableDelta(delta.bytes!));

    // Concatenate checkpoint + delta and verify EVERY committed row survives recovery.
    const totalLen = frames.reduce((sum, f) => sum + f.byteLength, 0);
    const journal = new Uint8Array(totalLen);
    let offset = 0;
    for (const f of frames) {
      journal.set(f, offset);
      offset += f.byteLength;
    }
    const recovered = decodeBufferedDatabase(journal);
    const ids = recovered
      .query<{ id: number }>("SELECT id FROM items WHERE id IN (1, 3) ORDER BY id")
      .map((row) => row.id);
    expect(ids).toEqual([1, 3]);
    expect(recovered.query<{ n: bigint }>("SELECT count(*) AS n FROM items")[0]?.n).toBe(92n);
    recovered.close();
    db.close();
  });

  test("inheritDurability does not mutate source.durableIds when given added rows", () => {
    const db = new Database();
    db.exec("CREATE TABLE t (id INT PRIMARY KEY, v TEXT)");
    db.exec("INSERT INTO t VALUES (10, 'base')");
    const source = db.state.schemas.get("public")!.tables.get("t")!;
    source.enableDurabilityTracking();

    const copy = source.untrackedFork();
    const added = [20, "new"];
    copy.rows = [...source.serializationRows(), added];
    copy.inheritDurability(source, [], [added]);

    // Source must stay completely unmutated and copy must hold a distinct ID.
    expect(() => source.durableRowId(added)).toThrow();
    expect(copy.durableRowId(added)).toBe(source.durableNextId);
    expect(copy.durableNextId).toBe(source.durableNextId + 1);
    db.close();
  });
});
