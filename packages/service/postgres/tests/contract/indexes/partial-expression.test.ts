import { errorParity, sequenceParity } from "../helpers.ts";

sequenceParity(
  "partial unique index only constrains matching rows",
  ["CREATE TABLE t (id int, active boolean)", "CREATE UNIQUE INDEX t_active ON t (id) WHERE active"],
  [
    { sql: "INSERT INTO t VALUES (1, false), (1, false)" },
    { sql: "INSERT INTO t VALUES (1, true)" },
    { sql: "SELECT id, active FROM t ORDER BY id, active", query: true },
  ],
  { compareFinalState: true },
);

errorParity(
  "partial unique index rejects duplicate in scope",
  [
    "CREATE TABLE t (id int, active boolean)",
    "CREATE UNIQUE INDEX t_active ON t (id) WHERE active",
    "INSERT INTO t VALUES (1, true)",
  ],
  "INSERT INTO t VALUES (1, true)",
  "constraint_unique",
);

errorParity(
  "expression unique index enforces case-insensitive uniqueness",
  ["CREATE TABLE t (name text)", "CREATE UNIQUE INDEX t_lower ON t (lower(name))", "INSERT INTO t VALUES ('Alice')"],
  "INSERT INTO t VALUES ('ALICE')",
  "constraint_unique",
);

sequenceParity(
  "expression unique index allows distinct lowered values",
  ["CREATE TABLE t (name text)", "CREATE UNIQUE INDEX t_lower ON t (lower(name))"],
  [{ sql: "INSERT INTO t VALUES ('Alice'), ('Bob')" }, { sql: "SELECT name FROM t ORDER BY name", query: true }],
  { compareFinalState: true },
);

errorParity(
  "arithmetic expression index uniqueness",
  ["CREATE TABLE t (a int, b int)", "CREATE UNIQUE INDEX t_sum ON t ((a + b))", "INSERT INTO t VALUES (1, 3)"],
  "INSERT INTO t VALUES (2, 2)",
  "constraint_unique",
);

sequenceParity(
  "partial index update moves row into scope",
  [
    "CREATE TABLE t (id int, active boolean)",
    "CREATE UNIQUE INDEX t_active ON t (id) WHERE active",
    "INSERT INTO t VALUES (1, true), (1, false)",
  ],
  [{ sql: "SELECT id, active FROM t ORDER BY active", query: true }],
  { compareFinalState: true },
);

errorParity(
  "update violating partial unique index",
  [
    "CREATE TABLE t (id int, active boolean)",
    "CREATE UNIQUE INDEX t_active ON t (id) WHERE active",
    "INSERT INTO t VALUES (1, true), (1, false)",
  ],
  "UPDATE t SET active = true WHERE NOT active",
  "constraint_unique",
);

for (const fullIndex of [true, false]) {
  const setup = [
    "CREATE TABLE items(id int PRIMARY KEY, owner_id int, enabled boolean)",
    ...(fullIndex ? ["CREATE INDEX all_ids ON items(owner_id)"] : []),
    "CREATE UNIQUE INDEX enabled_ids ON items(owner_id) WHERE enabled = true",
    "INSERT INTO items VALUES (1,7,false), (2,7,true)",
  ];
  const label = fullIndex ? "with a full index" : "without a full index";
  const lookup = { sql: "SELECT id FROM items WHERE owner_id=$1 ORDER BY id", params: [7], query: true };
  sequenceParity(
    `#1254 partial unique index preserves out-of-scope matches ${label}`,
    setup,
    [
      lookup,
      { sql: "SELECT id FROM items WHERE owner_id=7 ORDER BY id", query: true },
      { sql: "BEGIN" },
      { sql: "UPDATE items SET owner_id=8 WHERE owner_id=$1", params: [7] },
      { sql: "SELECT id FROM items WHERE owner_id=8 ORDER BY id", query: true },
      { sql: "DELETE FROM items WHERE owner_id=8" },
      { sql: "SELECT id FROM items ORDER BY id", query: true },
      { sql: "ROLLBACK" },
      lookup,
    ],
    { compareFinalState: true },
  );
  errorParity(
    `#1254 partial uniqueness remains enforced ${label}`,
    setup,
    "INSERT INTO items VALUES (3,7,true)",
    "constraint_unique",
  );
}
