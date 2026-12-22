import { scriptParity } from "../helpers.ts";

const counters = false;
const rows = "SELECT a FROM t";

/** The transaction statements that can follow each other, with a write between them. */
scriptParity(
  "transaction statements where none is open",
  [
    "CREATE TABLE t(a NOT NULL)",
    "COMMIT",
    "END",
    "ROLLBACK",
    "RELEASE s",
    "ROLLBACK TO s",
    "ROLLBACK TO SAVEPOINT s",
    "INSERT INTO t VALUES (1)",
    rows,
  ],
  { counters },
);

scriptParity(
  "savepoints that are not there",
  [
    "CREATE TABLE t(a NOT NULL)",
    "BEGIN",
    "BEGIN",
    "RELEASE s",
    "ROLLBACK TO s",
    "SAVEPOINT s",
    "INSERT INTO t VALUES (1)",
    "RELEASE z",
    "ROLLBACK TO z",
    "ROLLBACK TO s",
    rows,
    "RELEASE s",
    "RELEASE s",
    "INSERT INTO t VALUES (2), (NULL)",
    "COMMIT",
    "COMMIT",
    rows,
  ],
  { counters },
);

scriptParity(
  "a savepoint as the transaction",
  [
    "CREATE TABLE t(a NOT NULL)",
    "SAVEPOINT s",
    "BEGIN",
    "INSERT INTO t VALUES (1)",
    "SAVEPOINT s",
    "INSERT INTO t VALUES (2)",
    "ROLLBACK TO S",
    rows,
    "RELEASE s",
    rows,
    "RELEASE s",
    "RELEASE s",
    "SAVEPOINT s",
    "INSERT INTO t VALUES (3)",
    "ROLLBACK",
    "RELEASE s",
    "SAVEPOINT s",
    "INSERT INTO t VALUES (4)",
    "COMMIT",
    "ROLLBACK TO s",
    rows,
  ],
  { counters },
);
