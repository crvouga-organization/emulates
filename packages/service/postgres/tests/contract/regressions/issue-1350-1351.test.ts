import { describe } from "bun:test";
import { parity, queryErrorParity } from "../helpers.ts";

const SETUP = [
  "CREATE TABLE t (id int PRIMARY KEY, amount int, name text)",
  "INSERT INTO t VALUES (1, 100, 'a'), (2, 5, 'b')",
  "CREATE TABLE r (id int PRIMARY KEY, t_id int, amount int, note text)",
  "INSERT INTO r VALUES (1, 1, 60, 'x'), (2, 1, 40, 'y'), (3, 2, 1, 'z')",
];

// #1351: a column of an outer query is a constant inside a grouped subquery
describe("#1351 a grouped subquery reads columns of the outer query", () => {
  for (const [label, sql] of [
    [
      "HAVING, qualified",
      `SELECT t.id FROM t WHERE EXISTS (
         SELECT 1 FROM r WHERE r.t_id = t.id GROUP BY r.t_id HAVING sum(r.amount) = t.amount)`,
    ],
    [
      "HAVING, unqualified",
      "SELECT id FROM t WHERE EXISTS (SELECT 1 FROM r WHERE t_id = t.id GROUP BY t_id HAVING count(*) > 1 AND name = 'a')",
    ],
    [
      "HAVING without GROUP BY",
      "SELECT id, (SELECT count(*) FROM r WHERE r.id > 99 HAVING t.id = 1) AS n FROM t ORDER BY id",
    ],
    [
      "HAVING in IN",
      "SELECT id FROM t WHERE id IN (SELECT r.t_id FROM r GROUP BY r.t_id HAVING count(*) >= t.id) ORDER BY id",
    ],
    [
      "the select list",
      "SELECT id, (SELECT t.amount FROM r WHERE r.t_id = t.id GROUP BY r.t_id) AS a FROM t ORDER BY id",
    ],
    [
      "the select list beside an aggregate",
      "SELECT id, (SELECT sum(r.amount) + t.amount FROM r WHERE r.t_id = t.id) AS a FROM t ORDER BY id",
    ],
    [
      "ORDER BY",
      "SELECT id, (SELECT r.t_id FROM r GROUP BY r.t_id ORDER BY abs(r.t_id - t.id) LIMIT 1) AS a FROM t ORDER BY id",
    ],
    [
      "a window",
      "SELECT id, (SELECT sum(count(*)) OVER (ORDER BY t.id) FROM r GROUP BY r.t_id HAVING r.t_id = t.id) AS a FROM t ORDER BY id",
    ],
    ["a whole row", "SELECT id, (SELECT t::text FROM r GROUP BY r.t_id HAVING r.t_id = t.id) AS a FROM t ORDER BY id"],
    [
      "LATERAL",
      `SELECT t.id, q.s FROM t CROSS JOIN LATERAL (
         SELECT sum(r.id) AS s FROM r GROUP BY r.t_id HAVING r.t_id = t.id) q ORDER BY t.id`,
    ],
    [
      "two levels up",
      `SELECT id, (SELECT q.c FROM (SELECT count(*) AS c FROM r GROUP BY r.t_id HAVING r.t_id = t.id) q
         GROUP BY q.c HAVING q.c > 0 AND t.id > 0) AS a FROM t ORDER BY id`,
    ],
    [
      "a grouped column of a grouped outer query",
      "SELECT t_id FROM r GROUP BY t_id HAVING EXISTS (SELECT 1 FROM t GROUP BY t.id HAVING t.id = r.t_id AND t.id = 1)",
    ],
  ] as const)
    parity(`#1351 ${label}`, SETUP, sql);

  for (const [label, sql] of [
    ["its own column", "SELECT id, (SELECT 1 FROM r GROUP BY r.t_id HAVING r.note = t.name) FROM t"],
    ["its own column that hides an outer one", "SELECT id, (SELECT 1 FROM r GROUP BY r.t_id HAVING amount = 1) FROM t"],
    ["its own whole row", "SELECT id, (SELECT r::text FROM r GROUP BY r.t_id HAVING r.t_id = t.id) FROM t"],
    [
      "an ungrouped column of a grouped outer query",
      "SELECT t_id, (SELECT max(t.id) FROM t GROUP BY t.name HAVING t.name = r.note) FROM r GROUP BY t_id",
    ],
  ] as const)
    queryErrorParity(`#1351 still refused: ${label}`, SETUP, sql);
});

// #1350: the wire server takes its row locks from the parsed clause, so the engine checks that clause as PostgreSQL does
describe("#1350 what a locking clause cannot be combined with", () => {
  for (const [label, sql] of [
    ["DISTINCT", "SELECT DISTINCT t_id FROM r FOR UPDATE"],
    ["GROUP BY", "SELECT t_id FROM r GROUP BY t_id FOR UPDATE"],
    ["HAVING", "SELECT 1 FROM r HAVING true FOR UPDATE"],
    ["an aggregate", "SELECT count(*) FROM r FOR NO KEY UPDATE"],
    ["a window function", "SELECT row_number() OVER () FROM r FOR SHARE"],
    ["a set-returning function", "SELECT generate_series(1, 2) FROM r FOR KEY SHARE"],
    ["UNION", "SELECT id FROM t UNION SELECT id FROM r FOR UPDATE"],
    ["VALUES", "VALUES (1) FOR UPDATE"],
    ["a DISTINCT subquery", "SELECT * FROM (SELECT DISTINCT t_id FROM r) s FOR UPDATE"],
    ["OF a CTE", "WITH c AS (SELECT 1 AS id) SELECT * FROM c FOR UPDATE OF c"],
    ["OF a function", "SELECT * FROM generate_series(1, 2) g FOR UPDATE OF g"],
  ] as const)
    queryErrorParity(`#1350 ${label}`, SETUP, sql);
  queryErrorParity("#1350 OF an unknown name", SETUP, "SELECT * FROM t FOR UPDATE OF r");
  queryErrorParity(
    "#1350 OF a name hidden by its alias",
    SETUP,
    "SELECT * FROM t x FOR UPDATE OF t",
    "undefined_table",
  );
  queryErrorParity("#1350 OF a qualified name", SETUP, "SELECT * FROM t FOR UPDATE OF public.t");
  parity(
    "#1350 a DISTINCT subquery that OF leaves out",
    SETUP,
    "SELECT t.id FROM t JOIN (SELECT DISTINCT t_id FROM r) s ON s.t_id = t.id ORDER BY t.id FOR UPDATE OF t",
  );
  parity(
    "#1350 an aggregate inside a subquery",
    SETUP,
    "SELECT id, (SELECT count(*) FROM r WHERE r.t_id = t.id) AS n FROM t ORDER BY id FOR UPDATE",
  );
});
