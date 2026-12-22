import { scriptParity } from "../helpers.ts";

const counters = false;

const TEXTS = [
  "(1, 'one two', 'Three words: one two. And then one, two and three; the end of it.')",
  "(2, 'three', 'one one one two three one')",
  "(3, 'It ends here. One more: two', 'nothing')",
  "(4, 'a b c d e f g h i one j k l m n o p q r s t u v w x y z two', NULL)",
  "(5, '', 'one')",
  "(6, 12, 'two one two')",
];

const ROWS5 = [
  "CREATE VIRTUAL TABLE f USING fts5(a, b)",
  ...TEXTS.map((row) => `INSERT INTO f(rowid, a, b) VALUES ${row}`),
];

scriptParity(
  "highlight() and snippet() of FTS5",
  [
    ...ROWS5,
    ...[
      "one",
      "one two",
      '"one two"',
      "one OR three",
      "NEAR(one two, 1)",
      "o*",
      "b : one",
      "^one",
      "one NOT three",
    ].flatMap((query) => [
      `SELECT rowid, highlight(f, 0, '[', ']'), highlight(f, 1, '[', ']') FROM f WHERE f MATCH '${query}'`,
      ...[1, 3, 8, 64].map(
        (size) =>
          `SELECT rowid, snippet(f, -1, '[', ']', '…', ${size}), snippet(f, 0, '[', ']', '…', ${size}), snippet(f, 1, '[', ']', '…', ${size}) FROM f WHERE f MATCH '${query}'`,
      ),
    ]),
    "SELECT rowid, highlight(f, 0, '[', ']'), snippet(f, 1, '[', ']', '…', 3) FROM f",
    "SELECT highlight(f, 0, NULL, ']') FROM f WHERE f MATCH 'one'",
    "SELECT highlight(f, 5, '[', ']') FROM f WHERE f MATCH 'one'",
    "SELECT highlight(f, 0, '[') FROM f WHERE f MATCH 'one'",
    "SELECT snippet(f, 9, '[', ']', '..', 4) FROM f WHERE f MATCH 'one'",
    "SELECT snippet(f, 0, '[', ']', '..') FROM f WHERE f MATCH 'one'",
    "SELECT snippet(f) FROM f WHERE f MATCH 'one'",
    "SELECT highlight('f', 0, '[', ']') FROM f WHERE f MATCH 'one'",
  ],
  { counters },
);

scriptParity(
  "bm25() and rank",
  [
    ...ROWS5,
    ...["one", "one two", '"one two"', "one OR three", "three", "a : one", "nothing"].flatMap((query) => [
      `SELECT rowid, rank, bm25(f), bm25(f, 10.0), bm25(f, 0.5, 2.0), bm25(f, 1, 'x', 7) FROM f WHERE f MATCH '${query}' ORDER BY rank, rowid`,
    ]),
    "SELECT rowid, rank, bm25(f) FROM f",
    "SELECT max(rank), min(bm25(f)), count(*) FROM f WHERE f MATCH 'one'",
    "SELECT rowid FROM f WHERE f MATCH 'one' ORDER BY rank LIMIT 2",
    "SELECT rowid FROM f WHERE f MATCH 'one' ORDER BY rank DESC, rowid LIMIT 2",
    "SELECT row_number() OVER (ORDER BY rank, rowid), rowid, highlight(f, 0, '[', ']') FROM f WHERE f MATCH 'one'",
    "SELECT b, count(*), max(highlight(f, 0, '[', ']')) FROM f WHERE f MATCH 'one' GROUP BY b",
    "INSERT INTO f(f, rank) VALUES ('rank', 'bm25(10.0, 5.0)')",
    "SELECT rowid, rank, bm25(f), bm25(f, 10, 5) FROM f WHERE f MATCH 'one'",
    "INSERT INTO f(f, rank) VALUES ('rank', 'bm25(x)')",
    "SELECT rowid, rank FROM f WHERE f MATCH 'one'",
  ],
  { counters },
);

scriptParity(
  "functions without a full-text table",
  [
    ...ROWS5,
    "CREATE TABLE t(x)",
    "INSERT INTO t VALUES ('one')",
    "SELECT bm25(1)",
    "SELECT highlight(1, 2, 3, 4)",
    "SELECT snippet(1)",
    "SELECT offsets(1)",
    "SELECT matchinfo(1)",
    "SELECT bm25(t.x) FROM t",
    "SELECT offsets(f) FROM f WHERE f MATCH 'one'",
    "SELECT x FROM t WHERE x MATCH 'one'",
  ],
  { counters },
);

for (const kind of ["fts3", "fts4"])
  scriptParity(
    `offsets(), snippet() and matchinfo() of ${kind.toUpperCase()}`,
    [
      `CREATE VIRTUAL TABLE f USING ${kind}(a, b)`,
      ...TEXTS.map((row) => `INSERT INTO f(docid, a, b) VALUES ${row}`),
      ...["one", "one two", '"one two"', "one OR three", "one NEAR/1 two", "o*", "b:one", "one NOT three"].flatMap(
        (query) => [
          `SELECT docid, offsets(f), snippet(f) FROM f WHERE f MATCH '${query}'`,
          `SELECT docid, snippet(f, '[', ']', '…', -1, 4), snippet(f, '[', ']', '…', 1, -3), snippet(f, '[', ']') FROM f WHERE f MATCH '${query}'`,
          `SELECT docid, hex(matchinfo(f)), hex(matchinfo(f, 'pcs')) FROM f WHERE f MATCH '${query}'`,
        ],
      ),
      ...["y", "n", "a", "l", "b", "pcx", "z", ""].map(
        (format) => `SELECT docid, hex(matchinfo(f, '${format}')) FROM f WHERE f MATCH 'one two'`,
      ),
      "SELECT docid, offsets(f), snippet(f), hex(matchinfo(f)) FROM f",
      "SELECT snippet(f, '[', ']', '..', 0, 4, 5) FROM f WHERE f MATCH 'one'",
      "SELECT offsets(f, 1) FROM f WHERE f MATCH 'one'",
      "SELECT bm25(f) FROM f WHERE f MATCH 'one'",
    ],
    { counters },
  );

// What SQLite tells of words that a row has, though not near each other, depends on whether it tested how near they
// are. It does so if the row has all the words that AND asks for, and only as long as the parts before them match.
scriptParity(
  "words of a NEAR that does not match",
  [
    "CREATE VIRTUAL TABLE f USING fts4(a)",
    ...["x o", "o x a o o b", "a o o b", "o a b", "a b o a", "x a b", "a o o b x"].map(
      (text) => `INSERT INTO f(a) VALUES ('${text}')`,
    ),
    ...["o OR a NEAR/1 b", "o OR (x a NEAR/1 b)", "o OR (a NEAR/1 b x)", "x (o OR a NEAR/1 b)"].map(
      (query) => `SELECT docid, offsets(f) FROM f WHERE f MATCH '${query}'`,
    ),
  ],
  { counters },
);
