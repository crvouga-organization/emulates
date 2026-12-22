import { scriptParity } from "../helpers.ts";

scriptParity("REPLACE deletes a row with all that goes with it", [
  "PRAGMA foreign_keys = ON",
  "CREATE TABLE p(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE c(id INTEGER PRIMARY KEY, p REFERENCES p(id) ON DELETE CASCADE)",
  "CREATE TABLE log(a)",
  "CREATE TRIGGER g AFTER DELETE ON p BEGIN INSERT INTO log VALUES (old.id); END",
  "INSERT INTO p VALUES (1,1),(2,2)",
  "INSERT INTO c VALUES (1,1),(2,2)",
  "INSERT OR REPLACE INTO p VALUES (1, 5)",
  "SELECT * FROM c",
  "SELECT * FROM log",
  "UPDATE OR REPLACE p SET id = 2 WHERE id = 1",
  "SELECT * FROM c",
  "SELECT * FROM log",
  "SELECT * FROM p",
]);

scriptParity("actions fire the triggers of the other table", [
  "PRAGMA foreign_keys = ON",
  "CREATE TABLE p(id INTEGER PRIMARY KEY, x)",
  "CREATE TABLE c(id INTEGER PRIMARY KEY, p REFERENCES p(id) ON DELETE SET NULL ON UPDATE CASCADE)",
  "CREATE TABLE log(a, b, c)",
  "CREATE TRIGGER bu BEFORE UPDATE ON c BEGIN INSERT INTO log VALUES ('bu', old.p, new.p); END",
  "CREATE TRIGGER au AFTER UPDATE OF p ON c BEGIN INSERT INTO log VALUES ('au', old.p, new.p); END",
  "INSERT INTO p VALUES (1,1),(2,2)",
  "INSERT INTO c VALUES (1,1),(2,2)",
  "UPDATE p SET id = 10 WHERE id = 1",
  "DELETE FROM p WHERE id = 2",
  "SELECT * FROM log",
  "SELECT * FROM c",
  "SELECT changes(), total_changes()",
]);

scriptParity("rows may name each other, or themselves, once the statement is done", [
  "PRAGMA foreign_keys = ON",
  "CREATE TABLE n(id INTEGER PRIMARY KEY, up REFERENCES n(id))",
  "INSERT INTO n VALUES (1, 2), (2, 1)",
  "INSERT INTO n VALUES (5, 5)",
  "INSERT INTO n VALUES (6, 7), (8, 8)",
  "SELECT * FROM n",
  "DELETE FROM n",
  "SELECT * FROM n",
]);
