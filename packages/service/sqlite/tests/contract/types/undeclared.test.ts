import { scriptParity } from "../helpers.ts";

/**
 * A column without a declared type compares its values as they are, and keeps the other side from being
 * converted too. The columns of table functions and most of those of virtual tables have no type.
 */
scriptParity(
  "columns without a declared type beside others",
  [
    "CREATE TABLE t(i INTEGER, t TEXT, r REAL, n NUMERIC, b)",
    "INSERT INTO t VALUES (5, '5', 5, 5, 5), (6, '6', 6.5, '6.5', '6'), (NULL, 'x', NULL, 'x', 'x')",
    "CREATE VIRTUAL TABLE f USING fts5(a)",
    "INSERT INTO f(rowid, a) VALUES (1, 5), (2, '6'), (3, 6.5), (4, 'x')",
    "CREATE VIRTUAL TABLE f4 USING fts4(a)",
    "INSERT INTO f4(docid, a) VALUES (1, 5), (2, '6')",
    "CREATE VIRTUAL TABLE rt USING rtree(id, x0, x1, +l)",
    "INSERT INTO rt VALUES (5, 5, 6, 5), (6, 6, 7, '6')",
    "CREATE VIEW w AS SELECT value AS v FROM json_each('[5, \"6\"]')",
    ...["i", "t", "r", "n", "b"].flatMap((column) => [
      `SELECT rowid FROM t WHERE ${column} IN (SELECT value FROM json_each('[5, "6", 6.5, "x"]'))`,
      `SELECT t.rowid, value FROM t JOIN json_each('[5, "5", 6, "6", 6.5, "6.5", "x"]') ON value = t.${column}`,
      `SELECT t.rowid, value FROM t, json_each('[5, "5"]') WHERE value < t.${column}`,
      `SELECT t.rowid, (SELECT value FROM json_each('[5]')) = ${column} FROM t`,
      `SELECT t.rowid, v FROM t JOIN w ON v = t.${column}`,
      `SELECT rowid FROM t WHERE ${column} IN (SELECT a FROM f)`,
      `SELECT t.rowid AS one, f.rowid AS other FROM t JOIN f ON f.a = t.${column}`,
      `SELECT t.rowid AS one, f4.rowid AS other FROM t JOIN f4 ON f4.a = t.${column}`,
      `SELECT t.rowid, rt.id FROM t JOIN rt ON rt.id = t.${column}`,
      `SELECT t.rowid, rt.id FROM t JOIN rt ON rt.x0 = t.${column}`,
      `SELECT t.rowid, rt.id FROM t JOIN rt ON rt.l = t.${column}`,
      `SELECT t.rowid, p.cid FROM t JOIN pragma_table_info('t') p ON p.cid = t.${column} - 5`,
    ]),
  ],
  { counters: false },
);
