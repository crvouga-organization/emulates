import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import pg from "pg";
import { type PostgresServer, serve } from "../../src/wire/index.ts";

let server: PostgresServer | undefined;
let serial = 0;
const oracle = process.env.POSTGRES_WIRE_ORACLE_URL;
beforeAll(async () => {
  if (!oracle) server = await serve({ port: 0 });
});
afterAll(async () => {
  await server?.close();
});
const delay = (ms = 35) => new Promise((resolve) => setTimeout(resolve, ms));
async function sessions(fn: (a: pg.Client, b: pg.Client) => Promise<void>): Promise<void> {
  const a = new pg.Client({ connectionString: oracle ?? server!.connectionString });
  const b = new pg.Client({ connectionString: oracle ?? server!.connectionString });
  await a.connect();
  await b.connect();
  const schema = `wire_contract_${process.pid}_${serial++}`;
  await a.query(`CREATE SCHEMA ${schema}`);
  await a.query(`SET search_path = ${schema}`);
  await b.query(`SET search_path = ${schema}`);
  try {
    await fn(a, b);
  } finally {
    await a.query("ROLLBACK");
    await b.query("ROLLBACK");
    await a.query(`DROP SCHEMA ${schema} CASCADE`);
    await a.end();
    await b.end();
  }
}
async function pending<T>(promise: Promise<T>): Promise<void> {
  expect(
    await Promise.race([
      promise.then(
        () => "done",
        () => "failed",
      ),
      delay().then(() => "waiting"),
    ]),
  ).toBe("waiting");
}

test("#979 RETURNING identities and volatile expressions survive concurrent commits", () =>
  sessions(async (a, b) => {
    await a.query(
      "CREATE TABLE p (id serial PRIMARY KEY, owner text, value float8 DEFAULT random()); CREATE TABLE ch (pid int REFERENCES p(id))",
    );
    await a.query("BEGIN");
    await b.query("BEGIN");
    const av = (await a.query("INSERT INTO p(owner) VALUES ('alpha') RETURNING id,value")).rows[0];
    const bv = (await b.query("INSERT INTO p(owner) VALUES ('beta') RETURNING id,value")).rows[0];
    expect(bv.id).not.toBe(av.id);
    await b.query("INSERT INTO ch VALUES ($1)", [bv.id]);
    await a.query("COMMIT");
    await b.query("COMMIT");
    expect((await a.query("SELECT p.id,p.value FROM ch JOIN p ON p.id=ch.pid")).rows).toEqual([bv]);
    expect((await b.query("SELECT currval('p_id_seq')::int AS id")).rows).toEqual([{ id: bv.id }]);
  }));

test("#980 sequence allocation survives rollback and remains session-local", () =>
  sessions(async (a, b) => {
    await a.query("CREATE SEQUENCE sq");
    await a.query("BEGIN; SELECT nextval('sq'); ROLLBACK");
    expect((await a.query("SELECT nextval('sq')::int AS n")).rows).toEqual([{ n: 2 }]);
    await a.query("BEGIN");
    await b.query("BEGIN");
    expect((await a.query("SELECT nextval('sq')::int AS n")).rows).toEqual([{ n: 3 }]);
    expect((await b.query("SELECT nextval('sq')::int AS n")).rows).toEqual([{ n: 4 }]);
    await a.query("COMMIT");
    await b.query("ROLLBACK");
    expect((await a.query("SELECT nextval('sq')::int AS n")).rows).toEqual([{ n: 5 }]);
    expect((await b.query("SELECT currval('sq')::int AS n")).rows).toEqual([{ n: 4 }]);
  }));

for (const rollback of [false, true])
  test(`#981 unique waits resolve at statement after ${rollback ? "rollback" : "commit"}`, () =>
    sessions(async (a, b) => {
      await a.query("CREATE TABLE u(k text PRIMARY KEY, email text UNIQUE)");
      await a.query("BEGIN; INSERT INTO u VALUES ('a','shared')");
      await b.query("BEGIN");
      const inserted = b.query("INSERT INTO u VALUES ('b','shared')");
      const outcome = inserted.then(
        () => "ok",
        (error) => error.code,
      );
      await pending(outcome);
      await a.query(rollback ? "ROLLBACK" : "COMMIT");
      expect(await outcome).toBe(rollback ? "ok" : "23505");
      expect((await b.query("COMMIT")).command).toBe(rollback ? "COMMIT" : "ROLLBACK");
    }));

test("#981 conflicting unique UPDATE waits", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE u(id int PRIMARY KEY,email text UNIQUE); INSERT INTO u VALUES(1,'a'),(2,'b')");
    await a.query("BEGIN; UPDATE u SET email='c' WHERE id=1");
    await b.query("BEGIN");
    const result = b.query("UPDATE u SET email='c' WHERE id=2").then(
      () => "ok",
      (error) => error.code,
    );
    await pending(result);
    await a.query("COMMIT");
    expect(await result).toBe("23505");
  }));

test("#982 upsert waits and RETURNING is the stored outcome", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE counter(k text PRIMARY KEY,n int)");
    await a.query("BEGIN");
    await b.query("BEGIN");
    const sql = "INSERT INTO counter VALUES ('key',1) ON CONFLICT(k) DO UPDATE SET n=counter.n+1 RETURNING n";
    expect((await a.query(sql)).rows).toEqual([{ n: 1 }]);
    const result = b.query(sql);
    await pending(result);
    await a.query("COMMIT");
    expect((await result).rows).toEqual([{ n: 2 }]);
    await b.query("COMMIT");
    expect((await a.query("SELECT n FROM counter")).rows).toEqual([{ n: 2 }]);
  }));

test("#983 foreign key insert waits for parent delete then fails at statement", () =>
  sessions(async (a, b) => {
    await a.query(
      "CREATE TABLE p(id int PRIMARY KEY); CREATE TABLE ch(id int PRIMARY KEY,pid int REFERENCES p); INSERT INTO p VALUES(1)",
    );
    await a.query("BEGIN; DELETE FROM p WHERE id=1");
    await b.query("BEGIN");
    const result = b.query("INSERT INTO ch VALUES(1,1)").then(
      () => "ok",
      (error) => error.code,
    );
    await pending(result);
    await a.query("COMMIT");
    expect(await result).toBe("23503");
  }));

test("#984 projected locking read waits for UPDATE and rechecks the predicate", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE balance(id int PRIMARY KEY,n int); INSERT INTO balance VALUES(1,100)");
    await a.query("BEGIN; UPDATE balance SET n=50 WHERE id=1");
    const result = b.query("SELECT n FROM balance WHERE id=1 FOR UPDATE");
    await pending(result);
    await a.query("COMMIT");
    expect((await result).rows).toEqual([{ n: 50 }]);
    await a.query("BEGIN; UPDATE balance SET n=10 WHERE id=1");
    const filtered = b.query("SELECT n FROM balance WHERE n>20 FOR UPDATE");
    await pending(filtered);
    await a.query("COMMIT");
    expect((await filtered).rows).toEqual([]);
  }));

for (const [held, requested, conflict] of [
  ["SHARE", "SHARE", false],
  ["KEY SHARE", "NO KEY UPDATE", false],
  ["SHARE", "NO KEY UPDATE", true],
  ["KEY SHARE", "UPDATE", true],
] as const)
  test(`#985 row locks ${held} / ${requested}`, () =>
    sessions(async (a, b) => {
      await a.query("CREATE TABLE locks(id int PRIMARY KEY); INSERT INTO locks VALUES(1)");
      await a.query(`BEGIN; SELECT * FROM locks FOR ${held}`);
      await b.query("BEGIN");
      const result = b.query(`SELECT * FROM locks FOR ${requested} NOWAIT`).then(
        () => "ok",
        (error) => error.code,
      );
      expect(await result).toBe(conflict ? "55P03" : "ok");
    }));

for (const setting of ["lock_timeout", "statement_timeout"])
  test(`#986 ${setting} cancels both row and advisory waits`, () =>
    sessions(async (a, b) => {
      await a.query("CREATE TABLE locks(id int PRIMARY KEY); INSERT INTO locks VALUES(1)");
      await a.query("BEGIN; SELECT * FROM locks FOR UPDATE; SELECT pg_advisory_xact_lock(887766)");
      await b.query(`SET ${setting}='50ms'`);
      const expected = setting === "lock_timeout" ? "55P03" : "57014";
      await expect(b.query("SELECT * FROM locks FOR UPDATE")).rejects.toMatchObject({ code: expected });
      await expect(b.query("SELECT pg_advisory_lock(887766)")).rejects.toMatchObject({ code: expected });
      await a.query("COMMIT");
      expect((await b.query("SELECT * FROM locks FOR UPDATE")).rows).toEqual([{ id: 1 }]);
    }));

test("#987 repeatable read snapshot starts at first query and detects changed rows", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE iso(id int PRIMARY KEY,n int); INSERT INTO iso VALUES(1,10),(2,20)");
    await a.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await b.query("INSERT INTO iso VALUES(3,30)");
    expect((await a.query("SELECT count(*)::int AS n FROM iso")).rows).toEqual([{ n: 3 }]);
    await b.query("DELETE FROM iso WHERE id=3; UPDATE iso SET n=11 WHERE id=1");
    expect((await a.query("SELECT count(*)::int AS n FROM iso")).rows).toEqual([{ n: 3 }]);
    await expect(a.query("UPDATE iso SET n=12 WHERE id=1")).rejects.toMatchObject({ code: "40001" });
  }));

test("#987 serializable write skew aborts a participant", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE roster(id int PRIMARY KEY,on_call bool); INSERT INTO roster VALUES(1,true),(2,true)");
    await a.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await b.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await a.query("SELECT count(*) FROM roster WHERE on_call");
    await b.query("SELECT count(*) FROM roster WHERE on_call");
    await a.query("UPDATE roster SET on_call=false WHERE id=1");
    await b.query("UPDATE roster SET on_call=false WHERE id=2");
    await a.query("COMMIT");
    await expect(b.query("COMMIT")).rejects.toMatchObject({ code: "40001" });
  }));

for (const holder of ["LOCK TABLE rel IN ACCESS EXCLUSIVE MODE", "ALTER TABLE rel ADD COLUMN c int"])
  test(`#988 ${holder} blocks SELECT`, () =>
    sessions(async (a, b) => {
      await a.query("CREATE TABLE rel(id int PRIMARY KEY)");
      await a.query(`BEGIN; ${holder}`);
      const read = b.query("SELECT * FROM rel");
      await pending(read);
      await a.query("COMMIT");
      await read;
    }));

for (const concurrent of [false, true])
  test(`#988 CREATE INDEX ${concurrent ? "CONCURRENTLY" : ""} waits for older writer`, () =>
    sessions(async (a, b) => {
      await a.query("CREATE TABLE rel(id int PRIMARY KEY,n int); INSERT INTO rel VALUES(1,1)");
      await a.query("BEGIN; UPDATE rel SET n=2");
      const index = b.query(`CREATE INDEX ${concurrent ? "CONCURRENTLY" : ""} rel_n ON rel(n)`);
      await pending(index);
      await a.query("COMMIT");
      await index;
    }));

test("#988 pg_locks and NOWAIT expose relation locks", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE rel(id int PRIMARY KEY); INSERT INTO rel VALUES(1)");
    await a.query("BEGIN; UPDATE rel SET id=id");
    const locks = await a.query(
      "SELECT mode,granted FROM pg_locks WHERE locktype='relation' AND relation='rel'::regclass AND mode='RowExclusiveLock'",
    );
    expect(locks.rows).toEqual([{ mode: "RowExclusiveLock", granted: true }]);
    await b.query("BEGIN");
    await expect(b.query("LOCK TABLE rel IN ACCESS EXCLUSIVE MODE NOWAIT")).rejects.toMatchObject({ code: "55P03" });
  }));

test("#989 NOTIFY rollback, savepoints, duplicates, and listener transaction boundary", () =>
  sessions(async (a, b) => {
    const channel = `wire_notify_${process.pid}_${serial}`;
    const seen: string[] = [];
    b.on("notification", (message) => {
      if (message.channel === channel) seen.push(message.payload!);
    });
    await b.query(`LISTEN ${channel}`);
    await a.query(`BEGIN; NOTIFY ${channel},'rolled'; ROLLBACK`);
    await b.query("BEGIN");
    await a.query(
      `BEGIN; SELECT pg_notify('${channel}','one'); SAVEPOINT s; NOTIFY ${channel},'discarded'; ROLLBACK TO s; NOTIFY ${channel},'one'; NOTIFY ${channel},'two'; COMMIT`,
    );
    await delay();
    expect(seen).toEqual([]);
    await b.query("COMMIT");
    await delay();
    expect(seen).toEqual(["one", "two"]);
  }));

test("#985 every row-lock mode follows the PostgreSQL 18 conflict matrix", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE matrix(id int PRIMARY KEY,n int); INSERT INTO matrix VALUES(1,0)");
    const modes = ["KEY SHARE", "SHARE", "NO KEY UPDATE", "UPDATE"];
    const masks = [8, 12, 14, 15];
    for (let held = 0; held < 4; held++)
      for (let requested = 0; requested < 4; requested++) {
        await a.query(`BEGIN; SELECT * FROM matrix FOR ${modes[held]}`);
        await b.query("BEGIN");
        const result = await b.query(`SELECT * FROM matrix FOR ${modes[requested]} NOWAIT`).then(
          () => "ok",
          (e) => e.code,
        );
        expect(result, `${modes[held]} / ${modes[requested]}`).toBe(masks[held]! & (1 << requested) ? "55P03" : "ok");
        await b.query("ROLLBACK");
        await a.query("ROLLBACK");
      }
    await a.query("BEGIN; SELECT * FROM matrix FOR KEY SHARE");
    await b.query("SET lock_timeout='60ms'");
    expect((await b.query("UPDATE matrix SET n=1 WHERE id=1 RETURNING n")).rows).toEqual([{ n: 1 }]);
  }));

test("#988 every relation-lock mode follows the PostgreSQL 18 conflict matrix", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE matrix(id int)");
    const modes = [
      "ACCESS SHARE",
      "ROW SHARE",
      "ROW EXCLUSIVE",
      "SHARE UPDATE EXCLUSIVE",
      "SHARE",
      "SHARE ROW EXCLUSIVE",
      "EXCLUSIVE",
      "ACCESS EXCLUSIVE",
    ];
    const masks = [128, 192, 240, 248, 236, 252, 254, 255];
    for (let held = 0; held < 8; held++)
      for (let requested = 0; requested < 8; requested++) {
        await a.query(`BEGIN; LOCK TABLE matrix IN ${modes[held]} MODE`);
        await b.query("BEGIN");
        const result = await b.query(`LOCK TABLE matrix IN ${modes[requested]} MODE NOWAIT`).then(
          () => "ok",
          (e) => e.code,
        );
        expect(result, `${modes[held]} / ${modes[requested]}`).toBe(masks[held]! & (1 << requested) ? "55P03" : "ok");
        await b.query("ROLLBACK");
        await a.query("ROLLBACK");
      }
  }));

test("#980 a foreign-key wait retries with its originally allocated default identity", () =>
  sessions(async (a, b) => {
    await a.query(
      "CREATE TABLE p(id int PRIMARY KEY); INSERT INTO p VALUES(1); CREATE TABLE ch(id serial PRIMARY KEY,pid int REFERENCES p)",
    );
    await a.query("BEGIN; DELETE FROM p WHERE id=1");
    const result = b.query("INSERT INTO ch(pid) VALUES(1) RETURNING id");
    await pending(result);
    await a.query("ROLLBACK");
    expect((await result).rows).toEqual([{ id: 1 }]);
    expect((await b.query("SELECT last_value::int AS n FROM ch_id_seq")).rows).toEqual([{ n: 1 }]);
  }));

test("#987 a unique conflict outside a repeatable-read snapshot fails at INSERT", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE rr(id int PRIMARY KEY,n int)");
    await a.query("BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT * FROM rr");
    await b.query("INSERT INTO rr VALUES(1,1)");
    await expect(a.query("INSERT INTO rr VALUES(1,2)")).rejects.toMatchObject({ code: "23505" });
    await a.query("ROLLBACK");
    await a.query("BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT * FROM rr");
    await b.query("INSERT INTO rr VALUES(2,1)");
    await expect(
      a.query("INSERT INTO rr VALUES(2,2) ON CONFLICT(id) DO UPDATE SET n=excluded.n"),
    ).rejects.toMatchObject({ code: "40001" });
  }));

test("#988 an exclusive DDL waiter queues new readers and timeout wakes them", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE queued(id int); INSERT INTO queued VALUES(1)");
    const schema = (await a.query("SELECT current_schema() AS name")).rows[0].name;
    const c = new pg.Client({ connectionString: oracle ?? server!.connectionString });
    await c.connect();
    await c.query(`SET search_path=${schema}`);
    try {
      await a.query("BEGIN; SELECT * FROM queued");
      await b.query("SET lock_timeout='200ms'");
      const ddl = b.query("ALTER TABLE queued ADD COLUMN n int").then(
        () => "ok",
        (e) => e.code,
      );
      await pending(ddl);
      const read = c.query("SELECT * FROM queued");
      await pending(read);
      expect(await ddl).toBe("55P03");
      expect((await read).rows).toEqual([{ id: 1 }]);
    } finally {
      await c.end();
    }
  }));

test("#988 timed-out concurrent index keeps its invalid catalog entry and clears progress", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE build_wait(id int); INSERT INTO build_wait VALUES(1)");
    await a.query("BEGIN; UPDATE build_wait SET id=2");
    await b.query("SET lock_timeout='50ms'");
    await expect(b.query("CREATE INDEX CONCURRENTLY build_failed ON build_wait(id)")).rejects.toMatchObject({
      code: "55P03",
    });
    expect((await b.query("SELECT indisvalid FROM pg_index WHERE indexrelid='build_failed'::regclass")).rows).toEqual([
      { indisvalid: false },
    ]);
    expect(
      (await b.query("SELECT command FROM pg_stat_progress_create_index WHERE relid='build_wait'::regclass")).rows,
    ).toEqual([]);
  }));

test("#982/#984 an upsert UPDATE locks its changed row for a projected locking reader", () =>
  sessions(async (a, b) => {
    await a.query("CREATE TABLE upsert_row(id int PRIMARY KEY,n int); INSERT INTO upsert_row VALUES(1,1)");
    await a.query("BEGIN; INSERT INTO upsert_row VALUES(1,2) ON CONFLICT(id) DO UPDATE SET n=excluded.n");
    const read = b.query("SELECT n FROM upsert_row WHERE id=1 FOR UPDATE");
    await pending(read);
    await a.query("COMMIT");
    expect((await read).rows).toEqual([{ n: 2 }]);
  }));

// #1350: the locked tables come from the parsed FROM clause and OF, not from the first FROM in the text
describe("#1350 a locking read locks the rows of the tables it names", () => {
  const TABLES = ["jobs", "owners", '"from ""x"'];
  const SETUP = `
    CREATE TABLE owners(id int PRIMARY KEY, name text); INSERT INTO owners VALUES(1,'a'),(2,'b');
    CREATE TABLE jobs(id int PRIMARY KEY, owner int, note text); INSERT INTO jobs VALUES(1,2,'x'),(2,2,'y'),(3,1,'z');
    CREATE TABLE "from ""x"(id int PRIMARY KEY, "from" int); INSERT INTO "from ""x" VALUES(1,5),(2,6)`;
  const NAME = "(SELECT o.name FROM owners o WHERE o.id = j.owner)";

  const cases: Array<[label: string, sql: string, rows: unknown[][], locked: string[], params?: unknown[]]> = [
    [
      "a subquery before the main FROM",
      `SELECT j.id, ${NAME} AS name FROM jobs j ORDER BY j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
      [[1, "b"]],
      ["jobs 1"],
    ],
    [
      "ORDER BY that subquery's alias",
      `SELECT j.id, ${NAME} AS name FROM jobs j ORDER BY name, id FOR UPDATE LIMIT 1`,
      [[3, "a"]],
      ["jobs 3"],
    ],
    [
      "ORDER BY an alias that hides a column",
      "SELECT -id AS id FROM jobs ORDER BY id LIMIT 1 FOR UPDATE",
      [[-3]],
      ["jobs 3"],
    ],
    [
      "FROM in a string",
      "SELECT 'x from owners', id FROM jobs WHERE id = 1 FOR UPDATE",
      [["x from owners", 1]],
      ["jobs 1"],
    ],
    ["FROM in a comment", "SELECT id /* from owners */ FROM jobs WHERE id = 1 FOR UPDATE", [[1]], ["jobs 1"]],
    [
      "FROM in EXTRACT",
      "SELECT extract(year FROM date '2020-01-01')::int, id FROM jobs WHERE id = 1 FOR UPDATE",
      [[2020, 1]],
      ["jobs 1"],
    ],
    ["FROM in quoted names", 'SELECT q."from" FROM "from ""x" q WHERE id = 2 FOR UPDATE OF q', [[6]], ['"from ""x" 2']],
    [
      "a CTE that reads another table",
      "WITH o AS (SELECT id FROM owners) SELECT j.id FROM jobs j JOIN o ON o.id = j.owner WHERE j.id = 1 FOR UPDATE",
      [[1]],
      ["jobs 1"],
    ],
    ["a CTE named like a table", "WITH jobs AS (SELECT 7 AS id) SELECT id FROM jobs FOR UPDATE", [[7]], []],
    [
      "OF the second table of a join",
      "SELECT j.id, o.name FROM owners o JOIN jobs j ON j.owner = o.id WHERE j.id = 1 FOR UPDATE OF j",
      [[1, "b"]],
      ["jobs 1"],
    ],
    [
      "every table of a join",
      "SELECT j.id, o.name FROM owners o JOIN jobs j ON j.owner = o.id WHERE j.id = 1 FOR UPDATE",
      [[1, "b"]],
      ["jobs 1", "owners 2"],
    ],
    [
      "one side of a self-join",
      "SELECT a.id, b.id FROM jobs a JOIN jobs b ON b.id = a.id + 1 WHERE a.id = 1 FOR UPDATE OF b",
      [[1, 2]],
      ["jobs 2"],
    ],
    [
      "a clause for each table",
      "SELECT j.id FROM jobs j, owners o WHERE j.id = 1 AND o.id = 1 FOR UPDATE OF j FOR SHARE OF o SKIP LOCKED",
      [[1]],
      ["jobs 1", "owners 1"],
    ],
    [
      "the preserved side of an outer join",
      "SELECT j.id, o.id FROM owners o LEFT JOIN jobs j ON j.owner = o.id AND j.id = 3 ORDER BY 2 FOR UPDATE OF o",
      [
        [3, 1],
        [null, 2],
      ],
      ["owners 1", "owners 2"],
    ],
    ["renamed columns", "SELECT x.k FROM jobs AS x(k, w) WHERE x.k = 2 FOR UPDATE OF x", [[2]], ["jobs 2"]],
    ["ONLY", "SELECT id FROM ONLY jobs WHERE id = 2 FOR UPDATE", [[2]], ["jobs 2"]],
    ["a comment after the clause", "SELECT id FROM jobs WHERE id = 1 FOR UPDATE -- x", [[1]], ["jobs 1"]],
    ["a clause in a comment", "SELECT id FROM jobs WHERE id = 1 -- for update", [[1]], []],
    ["OFFSET", "SELECT id FROM jobs ORDER BY id OFFSET 1 LIMIT 1 FOR UPDATE", [[2]], ["jobs 1", "jobs 2"]],
    ["a LIMIT parameter", "SELECT id FROM jobs ORDER BY id FOR UPDATE SKIP LOCKED LIMIT $1", [[1]], ["jobs 1"], [1]],
  ];
  for (const [label, sql, rows, locked, params] of cases)
    test(label, () =>
      sessions(async (a, b) => {
        await a.query(SETUP);
        await a.query("BEGIN");
        const result = await a.query({ text: sql, values: params ?? [], rowMode: "array" });
        expect(result.rows).toEqual(rows);
        expect(result.fields).toHaveLength(rows[0]!.length);
        const held: string[] = [];
        for (const table of TABLES) {
          const free = (await b.query(`SELECT id FROM ${table} FOR UPDATE SKIP LOCKED`)).rows.map((row) => row.id);
          const all = (await b.query(`SELECT id FROM ${table} ORDER BY id`)).rows.map((row) => row.id);
          held.push(...all.filter((id) => !free.includes(id)).map((id) => `${table} ${id}`));
        }
        expect(held).toEqual(locked);
      }),
    );

  test("two workers claim different jobs, whichever side of LIMIT the clause is on", () =>
    sessions(async (a, b) => {
      await a.query(SETUP);
      await a.query("BEGIN");
      await b.query("BEGIN");
      const claim = `SELECT j.id, ${NAME} AS name FROM jobs j ORDER BY j.id`;
      expect((await a.query(`${claim} FOR UPDATE OF j SKIP LOCKED LIMIT 1`)).rows).toEqual([{ id: 1, name: "b" }]);
      expect((await b.query(`${claim} LIMIT $1 FOR UPDATE OF j SKIP LOCKED`, [1])).rows).toEqual([
        { id: 2, name: "b" },
      ]);
      await expect(b.query(`${claim} FOR UPDATE OF j NOWAIT`)).rejects.toMatchObject({
        code: "55P03",
        message: 'could not obtain lock on row in relation "jobs"',
      });
    }));

  test("a row of NULLs in a table without a key is locked", () =>
    sessions(async (a, b) => {
      await a.query("CREATE TABLE flag(v int); INSERT INTO flag VALUES(NULL)");
      await a.query("BEGIN; UPDATE flag SET v = 1 WHERE v IS NULL");
      await expect(b.query("SELECT v FROM flag FOR UPDATE NOWAIT")).rejects.toMatchObject({ code: "55P03" });
      await a.query("ROLLBACK; BEGIN; SELECT v FROM flag FOR UPDATE");
      const update = b.query("UPDATE flag SET v = 2 WHERE v IS NULL");
      await pending(update);
      await a.query("COMMIT");
      expect((await update).rowCount).toBe(1);
    }));

  test("a read-only transaction refuses the clause", () =>
    sessions(async (a) => {
      await a.query(SETUP);
      await a.query("BEGIN READ ONLY");
      await expect(a.query("SELECT id FROM jobs FOR UPDATE")).rejects.toMatchObject({ code: "25006" });
    }));

  test("INSERT ... SELECT ... FOR UPDATE reports the rows it wrote", () =>
    sessions(async (a) => {
      await a.query(SETUP);
      const insert = await a.query("INSERT INTO owners SELECT id + 10, note FROM jobs WHERE id < 3 FOR UPDATE");
      expect(insert.rowCount).toBe(2);
    }));
});
