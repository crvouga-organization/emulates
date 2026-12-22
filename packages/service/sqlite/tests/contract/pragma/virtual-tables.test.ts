import { scriptParity } from "../helpers.ts";

const counters = false;

/** What both forms of the pragma say. The hidden columns that name a language are missing here. */
const describe = (table: string): string[] => [
  `PRAGMA table_info(${table})`,
  `SELECT name, type, "notnull", pk, hidden FROM pragma_table_xinfo('${table}') WHERE name NOT LIKE '%lang%'`,
];

scriptParity(
  "columns of virtual tables",
  [
    "CREATE VIRTUAL TABLE f USING fts5(a, 'b c', d UNINDEXED)",
    "CREATE VIRTUAL TABLE f4 USING fts4(a TEXT, b)",
    "CREATE VIRTUAL TABLE contentless USING fts5(a, content='')",
    "CREATE VIRTUAL TABLE r USING rtree(id, x0, x1, +label TEXT)",
    "CREATE VIRTUAL TABLE i USING rtree_i32(id, x0, x1)",
    "CREATE VIRTUAL TABLE g USING geopoly(a TEXT, b)",
    "CREATE VIRTUAL TABLE words USING fts5vocab(f, col)",
    "CREATE VIRTUAL TABLE words4 USING fts4aux(f4)",
    ...["f", "f4", "contentless", "r", "i", "g", "words", "words4"].flatMap(describe),
    "SELECT name, type, tbl_name FROM sqlite_master WHERE name IN ('f', 'f4', 'r', 'g', 'words')",
  ],
  { counters },
);

scriptParity(
  "columns of views",
  [
    `CREATE TABLE t(i INTEGER, n INT, t TEXT, v VARCHAR(20), b BLOB, d DECIMAL(10,2), r REAL, bare, dt DATETIME, q "odd type")`,
    "CREATE TABLE u(i INTEGER PRIMARY KEY, x)",
    "CREATE VIRTUAL TABLE rt USING rtree(id, x0, x1, +label TEXT)",
    "CREATE VIRTUAL TABLE ft USING fts5(a)",
    ...[
      "SELECT * FROM t",
      "SELECT i, i + 1, i AS k, +i, (i), t COLLATE NOCASE, v COLLATE NOCASE FROM t",
      "SELECT CAST(t AS INTEGER), CAST(i AS TEXT), CAST(i AS VARCHAR(5)), CAST(i AS NUMERIC), CAST(i AS BLOB) FROM t",
      "SELECT 1, 'x', NULL, 1.5, x'00'",
      "SELECT count(*), sum(i), max(t), min(d), avg(r), group_concat(t) FROM t",
      "SELECT (SELECT t FROM t), (SELECT max(i) FROM t), EXISTS (SELECT 1)",
      "SELECT CASE WHEN i THEN t ELSE v END, coalesce(t, v), t || v, i = 1, NOT i, -i FROM t",
      "SELECT i FROM t UNION SELECT t FROM t",
      "SELECT 1 UNION SELECT i FROM t",
      "SELECT NULL UNION SELECT t FROM t",
      "SELECT bare FROM t UNION SELECT i FROM t",
      "SELECT * FROM (SELECT i, i + 1 AS p, bare, v, 1 AS one FROM t)",
      "WITH c AS (SELECT i, t || 'x' AS s, bare FROM t) SELECT * FROM c",
      "SELECT * FROM t JOIN u USING (i)",
      "SELECT t.*, u.x FROM t LEFT JOIN u ON u.i = t.i",
      "SELECT * FROM rt",
      "SELECT * FROM ft",
      "SELECT a, rank, rowid FROM ft",
      "SELECT rowid, oid FROM t",
      "SELECT rowid FROM u",
      "SELECT value, key, type FROM json_each('[1]')",
      "SELECT row_number() OVER (), i FROM t",
      "VALUES (1, 'x'), ('y', 2)",
      "SELECT * FROM sqlite_master",
    ].flatMap((select, index) => [
      `CREATE VIEW v${index} AS ${select}`,
      `CREATE VIEW w${index} AS SELECT * FROM v${index}`,
      ...describe(`v${index}`),
      // Through a view, SQLite looks at another SELECT of a UNION for the type.
      ...(select.includes(" UNION ") ? [] : describe(`w${index}`)),
    ]),
    "CREATE VIEW named(one, two) AS SELECT i, t || 'x' FROM t",
    ...describe("named"),
    ...describe("missing"),
  ],
  { counters },
);
