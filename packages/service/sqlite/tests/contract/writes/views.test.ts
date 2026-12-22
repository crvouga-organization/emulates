import { scriptParity } from "../helpers.ts";

scriptParity("INSTEAD OF triggers (1)", [
  "CREATE TABLE t(a, b)",
  "CREATE VIEW v AS SELECT a AS p, b AS q FROM t",
  "CREATE TRIGGER i INSTEAD OF INSERT ON v BEGIN INSERT INTO t VALUES (new.p, new.q); END",
  "CREATE TRIGGER u INSTEAD OF UPDATE ON v BEGIN UPDATE t SET b = new.q WHERE a = old.p; END",
  "CREATE TRIGGER d INSTEAD OF DELETE ON v BEGIN DELETE FROM t WHERE a = old.p; END",
  "INSERT INTO v VALUES (1, 2), (3, 4)",
  "INSERT INTO v(q) VALUES (9)",
  "UPDATE v SET q = q * 10 WHERE p = 3",
  "SELECT * FROM v",
  "DELETE FROM v WHERE q = 2",
  "SELECT * FROM v",
]);

scriptParity("INSTEAD OF triggers (2)", [
  "CREATE TABLE t(a, b)",
  "CREATE VIEW v(m, n) AS SELECT a, b FROM t",
  "INSERT INTO t VALUES (1,2)",
  "CREATE TRIGGER u INSTEAD OF UPDATE OF n ON v BEGIN UPDATE t SET b = new.n WHERE a = old.m; END",
  "UPDATE v SET m = 5",
  "UPDATE v SET n = 6",
  "SELECT * FROM t",
  "INSERT INTO v VALUES (1,2)",
]);

scriptParity("INSTEAD OF triggers (3)", [
  "CREATE TABLE t(a, b)",
  "CREATE VIEW v AS SELECT a AS p, b AS q FROM t",
  "CREATE TRIGGER i INSTEAD OF INSERT ON v BEGIN INSERT INTO t VALUES (new.p, new.q); END",
  "CREATE TRIGGER u INSTEAD OF UPDATE ON v BEGIN UPDATE t SET b = new.q WHERE a = old.p; END",
  "CREATE TRIGGER d INSTEAD OF DELETE ON v BEGIN DELETE FROM t WHERE a = old.p; END",
  "INSERT INTO v VALUES (1, 2), (3, 4) RETURNING *, p + q AS s",
  "UPDATE v SET q = q * 10 WHERE p = 3 RETURNING *",
  "DELETE FROM v WHERE p = 1 RETURNING *, (SELECT count(*) FROM t)",
  "SELECT changes(), total_changes()",
]);

scriptParity("a view that reads itself (1)", ["CREATE VIEW v AS SELECT * FROM v", "SELECT * FROM v"]);

scriptParity("a view that reads itself (2)", [
  "CREATE VIEW v AS SELECT * FROM w",
  "CREATE VIEW w AS SELECT * FROM v",
  "SELECT * FROM v",
]);
