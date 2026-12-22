import { scriptParity } from "../helpers.ts";

/** An outer join needs no ON: every row of one side then meets every row of the other. */
const tables = ["CREATE TABLE a(x)", "CREATE TABLE b(y)", "CREATE TABLE c(z)"];
const joins = [
  "SELECT * FROM a LEFT JOIN b",
  "SELECT * FROM a LEFT OUTER JOIN b",
  "SELECT * FROM a RIGHT JOIN b",
  "SELECT * FROM a FULL JOIN b",
  "SELECT * FROM a FULL OUTER JOIN b WHERE y IS NOT 3",
  "SELECT * FROM a LEFT JOIN b LEFT JOIN c",
  "SELECT * FROM a LEFT JOIN b JOIN c ON z = x",
  "SELECT * FROM a LEFT JOIN b ORDER BY y DESC, x",
  "SELECT count(*) FROM a LEFT JOIN b",
];

scriptParity(
  "outer joins without a condition",
  [
    ...tables,
    ...joins,
    "INSERT INTO a VALUES (1), (2)",
    ...joins,
    "INSERT INTO b VALUES (3), (4)",
    ...joins,
    "INSERT INTO c VALUES (1)",
    ...joins,
    "DELETE FROM a",
    ...joins,
  ],
  { counters: false },
);
