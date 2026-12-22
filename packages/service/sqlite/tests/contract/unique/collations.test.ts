import { scriptParity } from "../helpers.ts";

const TABLE = "CREATE TABLE t(a, b TEXT, c TEXT COLLATE NOCASE)";
const COLUMNS = [
  ...["(c)", "(c) WHERE a > 0", "(c, a)", "(a, c)", "(c COLLATE BINARY)", "(b COLLATE NOCASE)", "(b)"],
  ...["(lower(c))", "(c || '')", "(+c)", "((c))", "(c) WHERE c = 'x'"],
];

for (const columns of COLUMNS) {
  const index = `CREATE UNIQUE INDEX i ON t${columns}`;
  const same = ["INSERT INTO t VALUES (1, 'x', 'x')", "INSERT INTO t VALUES (1, 'X', 'X')"];
  const rest = [
    "INSERT INTO t VALUES (1, 'x', 'X')",
    "INSERT INTO t VALUES (0, 'X', 'X')",
    "UPDATE t SET c = 'X', b = 'X'",
    "SELECT * FROM t WHERE c = 'X' AND a > 0",
    "SELECT * FROM t ORDER BY c, a, b",
    "INSERT INTO t VALUES (1, 'X', 'X') ON CONFLICT DO UPDATE SET a = 9",
    "SELECT * FROM t",
  ];
  scriptParity(`a unique index on ${columns} compares with the collation of each column`, [
    ...[TABLE, index, ...same, ...rest, "DROP TABLE t"],
    ...[TABLE, ...same, index, ...rest],
  ]);
}

for (const definition of [
  ...["c TEXT COLLATE NOCASE UNIQUE", "c TEXT COLLATE NOCASE, UNIQUE (c)", "c TEXT COLLATE NOCASE PRIMARY KEY"],
  ...["c TEXT COLLATE NOCASE, PRIMARY KEY (c)", "c TEXT COLLATE RTRIM UNIQUE", "c TEXT, UNIQUE (c COLLATE NOCASE)"],
])
  scriptParity(`CREATE TABLE t(${definition})`, [
    `CREATE TABLE t(${definition})`,
    ...["'x'", "'X'", "'x '", "'y'"].map((value) => `INSERT INTO t VALUES (${value})`),
    "INSERT INTO t VALUES ('X') ON CONFLICT (c) DO UPDATE SET c = 'z'",
    "SELECT * FROM t ORDER BY c",
    "SELECT * FROM t WHERE c = 'Y'",
  ]);
