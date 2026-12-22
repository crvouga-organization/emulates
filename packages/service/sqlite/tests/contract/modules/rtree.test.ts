import { oracleIsAtLeast } from "../../harness/oracle.ts";
import type { QueryResult } from "../../harness/types.ts";
import { scriptParity } from "../helpers.ts";
import since354 from "./rtree-3.54.1.json";

const counters = false;

/**
 * SQLite 3.54 rounds a coordinate to the nearest 32-bit float below or above it, where older ones
 * can go one further, and holds whole ones to 32 bits, where they wrap around. The engine does as
 * 3.54 does. With an older SQLite it is compared with what 3.54.1 answers, which is in the file.
 */
const like354 = (name: keyof typeof since354) =>
  oracleIsAtLeast(3, 54) ? { counters } : { counters, captured: since354[name] as unknown as QueryResult[] };

scriptParity(
  "values of an R*Tree",
  [
    "CREATE VIRTUAL TABLE r USING rtree(id, x0, x1, y0, y1)",
    "INSERT INTO r VALUES (5, 0.1, 0.2, 1, 2)",
    "INSERT INTO r VALUES (NULL, 1, 2, 3, 4)",
    "INSERT INTO r VALUES ('7', '1', 'x', NULL, 4)",
    "INSERT INTO r VALUES ('8', '1', '2.5', '-3e2', 4)",
    "INSERT INTO r(id) VALUES (9)",
    "INSERT INTO r VALUES (1.5, 1, 2, 3, 4)",
    "INSERT INTO r VALUES ('abc', 1, 2, 3, 4)",
    "INSERT INTO r VALUES (20, 16777217, 16777217, -16777217, -16777217)",
    "INSERT INTO r VALUES (21, 0.3, 0.3, -0.3, -0.3), (22, 1e-50, 1e-50, -1e-50, 0), (23, -1e60, 1e60, -5, 5)",
    "SELECT * FROM r",
    "SELECT rowid, id, typeof(id), typeof(x0) FROM r",
    "SELECT id FROM r WHERE id = '5'",
    "SELECT id FROM r WHERE rowid = 5",
    "SELECT id FROM r WHERE x0 = 0.1",
    "SELECT id FROM r WHERE x0 >= 0.1",
    "SELECT id FROM r WHERE x0 > '1'",
    "SELECT id FROM r WHERE x1 >= 0.15 AND x0 <= 1.5 AND y0 < 100",
    "SELECT count(*), max(id), min(x0) FROM r",
  ],
  like354("values of an R*Tree"),
);

scriptParity(
  "a box whose least is greater than its greatest",
  [
    "CREATE VIRTUAL TABLE r USING rtree(id, x0, x1, y0, y1)",
    "INSERT INTO r VALUES (2, 5, 4, 3, 4)",
    "INSERT INTO r VALUES (3, 1, 2, 9, 4)",
    "INSERT OR IGNORE INTO r VALUES (4, 1, 1, 1, 1), (2, 5, 4, 3, 4), (6, 1, 1, 1, 1)",
    "INSERT OR REPLACE INTO r VALUES (2, 5, 4, 3, 4)",
    "UPDATE r SET x0 = 100 WHERE id = 6",
    "UPDATE r SET x0 = 1, x1 = 1.5 WHERE id = 6",
    "SELECT * FROM r",
  ],
  { counters },
);

scriptParity(
  "rowids of an R*Tree",
  [
    "CREATE VIRTUAL TABLE r USING rtree(id, x0, x1)",
    "INSERT INTO r VALUES (5, 1, 2), (6, 3, 4)",
    "INSERT INTO r VALUES (5, 1, 2)",
    "INSERT OR REPLACE INTO r VALUES (5, 7, 8)",
    "INSERT OR IGNORE INTO r VALUES (5, 1, 8)",
    "UPDATE r SET x0 = 7.3 WHERE id = 5",
    "UPDATE r SET id = 6 WHERE id = 5",
    "UPDATE r SET id = 7 WHERE id = 6",
    "UPDATE OR REPLACE r SET id = 7 WHERE id = 5",
    "UPDATE r SET rowid = 9 WHERE id = 7",
    "UPDATE r SET id = NULL WHERE id = 7",
    "SELECT * FROM r",
    "SELECT rowid, * FROM r ORDER BY rowid DESC LIMIT 1",
    "DELETE FROM r WHERE x0 > 7",
    "SELECT * FROM r",
    "DELETE FROM r",
    "INSERT INTO r(x0, x1) VALUES (1, 2), (3, 4)",
    "SELECT * FROM r",
  ],
  like354("rowids of an R*Tree"),
);

scriptParity(
  "an R*Tree of whole numbers",
  [
    "CREATE VIRTUAL TABLE r USING rtree_i32(id, x0, x1)",
    "INSERT INTO r VALUES (1, 1.7, 2.9), (2, -1.7, 3000000000), (3, '12', '13.9'), (4, NULL, 'x')",
    "INSERT INTO r VALUES (5, 3000000000, 1)",
    "INSERT INTO r VALUES (6, 1.9, 1.1)",
    "SELECT *, typeof(x0) FROM r",
    "SELECT id FROM r WHERE x0 >= 1 AND x1 < 13.5",
  ],
  like354("an R*Tree of whole numbers"),
);

scriptParity(
  "columns of an R*Tree that are only kept",
  [
    "CREATE VIRTUAL TABLE r USING rtree(id, x0, x1, +label, +n INT, +t TEXT)",
    "INSERT INTO r VALUES (1, 1, 2, 'one', '5', 5), (2, 1, 2, x'00', 2.5, NULL)",
    "INSERT INTO r(id, x0, x1) VALUES (3, 1, 2)",
    "SELECT *, typeof(label), typeof(n), typeof(t) FROM r",
    "SELECT * FROM r WHERE label = 'one'",
    "UPDATE r SET label = 'two', x1 = 9 WHERE id = 1",
    "UPDATE r SET n = 7 WHERE label = 'two'",
    "SELECT * FROM r",
  ],
  { counters },
);

scriptParity(
  "declarations of an R*Tree",
  [
    "id, x0, x1",
    "'id', \"x0\", [x1]",
    "id INTEGER, x0 REAL, x1 REAL",
    "id, x0, x1, +label TEXT, +n INTEGER",
    "id, -- comment\n x0, /* c */ x1",
    "id, x0, x1, x2",
    "id",
    "",
    "id, +a, x0, x1",
    "id, x0, id",
    "id, x0, x1, y0, y1, z0, z1, a0, a1, b0, b1",
    "id, x0, x1, y0, y1, z0, z1, a0, a1, b0, b1, c0, c1",
  ].flatMap((columns, i) => [
    `CREATE VIRTUAL TABLE r${i} USING rtree(${columns})`,
    `SELECT name, type, hidden FROM pragma_table_xinfo('r${i}')`,
    `SELECT * FROM r${i}`,
  ]),
  { counters },
);

scriptParity(
  "an R*Tree in a transaction",
  [
    "CREATE VIRTUAL TABLE r USING rtree(id, x0, x1)",
    "INSERT INTO r VALUES (1, 1, 2)",
    "BEGIN",
    "INSERT INTO r VALUES (2, 3, 4)",
    "SAVEPOINT s",
    "UPDATE r SET x1 = 50",
    "DELETE FROM r WHERE id = 1",
    "SELECT * FROM r",
    "ROLLBACK TO s",
    "SELECT * FROM r",
    "INSERT INTO r VALUES (3, 1, 1), (2, 1, 1)",
    "SELECT * FROM r",
    "ROLLBACK",
    "SELECT * FROM r",
  ],
  { counters },
);
