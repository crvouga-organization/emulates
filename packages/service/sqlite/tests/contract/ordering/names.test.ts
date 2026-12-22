import { scriptParity } from "../helpers.ts";

scriptParity(
  "an ORDER BY name takes the first column that has it, also from a star",
  [
    "CREATE TABLE l(id INTEGER PRIMARY KEY, value TEXT)",
    "CREATE TABLE r(id INTEGER PRIMARY KEY, value TEXT)",
    "INSERT INTO l VALUES (2,'b'),(6,'f'),(3,'c'),(1,'a')",
    "INSERT INTO r VALUES (6,'ref'),(7,'seven')",
    "SELECT * FROM l, r ORDER BY id DESC, value LIMIT 3",
    "SELECT * FROM l, r ORDER BY id + 0",
    "SELECT l.*, r.* FROM l, r ORDER BY id DESC, value LIMIT 3",
    "SELECT r.*, l.* FROM l, r ORDER BY id, value LIMIT 3",
    "SELECT l.id, r.id FROM l, r ORDER BY id",
    "SELECT r.id AS id, l.* FROM l, r ORDER BY id, value LIMIT 3",
    "SELECT * FROM l, r GROUP BY id",
    "SELECT * FROM l FULL JOIN r USING (id) ORDER BY id DESC, value LIMIT 3",
    "SELECT * FROM l FULL JOIN r USING (id) ORDER BY value",
    "SELECT * FROM l JOIN r USING (id) ORDER BY rowid",
    "SELECT *, -id AS id FROM l ORDER BY id",
    "SELECT -id AS id, * FROM l ORDER BY id",
    "SELECT *, -id AS k FROM l ORDER BY k",
    "SELECT * FROM l UNION SELECT * FROM r ORDER BY id DESC LIMIT 2",
    "SELECT * FROM l ORDER BY l.id DESC LIMIT 1",
    "SELECT * FROM l, r ORDER BY id COLLATE NOCASE LIMIT 1",
  ],
  { counters: false },
);
