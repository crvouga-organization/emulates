import { scriptParity } from "../helpers.ts";

/** What a definition is taken for shows in the table's columns and indexes, and in what it accepts. */
const DEFINITIONS: Record<string, string[]> = {
  "constraints of a column, in any order": [
    ...["a UNIQUE NOT NULL", "a NOT NULL UNIQUE", "a TEXT UNIQUE NOT NULL", "a UNIQUE CHECK (a > 0)"],
    ...["a UNIQUE DEFAULT 3", "a DEFAULT 3 UNIQUE", "a UNIQUE UNIQUE", "a INT UNIQUE REFERENCES z(q)"],
    ...["a REFERENCES z UNIQUE", "a REFERENCES z(q) ON DELETE CASCADE UNIQUE NOT NULL"],
    ...["a REFERENCES z DEFERRABLE INITIALLY DEFERRED UNIQUE", "a REFERENCES z NOT DEFERRABLE NOT NULL"],
    ...["a COLLATE NOCASE UNIQUE NOT NULL", "a INTEGER NOT NULL PRIMARY KEY"],
    ...["a INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL", "a INT CHECK a > 0", "a UNIQUE,, b"],
  ],
  "names of constraints": [
    ...["a CONSTRAINT k UNIQUE", "a CONSTRAINT k CHECK (a > 0)", "a CONSTRAINT k CHECK (a > 0) CHECK (a < 9)"],
    ...["a CHECK (a > 0) CONSTRAINT k CHECK (a < 9)", "a CONSTRAINT k CONSTRAINT j CHECK (a > 0)"],
    ...["a CONSTRAINT k", "a CONSTRAINT k NOT NULL CONSTRAINT j UNIQUE", "a CONSTRAINT k NOT NULL CHECK (a > 0)"],
    ...["a, CONSTRAINT k UNIQUE (a)", "a, CONSTRAINT k CHECK (a > 0)"],
    ...["a, CONSTRAINT k UNIQUE (a), CONSTRAINT j CHECK (a > 0)", "a, UNIQUE (a), CHECK (a > 0)", "a, UNIQUE"],
  ],
  defaults: [
    ...["a DEFAULT -3 NOT NULL", "a DEFAULT (1+2) NOT NULL", "a DEFAULT 'x' UNIQUE", "a DEFAULT x UNIQUE"],
    ...["a DEFAULT NULL UNIQUE", "a DEFAULT CURRENT_TIMESTAMP NOT NULL"],
  ],
  "types, and names that are also words": [
    ...["a k UNIQUE", 'a "my type" UNIQUE', "a, primary INT", '"unique" INT', 'key INT, action, "check" INT'],
  ],
};

for (const [name, definitions] of Object.entries(DEFINITIONS))
  scriptParity(
    name,
    definitions.flatMap((definition) => [
      `CREATE TABLE t(${definition})`,
      "PRAGMA table_xinfo(t)",
      "PRAGMA index_list(t)",
      ...["5", "5", "-5", "NULL", "50"].map((value) => `INSERT INTO t VALUES (${value})`),
      "INSERT INTO t DEFAULT VALUES",
      "SELECT * FROM t WHERE a IS NOT NULL AND a NOT LIKE '%:%' ORDER BY 1",
      "DROP TABLE t",
    ]),
    { counters: false },
  );
