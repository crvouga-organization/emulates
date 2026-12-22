import { Database as Native } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { oracleIsAtLeast } from "../../harness/oracle.ts";

/**
 * What is equal, and what is greater, for each type and collation of a column and each kind of
 * value. A lookup in an index, a hash of a join and the plain comparison all have to agree on it.
 */
const VALUES = [
  ...["1", "5", "5.0", "5.5", "'5'", "'5.0'", "'05'", "' 5'", "'abc'", "'ABC'", "'abc '", "X'35'", "NULL", "-1", "''"],
  ...["9007199254740993", "9007199254740992.0"],
];
const PROBES = [
  ...VALUES,
  ...["CAST('5' AS TEXT)", "CAST(5 AS INTEGER)", "CAST('05' AS TEXT)", "CAST(5 AS REAL)", "CAST('5' AS BLOB)"],
  ...["+5", "1+4"],
];
const TYPES = ["TEXT", "INTEGER", "REAL", "NUMERIC", "", "BLOB", "TEXT COLLATE NOCASE", "TEXT COLLATE RTRIM"];

/**
 * SQLite before 3.54 finds texts such as `5.0` in a grouped TEXT column when it looks for a number
 * that a CAST gives. There the engine is compared with what 3.54.1 answers.
 */
const CAPTURED: ReadonlyMap<string, string> = new Map(
  oracleIsAtLeast(3, 54)
    ? []
    : ["INTEGER", "REAL"].map((type) => [
        `a group: SELECT id FROM v0 WHERE v = CAST(5 AS ${type}) ORDER BY id`,
        "[[5],[6],[7],[8]]",
      ]),
);

function open(setup: string[], source = ""): { same: (sql: string) => void } {
  const native = new Native(":memory:");
  const memory = new Database();
  for (const sql of setup) for (const db of [native, memory]) db.exec(sql);
  const read = (db: Native | Database, sql: string): string => {
    try {
      const rows = db.prepare(sql).all() as Record<string, unknown>[];
      // Whether a large integer comes as a number or a bigint is for the driver.
      return JSON.stringify(rows.map(Object.values), (_, value) => (typeof value === "bigint" ? Number(value) : value));
    } catch (error) {
      return (error as Error).message;
    }
  };
  return { same: (sql) => expect(read(memory, sql), sql).toBe(CAPTURED.get(`${source}: ${sql}`) ?? read(native, sql)) };
}

const tables = TYPES.flatMap((type, n) => [
  `CREATE TABLE t${n}(id INTEGER PRIMARY KEY, k TEXT, v ${type})`,
  ...VALUES.map((value, i) => `INSERT INTO t${n} VALUES (${i + 1}, 'a', ${value})`),
  ...VALUES.map((_, i) => `INSERT INTO t${n} VALUES (${i + 101}, 'b', ${1000 + i})`),
]);

describe("M3 comparisons by type, collation and index", () => {
  for (const [name, columns] of [
    ["without an index", null],
    ["with an index on the column", "(v)"],
    ["with an index that begins with another column", "(k, v)"],
  ] as const) {
    test(`${name}: values`, () => {
      const { same } = open([
        ...tables,
        ...(columns ? TYPES.map((_, n) => `CREATE INDEX i${n} ON t${n}${columns}`) : []),
      ]);
      for (const n of TYPES.keys()) {
        for (const probe of PROBES) {
          for (const op of ["=", "<", "<=", ">", ">="]) same(`SELECT id FROM t${n} WHERE v ${op} ${probe} ORDER BY id`);
          same(`SELECT id FROM t${n} WHERE k = 'a' AND v = ${probe} ORDER BY id`);
          same(`SELECT id FROM t${n} WHERE v BETWEEN 1 AND ${probe} ORDER BY id`);
          same(`SELECT id FROM t${n} WHERE v IN (${probe}, 1) ORDER BY id`);
        }
        same(`SELECT id FROM t${n} ORDER BY v, id`);
        same(`SELECT min(v), max(v), count(v), count(DISTINCT v) FROM t${n}`);
        same(`SELECT count(*) FROM t${n} GROUP BY v ORDER BY min(id)`);
      }
    });

    test(`${name}: columns`, () => {
      const { same } = open([
        ...tables,
        ...(columns ? TYPES.map((_, n) => `CREATE INDEX i${n} ON t${n}${columns}`) : []),
      ]);
      for (const n of TYPES.keys())
        for (const m of TYPES.keys()) {
          same(`SELECT a.id, b.id FROM t${n} a JOIN t${m} b ON a.v = b.v ORDER BY 1, 2`);
          same(`SELECT a.id, b.id FROM t${n} a LEFT JOIN t${m} b ON b.v = a.v ORDER BY 1, 2`);
          same(`SELECT a.id, b.id FROM t${n} a FULL JOIN t${m} b ON a.v = b.v ORDER BY 1, 2`);
          same(`SELECT a.id, b.id FROM t${n} a JOIN t${m} b ON a.k = b.k AND a.v = b.v ORDER BY 1, 2`);
          same(`SELECT a.id, b.id FROM t${n} a, t${m} b WHERE a.v = b.v ORDER BY 1, 2`);
          same(`SELECT a.id, b.id FROM t${n} a JOIN t${m} b USING (v) ORDER BY 1, 2`);
          same(`SELECT id FROM t${n} WHERE v IN (SELECT v FROM t${m} WHERE k = 'a' AND v IS NOT NULL) ORDER BY id`);
          same(`SELECT id FROM t${n} a WHERE EXISTS (SELECT 1 FROM t${m} b WHERE b.v = a.v) ORDER BY id`);
        }
    });
  }
});

/**
 * The same for a column that comes through something else. Left out: a compound whose arms have
 * columns of different types, where SQLite leaves it open whose affinity the column has.
 */
const SOURCES: Record<string, (table: string) => string> = {
  "a view": (t) => `SELECT id, v FROM ${t}`,
  "an expression": (t) => `SELECT id, +v AS v FROM ${t}`,
  "a cast": (t) => `SELECT id, CAST(v AS TEXT) AS v FROM ${t}`,
  "a compound": (t) => `SELECT id, v FROM ${t} UNION ALL SELECT id + 50, v FROM ${t} WHERE id < 7`,
  "a group": (t) => `SELECT max(id) AS id, v FROM ${t} GROUP BY v`,
  "a window": (t) => `SELECT id, max(v) OVER (PARTITION BY id) AS v FROM ${t}`,
  "a scalar subquery": (t) => `SELECT id, (SELECT i.v FROM ${t} i WHERE i.id = o.id) AS v FROM ${t} o`,
};

describe("M3 comparisons of a column that comes through", () => {
  for (const [name, select] of Object.entries(SOURCES))
    test(name, () => {
      const { same } = open(
        [
          ...tables.filter((sql) => !/'b'/.test(sql)),
          ...TYPES.map((_, n) => `CREATE VIEW v${n} AS ${select(`t${n}`)}`),
        ],
        name,
      );
      for (const n of TYPES.keys()) {
        for (const probe of PROBES)
          for (const op of ["=", "<", ">="]) same(`SELECT id FROM v${n} WHERE v ${op} ${probe} ORDER BY id`);
        same(`SELECT id, typeof(v), v FROM v${n} ORDER BY id`);
        same(`SELECT id FROM v${n} ORDER BY v, id`);
        same(`SELECT count(*), min(id) FROM v${n} GROUP BY v ORDER BY 2`);
        same(`SELECT count(DISTINCT v) FROM v${n}`);
        same(`WITH c AS (SELECT v FROM v${n}) SELECT count(*) FROM c WHERE v = '5'`);
        for (const m of TYPES.keys()) {
          same(`SELECT a.id AS a, b.id AS b FROM v${n} a JOIN t${m} b ON a.v = b.v ORDER BY 1, 2`);
          same(`SELECT a.id AS a, b.id AS b FROM t${m} a LEFT JOIN v${n} b ON a.v = b.v ORDER BY 1, 2`);
          same(`SELECT id FROM t${m} WHERE v IN (SELECT v FROM v${n} WHERE v IS NOT NULL) ORDER BY id`);
          same(`SELECT id FROM v${n} WHERE v IN (SELECT v FROM t${m} WHERE v IS NOT NULL) ORDER BY id`);
        }
      }
    });
});
