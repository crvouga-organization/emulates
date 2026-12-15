import { afterEach, describe, expect, test } from "bun:test";
import pg from "pg";
import { type PostgresServer, type ServeOptions, serve } from "../../src/wire/index.ts";
import {
  columnNames,
  type Decoded,
  failure,
  lsnText,
  parseLsnText,
  ReplicationClient,
  rows,
} from "./replication-client.ts";

/**
 * Logical replication over the wire (https://www.postgresql.org/docs/18/protocol-replication.html):
 * replication connections, slots, exported snapshots, and the pgoutput stream a subscriber such
 * as Zero's change source reads.
 */

const open: Array<{ end(): unknown } | { close(): unknown }> = [];
let server: PostgresServer;

afterEach(async () => {
  for (const item of open.splice(0).reverse()) {
    if ("end" in item) await Promise.resolve(item.end()).catch(() => undefined);
    else item.close();
  }
  await server?.close();
});

async function start(options: ServeOptions = {}): Promise<PostgresServer> {
  server = await serve({ port: 0, ...options });
  return server;
}

async function client(): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: `postgres://postgres@127.0.0.1:${server.port}/postgres` });
  await c.connect();
  open.push(c);
  return c;
}

async function replication(): Promise<ReplicationClient> {
  const c = await ReplicationClient.open(server.port);
  open.push(c);
  return c;
}

/** CREATE_REPLICATION_SLOT's one row: slot_name, consistent_point, snapshot_name, output_plugin. */
async function createSlot(repl: ReplicationClient, command: string): Promise<Array<string | null>> {
  const messages = await repl.simple(command);
  const error = failure(messages);
  if (error) throw new Error(`${error.C} ${error.M}`);
  return rows(messages)[0]!;
}

async function stream(repl: ReplicationClient, slot: string, options: string, from = "0/0"): Promise<void> {
  const message = await repl.startReplication(`START_REPLICATION SLOT ${slot} LOGICAL ${from} (${options})`);
  if (message.type !== "W") throw new Error(`expected CopyBothResponse, got ${message.type}`);
}

const changes = (messages: Decoded[]) => messages.filter((m) => !["B", "C", "R", "Y"].includes(m.tag));

describe("replication connections", () => {
  test("wal_level is logical and IDENTIFY_SYSTEM describes the server", async () => {
    await start();
    const sql = await client();
    expect((await sql.query("SHOW wal_level")).rows).toEqual([{ wal_level: "logical" }]);
    expect((await sql.query("SELECT current_setting('wal_level') AS w")).rows).toEqual([{ w: "logical" }]);
    const repl = await replication();
    const messages = await repl.simple("IDENTIFY_SYSTEM");
    expect(columnNames(messages)).toEqual(["systemid", "timeline", "xlogpos", "dbname"]);
    const [row] = rows(messages);
    expect(row![1]).toBe("1");
    expect(row![2]).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
    expect(row![3]).toBe("postgres");
    expect(messages.find((m) => m.type === "C")).toBeDefined();
    // a replication=database connection runs SQL too
    expect(rows(await repl.simple("SELECT current_setting('server_version_num')"))).toEqual([["180003"]]);
  });

  test("the replication startup parameter", async () => {
    await start();
    const physical = await ReplicationClient.connect(server.port, { replication: "true" });
    open.push(physical.client);
    expect(failure(physical.startup)?.C).toBe("0A000");
    const invalid = await ReplicationClient.connect(server.port, { replication: "sometimes" });
    open.push(invalid.client);
    expect(failure(invalid.startup)).toMatchObject({ C: "22023", S: "FATAL" });
    const off = await ReplicationClient.connect(server.port, { replication: "false" });
    open.push(off.client);
    expect(failure(off.startup)).toBeNull();
    // without the REPLICATION attribute a role may not start a walsender
    const sql = await client();
    await sql.query("CREATE ROLE plain LOGIN");
    const denied = await ReplicationClient.connect(server.port, { user: "plain" });
    open.push(denied.client);
    expect(failure(denied.startup)).toMatchObject({ C: "42501", M: "permission denied to start WAL sender" });
    await sql.query("ALTER ROLE plain REPLICATION");
    const allowed = await ReplicationClient.connect(server.port, { user: "plain" });
    open.push(allowed.client);
    expect(failure(allowed.startup)).toBeNull();
  });

  test("unsupported walsender commands fail with 0A000", async () => {
    await start();
    const repl = await replication();
    expect(failure(await repl.simple("BASE_BACKUP"))?.C).toBe("0A000");
    expect(failure(await repl.simple("CREATE_REPLICATION_SLOT p PHYSICAL"))?.C).toBe("0A000");
    expect(failure(await repl.simple("START_REPLICATION 0/0"))?.C).toBe("0A000");
    expect(failure(await repl.simple("IDENTIFY_SYSTEM"))).toBeNull();
  });
});

describe("slots", () => {
  test("create, list, drop and the errors PostgreSQL gives", async () => {
    await start({ replication: { maxSlots: 2 } });
    const repl = await replication();
    const [name, lsn, snapshot, plugin] = await createSlot(repl, 'CREATE_REPLICATION_SLOT "s1" LOGICAL pgoutput');
    expect(name).toBe("s1");
    expect(lsn).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
    expect(snapshot).toMatch(/^[0-9A-F-]+$/);
    expect(plugin).toBe("pgoutput");
    expect(failure(await repl.simple("CREATE_REPLICATION_SLOT s1 LOGICAL pgoutput"))?.C).toBe("42710");
    expect(failure(await repl.simple("CREATE_REPLICATION_SLOT bad LOGICAL test_decoding"))?.C).toBe("58P01");
    expect(failure(await repl.simple('CREATE_REPLICATION_SLOT "Bad" LOGICAL pgoutput'))?.C).toBe("42602");
    const [, , none] = await createSlot(repl, "CREATE_REPLICATION_SLOT s2 LOGICAL pgoutput (SNAPSHOT 'nothing')");
    expect(none).toBeNull();
    expect(failure(await repl.simple("CREATE_REPLICATION_SLOT s3 LOGICAL pgoutput NOEXPORT_SNAPSHOT"))?.C).toBe(
      "53400",
    );

    const sql = await client();
    const listed = await sql.query(
      "SELECT slot_name, plugin, slot_type, database, temporary, active, wal_status, confirmed_flush_lsn::text AS confirmed FROM pg_replication_slots ORDER BY slot_name",
    );
    expect(listed.rows).toEqual([
      {
        slot_name: "s1",
        plugin: "pgoutput",
        slot_type: "logical",
        database: "postgres",
        temporary: false,
        active: false,
        wal_status: "reserved",
        confirmed: lsn,
      },
      expect.objectContaining({ slot_name: "s2", temporary: false }),
    ]);
    expect(failure(await repl.simple("DROP_REPLICATION_SLOT s2"))).toBeNull();
    expect(failure(await repl.simple("DROP_REPLICATION_SLOT s2"))?.C).toBe("42704");
    // the SQL functions
    const created = await sql.query(
      "SELECT slot_name, lsn::text AS lsn FROM pg_create_logical_replication_slot('s4', 'pgoutput')",
    );
    expect(created.rows[0].slot_name).toBe("s4");
    await sql.query("SELECT pg_drop_replication_slot('s4')");
    await expect(sql.query("SELECT pg_drop_replication_slot('s4')")).rejects.toMatchObject({ code: "42704" });
    // DROP DATABASE refuses while a slot uses it
    await sql.query("CREATE DATABASE other");
    const otherRepl = await ReplicationClient.open(server.port, { database: "other" });
    open.push(otherRepl);
    await createSlot(otherRepl, "CREATE_REPLICATION_SLOT other_slot LOGICAL pgoutput");
    otherRepl.close();
    await expect(sql.query("DROP DATABASE other")).rejects.toMatchObject({ code: "55006" });
  });

  test("a temporary slot goes with its connection", async () => {
    await start();
    const repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT tmp TEMPORARY LOGICAL pgoutput");
    const sql = await client();
    expect((await sql.query("SELECT temporary FROM pg_replication_slots")).rows).toEqual([{ temporary: true }]);
    repl.close();
    for (let i = 0; i < 50; i++) {
      if ((await sql.query("SELECT 1 FROM pg_replication_slots")).rowCount === 0) break;
      await Bun.sleep(10);
    }
    expect((await sql.query("SELECT slot_name FROM pg_replication_slots")).rows).toEqual([]);
  });
});

describe("initial copy", () => {
  test("SET TRANSACTION SNAPSHOT sees the database as of the slot's consistent point", async () => {
    await start();
    const sql = await client();
    await sql.query("CREATE TABLE items (id int PRIMARY KEY, name text)");
    await sql.query("INSERT INTO items VALUES (1, 'a'), (2, 'b')");
    await sql.query("CREATE PUBLICATION pub FOR TABLE items");
    const repl = await replication();
    const [, consistentPoint, snapshot] = await createSlot(
      repl,
      'CREATE_REPLICATION_SLOT "zero_0_a"  LOGICAL pgoutput',
    );
    // after the consistent point: streamed, not copied
    await sql.query("INSERT INTO items VALUES (3, 'c')");
    await sql.query("UPDATE items SET name = 'A' WHERE id = 1");

    const copier = await client();
    await copier.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await copier.query("SET LOCAL statement_timeout = 0");
    await copier.query(`SET TRANSACTION SNAPSHOT '${snapshot}'`);
    expect((await copier.query("SELECT id, name FROM items ORDER BY id")).rows).toEqual([
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
    await copier.query("COMMIT");
    expect((await copier.query("SELECT count(*)::int AS n FROM items")).rows).toEqual([{ n: 3 }]);

    // the errors around it
    await expect(copier.query(`SET TRANSACTION SNAPSHOT '${snapshot}'`)).rejects.toMatchObject({ code: "25P01" });
    await copier.query("BEGIN");
    await expect(copier.query(`SET TRANSACTION SNAPSHOT '${snapshot}'`)).rejects.toMatchObject({ code: "0A000" });
    await copier.query("ROLLBACK");
    await copier.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await copier.query("SELECT 1");
    await expect(copier.query(`SET TRANSACTION SNAPSHOT '${snapshot}'`)).rejects.toMatchObject({ code: "25001" });
    await copier.query("ROLLBACK");
    await copier.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await expect(copier.query("SET TRANSACTION SNAPSHOT '00000003-FFFFFFFF-1'")).rejects.toMatchObject({
      code: "22023",
    });
    await copier.query("ROLLBACK");

    // the stream starts at the consistent point: the insert and the update, nothing copied twice
    await stream(repl, '"zero_0_a"', "proto_version '1', publication_names 'pub'", consistentPoint!);
    const first = await repl.transaction();
    expect(first[0]!.tag).toBe("B");
    expect(first[1]).toMatchObject({
      tag: "R",
      schema: "public",
      name: "items",
      replicaIdentity: "d",
      columns: [
        { key: true, name: "id", typeOid: 23, typmod: -1 },
        { key: false, name: "name", typeOid: 25, typmod: -1 },
      ],
    });
    expect(changes(first)).toEqual([{ tag: "I", relid: expect.any(Number), row: ["3", "c"] }]);
    const second = await repl.transaction();
    expect(changes(second)).toEqual([{ tag: "U", relid: expect.any(Number), key: null, old: null, row: ["1", "A"] }]);
  });

  test("the snapshot expires with the next command of the replication connection", async () => {
    await start();
    const repl = await replication();
    const [, , snapshot] = await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput");
    await repl.simple("SELECT 1");
    const sql = await client();
    await sql.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await expect(sql.query(`SET TRANSACTION SNAPSHOT '${snapshot}'`)).rejects.toMatchObject({ code: "22023" });
  });

  test("USE_SNAPSHOT makes the replication connection's own transaction the copy", async () => {
    await start();
    const sql = await client();
    await sql.query("CREATE TABLE t (id int PRIMARY KEY)");
    await sql.query("INSERT INTO t VALUES (1)");
    const repl = await replication();
    expect(failure(await repl.simple("CREATE_REPLICATION_SLOT u LOGICAL pgoutput USE_SNAPSHOT"))?.C).toBe("XX000");
    await repl.simple("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const [, , snapshot] = await createSlot(repl, "CREATE_REPLICATION_SLOT u LOGICAL pgoutput (SNAPSHOT 'use')");
    expect(snapshot).toBeNull();
    await sql.query("INSERT INTO t VALUES (2)");
    expect(rows(await repl.simple("SELECT id FROM t ORDER BY id"))).toEqual([["1"]]);
    await repl.simple("COMMIT");
  });
});

describe("streaming", () => {
  async function setup(identity?: string) {
    await start();
    const sql = await client();
    await sql.query("CREATE TABLE t (id int PRIMARY KEY, name text, n int)");
    if (identity) await sql.query(`ALTER TABLE t REPLICA IDENTITY ${identity}`);
    await sql.query("CREATE PUBLICATION pub FOR TABLE t");
    const repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput NOEXPORT_SNAPSHOT");
    await stream(repl, "s", "proto_version '4', publication_names 'pub', messages 'true', streaming 'on'");
    return { sql, repl };
  }

  test("insert, update, delete and truncate with replica identity default", async () => {
    const { sql, repl } = await setup();
    await sql.query("INSERT INTO t VALUES (1, 'a', 10), (2, 'b', NULL)");
    const inserted = await repl.transaction();
    expect(inserted[0]).toMatchObject({ tag: "B", xid: expect.any(Number) });
    expect(inserted.at(-1)).toMatchObject({ tag: "C", flags: 0 });
    expect((inserted.at(-1) as { commitLsn: bigint }).commitLsn).toBe((inserted[0] as { finalLsn: bigint }).finalLsn);
    const relid = (inserted[1] as { relid: number }).relid;
    expect(changes(inserted)).toEqual([
      { tag: "I", relid, row: ["1", "a", "10"] },
      { tag: "I", relid, row: ["2", "b", null] },
    ]);

    await sql.query("UPDATE t SET name = 'x' WHERE id = 1");
    expect(changes(await repl.transaction())).toEqual([
      { tag: "U", relid, key: null, old: null, row: ["1", "x", "10"] },
    ]);
    // a key change carries the old key
    await sql.query("UPDATE t SET id = 3 WHERE id = 2");
    expect(changes(await repl.transaction())).toEqual([
      { tag: "U", relid, key: ["2", null, null], old: null, row: ["3", "b", null] },
    ]);
    await sql.query("DELETE FROM t WHERE id = 1");
    expect(changes(await repl.transaction())).toEqual([{ tag: "D", relid, key: ["1", null, null], old: null }]);
    await sql.query("TRUNCATE t RESTART IDENTITY");
    expect(changes(await repl.transaction())).toEqual([{ tag: "T", relids: [relid], options: 2 }]);
    // a statement that changes nothing sends nothing
    await sql.query("UPDATE t SET name = 'y' WHERE false");
    expect(await repl.quiet()).toEqual([]);
  });

  test("replica identity full sends whole old rows", async () => {
    const { sql, repl } = await setup("FULL");
    await sql.query("INSERT INTO t VALUES (1, 'a', 10)");
    const inserted = await repl.transaction();
    expect(inserted[1]).toMatchObject({
      tag: "R",
      replicaIdentity: "f",
      columns: [{ key: true }, { key: true }, { key: true }],
    });
    const relid = (inserted[1] as { relid: number }).relid;
    await sql.query("UPDATE t SET n = 11");
    expect(changes(await repl.transaction())).toEqual([
      { tag: "U", relid, key: null, old: ["1", "a", "10"], row: ["1", "a", "11"] },
    ]);
    await sql.query("DELETE FROM t");
    expect(changes(await repl.transaction())).toEqual([{ tag: "D", relid, key: null, old: ["1", "a", "11"] }]);
  });

  test("replica identity using an index", async () => {
    await start();
    const sql = await client();
    await sql.query("CREATE TABLE u (id int PRIMARY KEY, email text NOT NULL, name text)");
    await sql.query("CREATE UNIQUE INDEX u_email ON u (email)");
    await sql.query("ALTER TABLE u REPLICA IDENTITY USING INDEX u_email");
    await sql.query("CREATE PUBLICATION pub FOR TABLE u");
    const repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput NOEXPORT_SNAPSHOT");
    await stream(repl, "s", "proto_version '1', publication_names 'pub'");
    await sql.query("INSERT INTO u VALUES (1, 'a@example.com', 'a')");
    const inserted = await repl.transaction();
    expect(inserted[1]).toMatchObject({
      tag: "R",
      replicaIdentity: "i",
      columns: [
        { name: "id", key: false },
        { name: "email", key: true },
        { name: "name", key: false },
      ],
    });
    await sql.query("DELETE FROM u");
    const relid = (inserted[1] as { relid: number }).relid;
    expect(changes(await repl.transaction())).toEqual([
      { tag: "D", relid, key: [null, "a@example.com", null], old: null },
    ]);
  });

  test("a transaction block is one transaction, in statement order", async () => {
    const { sql, repl } = await setup();
    await sql.query("BEGIN");
    await sql.query("INSERT INTO t VALUES (1, 'a', 1)");
    await sql.query("INSERT INTO t VALUES (2, 'b', 2)");
    await sql.query("UPDATE t SET n = n + 10 WHERE id = 1");
    await sql.query("DELETE FROM t WHERE id = 2");
    await sql.query("COMMIT");
    const tx = changes(await repl.transaction());
    expect(tx.map((m) => m.tag)).toEqual(["I", "I", "U", "D"]);
    expect(tx[2]).toMatchObject({ row: ["1", "a", "11"] });
    // several statements in one Query are one implicit transaction
    await sql.query("INSERT INTO t VALUES (5, 'e', 5); INSERT INTO t VALUES (6, 'f', 6)");
    expect(changes(await repl.transaction()).map((m) => m.tag)).toEqual(["I", "I"]);
  });

  test("transactions arrive in commit order", async () => {
    const { sql, repl } = await setup();
    const other = await client();
    await sql.query("BEGIN");
    await sql.query("INSERT INTO t VALUES (1, 'first-begun', 1)");
    await other.query("BEGIN");
    await other.query("INSERT INTO t VALUES (2, 'first-committed', 2)");
    await other.query("COMMIT");
    await sql.query("COMMIT");
    const a = await repl.transaction();
    const b = await repl.transaction();
    expect(changes(a)).toMatchObject([{ tag: "I", row: ["2", "first-committed", "2"] }]);
    expect(changes(b)).toMatchObject([{ tag: "I", row: ["1", "first-begun", "1"] }]);
    const lsnA = (a.at(-1) as { commitLsn: bigint }).commitLsn;
    const lsnB = (b.at(-1) as { commitLsn: bigint }).commitLsn;
    expect(lsnB > lsnA).toBe(true);
  });

  test("a rollback, a failed statement and a rolled-back savepoint emit nothing", async () => {
    const { sql, repl } = await setup();
    await sql.query("BEGIN");
    await sql.query("INSERT INTO t VALUES (1, 'gone', 1)");
    await sql.query("SELECT pg_logical_emit_message(true, 'test', 'gone too')");
    await sql.query("ROLLBACK");
    await sql.query("INSERT INTO t VALUES (1, 'dup', 1)");
    await expect(sql.query("INSERT INTO t VALUES (2, 'x', 2), (1, 'dup', 1)")).rejects.toMatchObject({ code: "23505" });
    await sql.query("BEGIN");
    await sql.query("INSERT INTO t VALUES (3, 'kept', 3)");
    await sql.query("SAVEPOINT sp");
    await sql.query("INSERT INTO t VALUES (4, 'undone', 4)");
    await sql.query("ROLLBACK TO SAVEPOINT sp");
    await sql.query("COMMIT");
    expect(changes(await repl.transaction())).toMatchObject([{ tag: "I", row: ["1", "dup", "1"] }]);
    expect(changes(await repl.transaction())).toMatchObject([{ tag: "I", row: ["3", "kept", "3"] }]);
    expect(await repl.quiet()).toEqual([]);
  });

  test("logical messages: transactional in their transaction, non-transactional at once", async () => {
    const { sql, repl } = await setup();
    await sql.query("BEGIN");
    await sql.query("INSERT INTO t VALUES (1, 'a', 1)");
    await sql.query("SELECT pg_logical_emit_message(true, 'zero/ddl', '{\"type\":\"ddl\"}')");
    await sql.query("SELECT pg_logical_emit_message(false, 'now', 'immediately')");
    const immediate = await repl.receive();
    expect(immediate).toMatchObject({
      kind: "xlog",
      message: { tag: "M", transactional: false, prefix: "now", content: "immediately" },
    });
    await sql.query("COMMIT");
    expect(changes(await repl.transaction())).toMatchObject([
      { tag: "I" },
      { tag: "M", transactional: true, prefix: "zero/ddl", content: '{"type":"ddl"}' },
    ]);
    // autocommit: a transaction of its own
    const lsn = (await sql.query("SELECT pg_logical_emit_message(true, 'p', 'x')::text AS lsn")).rows[0].lsn;
    expect(lsn).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
    expect(changes(await repl.transaction())).toMatchObject([{ tag: "M", prefix: "p", content: "x" }]);
  });

  test("COPY FROM is replicated as inserts", async () => {
    const { sql, repl } = await setup();
    const { client: copier } = await ReplicationClient.connect(server.port, { replication: null });
    open.push(copier);
    expect(failure(await copier.copyIn("COPY t FROM STDIN", "1\tg1\t1\n2\tg2\t2\n3\tg3\t3\n"))).toBeNull();
    expect(changes(await repl.transaction())).toMatchObject([
      { tag: "I", row: ["1", "g1", "1"] },
      { tag: "I", row: ["2", "g2", "2"] },
      { tag: "I", row: ["3", "g3", "3"] },
    ]);
    // inside a transaction block, with the rest of it
    await copier.simple("BEGIN");
    await copier.copyIn("COPY t FROM STDIN", "4\tg4\t4\n");
    await copier.simple("DELETE FROM t WHERE id = 1");
    await copier.simple("COMMIT");
    expect(changes(await repl.transaction()).map((m) => m.tag)).toEqual(["I", "D"]);
    await sql.query("SELECT 1");
  });
});

describe("publications", () => {
  test("only published tables, columns and actions are streamed", async () => {
    await start();
    const sql = await client();
    await sql.query("CREATE SCHEMA app");
    await sql.query("CREATE TABLE app.a (id int PRIMARY KEY, secret text, v int)");
    await sql.query("CREATE TABLE app.b (id int PRIMARY KEY)");
    await sql.query("CREATE TABLE other (id int PRIMARY KEY)");
    await sql.query("CREATE PUBLICATION cols FOR TABLE app.a (id, v)");
    await sql.query("CREATE PUBLICATION inserts FOR TABLE app.b WITH (publish = 'insert')");
    await sql.query("CREATE PUBLICATION everything FOR ALL TABLES");
    const repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput NOEXPORT_SNAPSHOT");
    await stream(repl, "s", "proto_version '1', publication_names '\"cols\",inserts'");

    await sql.query("INSERT INTO other VALUES (1)");
    await sql.query("INSERT INTO app.a VALUES (1, 'hidden', 5)");
    const a = await repl.transaction();
    expect(a[1]).toMatchObject({ tag: "R", schema: "app", name: "a", columns: [{ name: "id" }, { name: "v" }] });
    expect(changes(a)).toMatchObject([{ tag: "I", row: ["1", "5"] }]);
    await sql.query("INSERT INTO app.b VALUES (1)");
    await sql.query("UPDATE app.b SET id = 2");
    await sql.query("DELETE FROM app.b");
    expect(changes(await repl.transaction())).toMatchObject([{ tag: "I", row: ["1"] }]);
    // ALTER PUBLICATION takes effect for later changes
    await sql.query("ALTER PUBLICATION inserts ADD TABLE other");
    await sql.query("INSERT INTO other VALUES (2)");
    const added = await repl.transaction();
    expect(added[1]).toMatchObject({ tag: "R", name: "other" });
    expect(changes(added)).toMatchObject([{ tag: "I", row: ["2"] }]);
    expect(await repl.quiet()).toEqual([]);
  });

  test("messages are sent only when asked for", async () => {
    await start();
    const sql = await client();
    await sql.query("CREATE TABLE t (id int PRIMARY KEY)");
    await sql.query("CREATE PUBLICATION pub FOR TABLE t");
    const repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput NOEXPORT_SNAPSHOT");
    await stream(repl, "s", "proto_version '1', publication_names 'pub'");
    await sql.query("SELECT pg_logical_emit_message(true, 'p', 'x')");
    await sql.query("INSERT INTO t VALUES (1)");
    expect(changes(await repl.transaction())).toMatchObject([{ tag: "I" }]);
  });

  test("pgoutput's option checks", async () => {
    await start();
    const repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput NOEXPORT_SNAPSHOT");
    const error = async (options: string) =>
      failure([await repl.startReplication(`START_REPLICATION SLOT s LOGICAL 0/0 (${options})`)])?.C;
    expect(await error("publication_names 'pub'")).toBe("22023");
    expect(await error("proto_version '5', publication_names 'pub'")).toBe("0A000");
    expect(await error("proto_version '1'")).toBe("22023");
    expect(await error("proto_version '1', publication_names 'pub', binary 'true'")).toBe("0A000");
    expect(await error("proto_version '1', publication_names 'pub', bogus 'x'")).toBe("22023");
    expect(
      failure([
        await repl.startReplication(
          "START_REPLICATION SLOT nope LOGICAL 0/0 (proto_version '1', publication_names 'p')",
        ),
      ])?.C,
    ).toBe("42704");
  });

  test("UPDATE and DELETE need a replica identity when a publication publishes them", async () => {
    await start();
    const sql = await client();
    await sql.query("CREATE TABLE t (id int, v text)");
    await sql.query("INSERT INTO t VALUES (1, 'a')");
    await sql.query("CREATE PUBLICATION ins FOR TABLE t WITH (publish = 'insert')");
    await sql.query("UPDATE t SET v = 'b'");
    await sql.query("CREATE PUBLICATION pub FOR TABLE t");
    const code = (q: string) =>
      sql.query(q).then(
        () => null,
        (e: { code?: string; message: string }) => `${e.code} ${e.message}`,
      );
    expect(await code("UPDATE t SET v = 'c' WHERE false")).toBe(
      '55000 cannot update table "t" because it does not have a replica identity and publishes updates',
    );
    expect(await code("DELETE FROM t")).toBe(
      '55000 cannot delete from table "t" because it does not have a replica identity and publishes deletes',
    );
    expect(await code("INSERT INTO t VALUES (2, 'x')")).toBeNull();
    await sql.query("ALTER TABLE t REPLICA IDENTITY FULL");
    expect(await code("UPDATE t SET v = 'c'")).toBeNull();
    expect(await code("DELETE FROM t")).toBeNull();
  });
});

describe("feedback, resume and keepalive", () => {
  test("a reconnecting subscriber resumes after what it confirmed", async () => {
    await start();
    const sql = await client();
    await sql.query("CREATE TABLE t (id int PRIMARY KEY)");
    await sql.query("CREATE PUBLICATION pub FOR TABLE t");
    let repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput NOEXPORT_SNAPSHOT");
    await stream(repl, "s", "proto_version '1', publication_names 'pub'");
    await sql.query("INSERT INTO t VALUES (1)");
    await sql.query("INSERT INTO t VALUES (2)");
    const first = await repl.transaction();
    await repl.transaction();
    const firstEnd = (first.at(-1) as { endLsn: bigint }).endLsn;
    // the slot is active, for this connection
    const active = await sql.query("SELECT active, active_pid FROM pg_replication_slots");
    expect(active.rows[0].active).toBe(true);
    expect(
      failure([
        await (await replication()).startReplication(
          "START_REPLICATION SLOT s LOGICAL 0/0 (proto_version '1', publication_names 'pub')",
        ),
      ])?.C,
    ).toBe("55006");
    repl.standbyStatus(firstEnd);
    await Bun.sleep(30);
    expect((await sql.query("SELECT confirmed_flush_lsn::text AS lsn FROM pg_replication_slots")).rows).toEqual([
      { lsn: lsnText(firstEnd) },
    ]);
    const done = await repl.copyDone();
    expect(done.map((m) => m.type)).toEqual(["c", "C", "Z"]);
    expect((await sql.query("SELECT active FROM pg_replication_slots")).rows).toEqual([{ active: false }]);

    // only the unconfirmed transaction comes again; then new ones
    await sql.query("INSERT INTO t VALUES (3)");
    repl.close();
    repl = await replication();
    await stream(repl, "s", "proto_version '1', publication_names 'pub'");
    expect(changes(await repl.transaction())).toMatchObject([{ tag: "I", row: ["2"] }]);
    expect(changes(await repl.transaction())).toMatchObject([{ tag: "I", row: ["3"] }]);
    // a start position after a transaction skips it (Zero restarts at its watermark)
    const again = await replication();
    repl.close();
    await Bun.sleep(30);
    await sql.query("INSERT INTO t VALUES (4)");
    const lsn = parseLsnText((await sql.query("SELECT pg_current_wal_lsn()::text AS lsn")).rows[0].lsn);
    await sql.query("INSERT INTO t VALUES (5)");
    await stream(again, "s", "proto_version '1', publication_names 'pub'", lsnText(lsn + 1n));
    expect(changes(await again.transaction())).toMatchObject([{ tag: "I", row: ["5"] }]);
  });

  test("keepalives, reply requests and the wal_sender_timeout", async () => {
    await start({ replication: { keepaliveMs: 40, walSenderTimeoutMs: 400 } });
    const repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput NOEXPORT_SNAPSHOT");
    await stream(repl, "s", "proto_version '1', publication_names 'pub'");
    const keepalive = await repl.receive();
    expect(keepalive).toMatchObject({ kind: "keepalive", replyRequested: false });
    // silence past half the timeout asks for a reply
    let asked = false;
    for (let i = 0; i < 20 && !asked; i++) {
      const next = await repl.receive(1000);
      asked = next.kind === "keepalive" && next.replyRequested;
    }
    expect(asked).toBe(true);
    // a status update with the reply bit is answered at once
    repl.standbyStatus(0n, true);
    expect(await repl.receive(1000)).toMatchObject({ kind: "keepalive" });
    // then silence past the timeout ends the walsender
    let ended: string | null = null;
    for (let i = 0; i < 40 && ended === null; i++) {
      const message = await repl.next(1000).catch(() => null);
      if (message === null) ended = "closed";
      else if (message.type === "E") ended = new TextDecoder().decode(message.body);
    }
    expect(ended).toContain("08006");
  });
});

describe("bounds", () => {
  test("a slot that retains more than the cap is invalidated", async () => {
    await start({ replication: { maxRetainedBytes: 4096 } });
    const sql = await client();
    await sql.query("CREATE TABLE t (id int PRIMARY KEY, payload text)");
    await sql.query("CREATE PUBLICATION pub FOR TABLE t");
    const repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput NOEXPORT_SNAPSHOT");
    for (let i = 0; i < 20; i++) await sql.query("INSERT INTO t VALUES ($1, repeat('x', 500))", [i]);
    expect((await sql.query("SELECT wal_status, invalidation_reason FROM pg_replication_slots")).rows).toEqual([
      { wal_status: "lost", invalidation_reason: "wal_removed" },
    ]);
    const error = failure([
      await repl.startReplication("START_REPLICATION SLOT s LOGICAL 0/0 (proto_version '1', publication_names 'pub')"),
    ]);
    expect(error).toMatchObject({ C: "55000", M: 'can no longer get changes from replication slot "s"' });
    // writes go on; the invalidated slot captures nothing
    await sql.query("INSERT INTO t VALUES (100, 'after')");
  });

  test("without a slot nothing is captured, and plain sessions never wait on replication", async () => {
    await start();
    const sql = await client();
    await sql.query("CREATE TABLE t (id int PRIMARY KEY)");
    await sql.query("CREATE PUBLICATION pub FOR TABLE t");
    for (let i = 0; i < 50; i++) await sql.query("INSERT INTO t VALUES ($1)", [i]);
    // a slot created now starts at the present
    const repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput NOEXPORT_SNAPSHOT");
    await stream(repl, "s", "proto_version '1', publication_names 'pub'");
    expect(await repl.quiet()).toEqual([]);
    // an idle streaming connection does not block other sessions
    const other = await client();
    await other.query("BEGIN");
    await other.query("INSERT INTO t VALUES (1000)");
    await sql.query("INSERT INTO t VALUES (1001)");
    await other.query("COMMIT");
    expect(changes(await repl.transaction())).toMatchObject([{ row: ["1001"] }]);
    expect(changes(await repl.transaction())).toMatchObject([{ row: ["1000"] }]);
  });

  test("CREATE_REPLICATION_SLOT waits for open write transactions", async () => {
    await start();
    const sql = await client();
    await sql.query("CREATE TABLE t (id int PRIMARY KEY)");
    await sql.query("CREATE PUBLICATION pub FOR TABLE t");
    await sql.query("BEGIN");
    await sql.query("INSERT INTO t VALUES (1)");
    const repl = await replication();
    let created = false;
    const creating = createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput").then((row) => {
      created = true;
      return row;
    });
    await Bun.sleep(50);
    expect(created).toBe(false);
    await sql.query("COMMIT");
    const [, , snapshot] = await creating;
    const copier = await client();
    await copier.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await copier.query(`SET TRANSACTION SNAPSHOT '${snapshot}'`);
    expect((await copier.query("SELECT id FROM t")).rows).toEqual([{ id: 1 }]);
    await copier.query("COMMIT");
  });
});

describe("DDL detection", () => {
  test("an event trigger's pg_logical_emit_message reaches the stream (Zero's DDL detection)", async () => {
    await start();
    const sql = await client();
    await sql.query("CREATE TABLE t (id int PRIMARY KEY)");
    await sql.query("CREATE PUBLICATION pub FOR TABLE t");
    await sql.query(`
      CREATE FUNCTION emit_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
      DECLARE r record;
      BEGIN
        FOR r IN SELECT * FROM pg_event_trigger_ddl_commands() LOOP
          PERFORM pg_logical_emit_message(true, 'app/0/ddl',
            json_build_object('tag', r.command_tag, 'type', r.object_type, 'identity', r.object_identity)::text);
        END LOOP;
      END $$`);
    await sql.query("CREATE EVENT TRIGGER ddl ON ddl_command_end EXECUTE FUNCTION emit_ddl()");
    const repl = await replication();
    await createSlot(repl, "CREATE_REPLICATION_SLOT s LOGICAL pgoutput NOEXPORT_SNAPSHOT");
    await stream(repl, "s", "proto_version '1', publication_names 'pub', messages 'true'");
    await sql.query("ALTER TABLE t ADD COLUMN name text");
    expect(changes(await repl.transaction())).toMatchObject([
      { tag: "M", prefix: "app/0/ddl", content: expect.stringContaining('"tag" : "ALTER TABLE"') },
    ]);
    await sql.query("CREATE TABLE t2 (id int PRIMARY KEY)");
    // as in PostgreSQL, the primary key's index is a command of its own
    expect(changes(await repl.transaction())).toMatchObject([
      { tag: "M", content: '{"tag" : "CREATE TABLE", "type" : "table", "identity" : "public.t2"}' },
      { tag: "M", content: '{"tag" : "CREATE INDEX", "type" : "index", "identity" : "public.t2_pkey"}' },
    ]);
    await sql.query("ALTER PUBLICATION pub ADD TABLE t2");
    expect(changes(await repl.transaction())).toMatchObject([
      {
        tag: "M",
        content:
          '{"tag" : "ALTER PUBLICATION", "type" : "publication relation", "identity" : "public.t2 in publication pub"}',
      },
    ]);
    // the new column is in the next Relation message
    await sql.query("INSERT INTO t VALUES (1, 'n')");
    const inserted = await repl.transaction();
    expect(inserted.find((m) => m.tag === "R")).toMatchObject({ columns: [{ name: "id" }, { name: "name" }] });
  });
});
