import { scriptParity } from "../helpers.ts";

const counters = false;

for (const detail of ["full", "column", "none"])
  scriptParity(
    `words of FTS5 with detail=${detail}`,
    [
      `CREATE VIRTUAL TABLE f USING fts5(a, c UNINDEXED, b, detail=${detail})`,
      "INSERT INTO f(rowid, a, c, b) VALUES (2, 'x y x', 'x', 'x'), (1, 'y', 'z', 'x x'), (3, '', '', 'y x'), (-1, 'x', 0, NULL)",
      ...["row", "col", "instance"].flatMap((type) => [
        `CREATE VIRTUAL TABLE v_${type} USING fts5vocab(f, ${type})`,
        `SELECT * FROM v_${type}`,
        `SELECT * FROM v_${type} WHERE term = 'y'`,
        `SELECT * FROM v_${type} WHERE term > 'x' ORDER BY term DESC`,
      ]),
      "DELETE FROM f WHERE rowid < 2",
      "SELECT * FROM v_row",
      ...["b : x", "{a c b} : x", "^x", "x y", '"x y"', "NEAR(x y)", "NEAR(x)", 'b : "x y"'].map(
        (query) => `SELECT rowid FROM f WHERE f MATCH '${query}'`,
      ),
      "SELECT rowid FROM f WHERE b MATCH 'x'",
    ],
    { counters },
  );

scriptParity(
  "words of FTS4",
  [
    "CREATE VIRTUAL TABLE f USING fts4(a, b)",
    "INSERT INTO f(docid, a, b) VALUES (2, 'x y x', 'x')",
    "INSERT INTO f(docid, a, b) VALUES (1, 'y', 'x x')",
    "CREATE VIRTUAL TABLE v USING fts4aux(f)",
    "SELECT * FROM v",
    "SELECT * FROM v WHERE term = 'x'",
    "SELECT term, documents FROM v WHERE col = '*'",
    "DELETE FROM f WHERE docid = 2",
    "SELECT * FROM v",
  ],
  { counters },
);

scriptParity(
  "tables that list words",
  [
    "CREATE VIRTUAL TABLE f USING fts5(a)",
    "INSERT INTO f VALUES ('x y')",
    ...["f, row", "'f', \"col\"", "f, ROW", "nope, row", "f, 'nope'", "f"].flatMap((declaration) => [
      `CREATE VIRTUAL TABLE v USING fts5vocab(${declaration})`,
      "SELECT * FROM v",
      "DROP TABLE IF EXISTS v",
    ]),
    "CREATE VIRTUAL TABLE v USING fts5vocab(f, row)",
    "INSERT INTO v VALUES ('z', 1, 1)",
    "DELETE FROM v",
    "DROP TABLE f",
    "SELECT * FROM v",
  ],
  { counters },
);
