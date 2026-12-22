import { scriptParity } from "../helpers.ts";

const counters = false;

const POSTS = [
  "CREATE TABLE posts(id INTEGER PRIMARY KEY, title TEXT, body TEXT, n)",
  "INSERT INTO posts VALUES (1, 't one', 'one two', 5), (2, 't two', 'three', 6), (7, 't seven', 'one', 7)",
  "CREATE VIRTUAL TABLE f USING fts5(title, body, content='posts', content_rowid='id')",
];

scriptParity(
  "texts of FTS5 in another table",
  [
    ...POSTS,
    "SELECT rowid, * FROM f",
    "SELECT count(*) FROM f",
    "SELECT rowid FROM f WHERE f MATCH 'one'",
    "SELECT * FROM f WHERE rowid = 2",
    "SELECT * FROM f WHERE rowid = 3",
    "INSERT INTO f(f) VALUES ('rebuild')",
    "SELECT rowid, *, highlight(f, 1, '[', ']') FROM f WHERE f MATCH 'one'",
    // The index has the words of before, and the functions look at the text of now.
    "UPDATE posts SET body = 'changed one' WHERE id = 1",
    "SELECT rowid, body, highlight(f, 1, '[', ']'), snippet(f, 1, '[', ']', '..', 1), bm25(f) FROM f WHERE f MATCH 'one'",
    "SELECT rowid FROM f WHERE f MATCH 'changed'",
    // A row that only the index has.
    "DELETE FROM posts WHERE id = 1",
    "SELECT rowid FROM f WHERE f MATCH 'one'",
    "SELECT rowid, rank FROM f WHERE f MATCH 'one' ORDER BY rank",
    "SELECT rowid, body FROM f WHERE f MATCH 'one'",
    "SELECT rowid, body FROM f",
    "INSERT INTO f(rowid, title, body) VALUES (20, 'x', 'solo')",
    "SELECT rowid FROM f WHERE f MATCH 'solo'",
    "SELECT * FROM f WHERE rowid = 20",
    "SELECT max(rowid) FROM f",
    "DELETE FROM f WHERE rowid = 7",
    "SELECT rowid FROM f WHERE f MATCH 'one'",
    "INSERT INTO f(f, rowid, title, body) VALUES ('delete', 2, 't two', 'three')",
    "SELECT rowid FROM f WHERE f MATCH 'two'",
    "INSERT INTO f(f) VALUES ('delete-all')",
    "SELECT rowid FROM f WHERE f MATCH 'solo'",
    "SELECT count(*) FROM f",
    "INSERT INTO f(title, body) VALUES ('auto', 'auto')",
    "SELECT rowid FROM f WHERE f MATCH 'auto'",
    "SELECT last_insert_rowid()",
  ],
  { counters },
);

scriptParity(
  "texts of FTS5 in a view, and in a table that is not there",
  [
    ...POSTS,
    "CREATE VIEW v AS SELECT id AS rowid, title || '!' AS title, body FROM posts",
    "CREATE VIRTUAL TABLE vf USING fts5(title, body, content='v')",
    "INSERT INTO vf(vf) VALUES ('rebuild')",
    "SELECT rowid, * FROM vf WHERE vf MATCH 'two'",
    "SELECT rowid, * FROM vf",
    "CREATE VIRTUAL TABLE mf USING fts5(a, content='missing')",
    "SELECT * FROM mf",
    "INSERT INTO mf(rowid, a) VALUES (1, 'x')",
    "SELECT rowid FROM mf WHERE mf MATCH 'x'",
    "SELECT rowid, a FROM mf WHERE mf MATCH 'x'",
    "CREATE TABLE missing(b)",
    "SELECT * FROM mf",
  ],
  { counters },
);

scriptParity(
  "triggers keep FTS5 up to date with the table that has the texts",
  [
    ...POSTS,
    "INSERT INTO f(f) VALUES ('rebuild')",
    "CREATE TRIGGER pi AFTER INSERT ON posts BEGIN INSERT INTO f(rowid, title, body) VALUES (new.id, new.title, new.body); END",
    "CREATE TRIGGER pd AFTER DELETE ON posts BEGIN INSERT INTO f(f, rowid, title, body) VALUES ('delete', old.id, old.title, old.body); END",
    "CREATE TRIGGER pu AFTER UPDATE ON posts BEGIN INSERT INTO f(f, rowid, title, body) VALUES ('delete', old.id, old.title, old.body); INSERT INTO f(rowid, title, body) VALUES (new.id, new.title, new.body); END",
    "INSERT INTO posts VALUES (8, 'eight', 'one more', 1)",
    "UPDATE posts SET body = body || ' extra' WHERE n > 5",
    "DELETE FROM posts WHERE id = 1",
    "SELECT rowid, * FROM f WHERE f MATCH 'one'",
    "SELECT rowid, snippet(f, 1, '[', ']', '..', 3) FROM f WHERE f MATCH 'extra' ORDER BY rank, rowid",
    "SAVEPOINT s",
    "UPDATE posts SET body = 'gone'",
    "SELECT rowid FROM f WHERE f MATCH 'gone'",
    "ROLLBACK TO s",
    "SELECT rowid FROM f WHERE f MATCH 'gone OR extra'",
    "RELEASE s",
  ],
  { counters },
);

scriptParity(
  "FTS5 without texts",
  [
    "CREATE VIRTUAL TABLE f USING fts5(a, content='')",
    "INSERT INTO f(rowid, a) VALUES (1, 'one two'), (2, 'two')",
    "SELECT rowid, a, highlight(f, 0, '[', ']'), snippet(f, 0, '[', ']', '..', 4), bm25(f) FROM f WHERE f MATCH 'one'",
    "SELECT rowid, * FROM f",
    "DELETE FROM f WHERE rowid = 1",
    "UPDATE f SET a = 'x' WHERE rowid = 1",
    "INSERT INTO f(f) VALUES ('rebuild')",
    "INSERT INTO f(f, rowid, a) VALUES ('delete', 1, 'one two')",
    "SELECT rowid FROM f WHERE f MATCH 'one OR two'",
    "CREATE VIRTUAL TABLE d USING fts5(a, content='', contentless_delete=1)",
    "INSERT INTO d(rowid, a) VALUES (1, 'one two'), (2, 'two')",
    "DELETE FROM d WHERE rowid = 1",
    "SELECT rowid, * FROM d WHERE d MATCH 'one OR two'",
    "UPDATE d SET a = 'three' WHERE rowid = 2",
    "SELECT rowid, * FROM d WHERE d MATCH 'three'",
    "INSERT INTO d(d, rowid, a) VALUES ('delete', 2, 'three')",
  ],
  { counters },
);

scriptParity(
  "FTS5 that keeps only the values of columns that are not indexed",
  [
    "CREATE VIRTUAL TABLE f USING fts5(a, b UNINDEXED, content='', contentless_unindexed=1)",
    "INSERT INTO f(rowid, a, b) VALUES (1, 'x y', 'keep')",
    "SELECT rowid, * FROM f",
    "SELECT rowid, * FROM f WHERE f MATCH 'x'",
    "DELETE FROM f WHERE rowid = 1",
    "UPDATE f SET b = 'new' WHERE rowid = 1",
    "SELECT * FROM f WHERE b = 'keep'",
    "CREATE VIRTUAL TABLE d USING fts5(a, b UNINDEXED, content='', contentless_unindexed=1, contentless_delete=1)",
    "INSERT INTO d(rowid, a, b) VALUES (1, 'x y', 'keep')",
    "UPDATE d SET b = 'new' WHERE rowid = 1",
    "SELECT rowid, * FROM d",
    "UPDATE d SET a = 'q' WHERE rowid = 1",
    "SELECT rowid, * FROM d WHERE d MATCH 'q'",
    "UPDATE d SET a = 'q', b = 'c' WHERE rowid = 1",
    "SELECT rowid, * FROM d WHERE d MATCH 'q'",
    "DELETE FROM d WHERE rowid = 1",
    "SELECT count(*) FROM d",
  ],
  { counters },
);

scriptParity(
  "texts of FTS4 in another table",
  [
    "CREATE TABLE p(id INTEGER PRIMARY KEY, title, body)",
    "INSERT INTO p VALUES (1, 't one', 'one two'), (2, 't two', 'three')",
    "CREATE VIRTUAL TABLE f USING fts4(content='p', title, body)",
    "SELECT rowid, * FROM f",
    "SELECT rowid FROM f WHERE f MATCH 'one'",
    "INSERT INTO f(f) VALUES ('rebuild')",
    "SELECT rowid, *, snippet(f), offsets(f) FROM f WHERE f MATCH 'one'",
    "DELETE FROM p WHERE id = 1",
    "SELECT docid FROM f WHERE f MATCH 'one'",
    "INSERT INTO f(docid, title, body) VALUES (9, 'nine', 'neun')",
    "SELECT docid FROM f WHERE f MATCH 'nine'",
    "SELECT docid, title FROM f",
    "CREATE VIRTUAL TABLE d USING fts4(a, content='p', order=desc)",
    "CREATE VIRTUAL TABLE e USING fts4(content='', a)",
    "INSERT INTO e(docid, a) VALUES (1, 'one two')",
    "SELECT docid FROM e WHERE e MATCH 'one'",
  ],
  { counters },
);

scriptParity(
  "commands of FTS5",
  [
    "CREATE VIRTUAL TABLE f USING fts5(a, b)",
    "INSERT INTO f(rowid, a, b) VALUES (3, 'one', 'two'), (1, 'two', 'one')",
    ...[
      "automerge",
      "crisismerge",
      "usermerge",
      "hashsize",
      "merge",
      "secure-delete",
      "deletemerge",
      "optimize",
      "rebuild",
    ].map((command) => `INSERT INTO f(f, rank) VALUES ('${command}', 8)`),
    ...["integrity-check", "flush", "delete-all", "nope", ""].map(
      (command) => `INSERT INTO f(f) VALUES ('${command}')`,
    ),
    "INSERT INTO f(f, a) VALUES ('optimize', 'zzz')",
    "INSERT INTO f(rank, a) VALUES (1, 'only a')",
    "SELECT rowid, * FROM f",
    "INSERT INTO f(f) VALUES (NULL)",
    "SELECT rowid, * FROM f",
    "UPDATE f SET f = 'optimize'",
    "UPDATE f SET rank = 5",
    "SELECT rowid, * FROM f",
  ],
  { counters },
);

scriptParity(
  "commands of FTS4",
  [
    "CREATE VIRTUAL TABLE f USING fts4(a)",
    "INSERT INTO f(docid, a) VALUES (3, 'one')",
    ...[
      "optimize",
      "rebuild",
      "integrity-check",
      "merge=500,16",
      "automerge=1",
      "automerge=0",
      "nope",
      "delete-all",
    ].map((command) => `INSERT INTO f(f) VALUES ('${command}')`),
    "SELECT docid, * FROM f WHERE f MATCH 'one'",
  ],
  { counters },
);
