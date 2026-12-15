import { parity } from "../helpers.ts";

// An aggregate belongs to the innermost query level whose columns it reads (PostgreSQL's
// agglevelsup): one in a FROM-less subquery over the outer query's columns is the outer query's
// aggregate, computed over its group. Rocicorp Zero's published-schema query builds a table's
// primary key this way, with ARRAY(SELECT json_object_keys(json_object_agg(...))).
const t = [
  "CREATE TABLE t (g int, col text, pos int)",
  "INSERT INTO t VALUES (1, 'id', 1), (1, 'at', 2), (1, 'v', NULL), (2, 'x', NULL)",
  "CREATE TABLE u (x int)",
  "INSERT INTO u VALUES (10), (20)",
];

parity(
  "outer aggregate in an ARRAY subquery",
  t,
  `SELECT g, ARRAY(SELECT json_object_keys(json_strip_nulls(
     json_object_agg(DISTINCT col, pos ORDER BY pos)))) AS k
   FROM t GROUP BY g ORDER BY g`,
);
parity("outer aggregate in a scalar subquery", t, "SELECT g, (SELECT max(pos)) AS m FROM t GROUP BY g ORDER BY g");
parity("outer aggregate makes the query an aggregate", t, "SELECT (SELECT sum(pos)) AS s FROM t");
parity("outer aggregate two levels down", t, "SELECT g, (SELECT (SELECT sum(pos))) AS s FROM t GROUP BY g ORDER BY g");
parity("a subquery's own count(*) stays inner", t, "SELECT g, (SELECT count(*)) AS c FROM t GROUP BY g ORDER BY g");
parity(
  "inner aggregate in an ARRAY subquery of a grouped query",
  t,
  "SELECT g, ARRAY(SELECT max(x) FROM u) AS m FROM t GROUP BY g ORDER BY g",
);
parity(
  "inner aggregate in an IN subquery",
  t,
  "SELECT g, col FROM t WHERE pos IN (SELECT max(x) / 10 FROM u) ORDER BY g, col",
);
parity("aggregate on the left of ANY", t, "SELECT max(pos) = ANY (SELECT 2) AS b FROM t");
parity("outer aggregate and ungrouped column", t, "SELECT g, (SELECT max(pos)) AS m FROM t");
