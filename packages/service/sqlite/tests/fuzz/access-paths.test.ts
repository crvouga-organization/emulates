import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { InMemoryAdapter } from "../adapters/in-memory.ts";
import type { ContractDb, SqlValue } from "../harness/types.ts";
import { fuzzAssertConfig, intArb, textArb } from "./config.ts";
import { compareOrReport, compareStateOrReport, compareWriteOrReport, sqlLiteral, withDatabases } from "./helpers.ts";

/**
 * Which rows a query gives does not depend on the indexes of its tables. So every query here runs
 * three times: on native SQLite, and in the engine with the indexes and without them.
 */
function check(label: string, setup: string[], indexes: string[], queries: string[]): void {
  withDatabases((indexed, sqlite) => {
    const plain = new InMemoryAdapter();
    try {
      for (const db of [indexed, sqlite, plain]) run(db, setup);
      for (const db of [indexed, sqlite]) run(db, indexes);
      for (const sql of queries) {
        const expected = sqlite.query(sql);
        compareOrReport(`${label}, indexed`, sql, [...setup, ...indexes], indexed.query(sql), expected);
        compareOrReport(`${label}, without an index`, sql, setup, plain.query(sql), expected);
      }
    } finally {
      plain.close();
    }
  });
}

function run(db: ContractDb, statements: string[]): void {
  for (const sql of statements) {
    const { error } = db.exec(sql);
    if (error) throw new Error(`${sql}: ${error.message}`);
  }
}

/** Few values, so that many rows are equal, or are so by one type or collation only. */
const VALUES: SqlValue[] = [
  ...[null, null, -1, 0, 1, 2, 3, 5, 2.5, "", "a", "A", "a ", "ab", "B", "b", "5", "05", "2.5"],
  new Uint8Array([0x35]),
  new Uint8Array([0x61]),
];
const COLUMNS = ["id", "a", "b", "c", "d", "e"];
const TABLE = "(id INTEGER PRIMARY KEY, a INT, b TEXT, c TEXT COLLATE NOCASE, d, e REAL)";
const INDEXES = [
  "(a)",
  "(b)",
  "(c)",
  "(d)",
  "(e)",
  "(a, b)",
  "(a, d DESC)",
  "(c, a, e)",
  "(b COLLATE NOCASE, id)",
  "(d COLLATE RTRIM DESC)",
  "(a + 1)",
  "(lower(b), a)",
  "(a) WHERE b IS NOT NULL",
  "(c, d) WHERE a > 0",
];

const valueArb = fc.constantFrom(...VALUES);
const literalArb = valueArb.map(sqlLiteral);
const rowsArb = fc.array(fc.tuple(valueArb, valueArb, valueArb, valueArb, valueArb), { maxLength: 14 });
const indexesArb = fc.subarray(INDEXES, { maxLength: 4 });
const collateArb = fc.constantFrom("", "", "", " COLLATE NOCASE", " COLLATE BINARY", " COLLATE RTRIM");
const comparisonArb = fc.constantFrom("=", "=", "=", "<", "<=", ">", ">=", "<>", "IS", "IS NOT");

const create = (table: string, rows: SqlValue[][]): string[] => [
  `CREATE TABLE ${table}${TABLE}`,
  ...rows.map((row) => `INSERT INTO ${table}(a, b, c, d, e) VALUES (${row.map(sqlLiteral).join(", ")})`),
];
const indexesOf = (table: string, indexes: string[]): string[] =>
  indexes.map((index, i) => `CREATE INDEX ${table}_${i} ON ${table}${index}`);

/** A condition on columns that have these qualified names. */
function conditionArb(columns: string[]): fc.Arbitrary<string> {
  const columnArb = fc.constantFrom(...columns);
  const operandArb = fc.oneof({ weight: 3, arbitrary: literalArb }, { weight: 1, arbitrary: columnArb });
  const listArb = fc.array(literalArb, { minLength: 1, maxLength: 4 }).map((values) => `(${values.join(", ")})`);
  const notArb = fc.constantFrom("", "", "NOT ");
  const prefix = columns.at(-1)!.replace(/e$/, "");
  const termArb: fc.Arbitrary<string> = fc.oneof(
    {
      weight: 6,
      arbitrary: fc
        .tuple(columnArb, comparisonArb, operandArb, collateArb)
        .map(([column, op, value, collate]) => `${column} ${op} ${value}${collate}`),
    },
    fc
      .tuple(columnArb, comparisonArb, literalArb, collateArb)
      .map(([column, op, value, collate]) => `${value} ${op} ${column}${collate}`),
    fc.tuple(columnArb, notArb, listArb).map(([column, not, list]) => `${column} ${not}IN ${list}`),
    fc
      .tuple(columnArb, notArb, operandArb, operandArb)
      .map(([column, not, low, high]) => `${column} ${not}BETWEEN ${low} AND ${high}`),
    fc.tuple(columnArb, fc.constantFrom("IS NULL", "NOTNULL")).map((parts) => parts.join(" ")),
    fc
      .tuple(columnArb, notArb, fc.constantFrom("LIKE 'a%'", "LIKE 'B'", "GLOB 'a*'", "GLOB '[0-5]*'"))
      .map(([column, not, pattern]) => `${column} ${not}${pattern}`),
    fc
      .tuple(columnArb, columnArb, fc.constantFrom("=", "<", ">=", "IS"), literalArb, literalArb)
      .map(([first, second, op, x, y]) => `(${first}, ${second}) ${op} (${x}, ${y})`),
    fc.constantFrom(`${prefix}a + 1 = 3`, `${prefix}a + 1 > 1`, `lower(${prefix}b) = 'a'`, `lower(${prefix}b) < 'b'`),
    fc.tuple(columnArb, notArb, columnArb, columnArb).map(([column, not, other, outer]) => {
      const read = other.replace(/^.*\./, "");
      return `${column} ${not}IN (SELECT i.${read} FROM t AS i WHERE i.${read} IS NOT NULL AND i.id <> ${outer})`;
    }),
    fc
      .tuple(notArb, columnArb, columnArb)
      .map(
        ([not, column, inner]) =>
          `${not}EXISTS (SELECT 1 FROM t AS i WHERE i.${inner.replace(/^.*\./, "")} = ${column})`,
      ),
  );
  const factorArb = fc.oneof(
    { weight: 4, arbitrary: termArb },
    fc.tuple(termArb, termArb).map((terms) => `(${terms.join(" OR ")})`),
    fc.tuple(termArb, termArb).map((terms) => `NOT (${terms.join(" AND ")})`),
  );
  return fc.array(factorArb, { minLength: 1, maxLength: 4 }).map((factors) => factors.join(" AND "));
}

/** An order that leaves no two rows equal, and how many of them to give. */
function tailArb(columns: string[], keys: string[]): fc.Arbitrary<string> {
  const termArb = fc
    .tuple(
      fc.constantFrom(...columns),
      collateArb,
      fc.constantFrom("", " ASC", " DESC"),
      fc.constantFrom("", "", "", " NULLS LAST", " NULLS FIRST"),
    )
    .map((parts) => parts.join(""));
  const limitArb = fc.oneof(
    { weight: 2, arbitrary: fc.constant("") },
    fc.integer({ min: 0, max: 6 }).map((n) => ` LIMIT ${n}`),
    fc.tuple(fc.integer({ min: 1, max: 6 }), fc.integer({ min: 0, max: 4 })).map(([n, k]) => ` LIMIT ${n} OFFSET ${k}`),
  );
  return fc
    .tuple(fc.array(termArb, { maxLength: 2 }), fc.constantFrom("", " DESC"), limitArb)
    .map(([terms, direction, limit]) => {
      return ` ORDER BY ${[...terms, ...keys.map((key) => key + direction)].join(", ")}${limit}`;
    });
}

const queryArb = fc.oneof(
  fc
    .tuple(conditionArb(COLUMNS), tailArb(COLUMNS, ["id"]))
    .map(([where, tail]) => `SELECT * FROM t WHERE ${where}${tail}`),
  tailArb(COLUMNS, ["id"]).map((tail) => `SELECT * FROM t${tail}`),
  fc.tuple(fc.constantFrom("a", "b", "c", "d", "e", "id"), conditionArb(COLUMNS)).map(([column, where]) => {
    return `SELECT count(*), count(${column}), min(${column}), max(${column}), count(DISTINCT ${column}) FROM t WHERE ${where}`;
  }),
  fc
    .tuple(fc.constantFrom("a", "b", "c", "d", "e"), fc.constantFrom("a", "b", "c", "d", "e"))
    .map(([first, second]) => `SELECT count(*), min(id) FROM t GROUP BY ${first}, ${second} ORDER BY 2`),
  fc.constantFrom("a", "b", "c", "d", "e", "id").map((column) => `SELECT min(${column}), max(${column}) FROM t`),
);

const joined = ["x", "y"].flatMap((alias) => COLUMNS.map((column) => `${alias}.${column}`));
const joinArb = fc
  .tuple(
    fc.constantFrom("JOIN", "JOIN", "LEFT JOIN", "RIGHT JOIN", "FULL JOIN", "CROSS JOIN"),
    fc.constantFrom("a", "b", "c", "d", "e", "id"),
    fc.constantFrom("a", "b", "c", "d", "e", "id"),
    fc.option(conditionArb(joined)),
    fc.option(conditionArb(joined)),
    tailArb(joined, ["x.id", "y.id"]),
  )
  .map(([join, left, right, on, where, tail]) => {
    const condition = [`x.${left} = y.${right}`, ...(on ? [on] : [])].join(" AND ");
    return `SELECT x.id, y.id, x.a, y.c FROM t AS x ${join} u AS y ON ${condition}${where ? ` WHERE ${where}` : ""}${tail}`;
  });

const writeArb = fc.oneof(
  fc
    .tuple(fc.constantFrom("", "OR IGNORE ", "OR REPLACE "), fc.array(valueArb, { minLength: 5, maxLength: 5 }))
    .map(([or, row]) => `INSERT ${or}INTO t(a, b, c, d, e) VALUES (${row.map(sqlLiteral).join(", ")})`),
  fc
    .tuple(fc.constantFrom("a", "b", "c", "d", "e"), literalArb, conditionArb(COLUMNS))
    .map(([column, value, where]) => `UPDATE t SET ${column} = ${value} WHERE ${where}`),
  fc
    .tuple(fc.constantFrom("a", "b", "c", "d", "e"), fc.constantFrom("a", "d", "id", "(SELECT max(a) FROM t)"))
    .map(([column, value]) => `UPDATE t SET ${column} = ${value}`),
  conditionArb(COLUMNS).map((where) => `DELETE FROM t WHERE ${where}`),
);

describe("the same rows, whatever the indexes", () => {
  test("random conditions, orders and limits over one table", () => {
    fc.assert(
      fc.property(rowsArb, indexesArb, fc.array(queryArb, { minLength: 1, maxLength: 6 }), (rows, indexes, queries) => {
        check("access", create("t", rows), indexesOf("t", indexes), queries);
      }),
      fuzzAssertConfig(60),
    );
  });

  test("random joins of two tables", () => {
    fc.assert(
      fc.property(
        rowsArb,
        rowsArb,
        indexesArb,
        indexesArb,
        fc.array(joinArb, { minLength: 1, maxLength: 4 }),
        (left, right, ofLeft, ofRight, queries) => {
          check(
            "join",
            [...create("t", left), ...create("u", right)],
            [...indexesOf("t", ofLeft), ...indexesOf("u", ofRight)],
            queries,
          );
        },
      ),
      fuzzAssertConfig(60),
    );
  });

  test("random writes keep every index in step with its table", () => {
    fc.assert(
      fc.property(
        rowsArb,
        indexesArb,
        fc.constantFrom("", "(a, b)", "(d)", "(c) WHERE a > 0"),
        fc.array(writeArb, { minLength: 1, maxLength: 6 }),
        fc.array(queryArb, { minLength: 1, maxLength: 3 }),
        (rows, indexes, unique, writes, queries) => {
          withDatabases((memory, sqlite) => {
            const setup = [`CREATE TABLE t${TABLE}`, ...indexesOf("t", indexes)];
            if (unique) setup.push(`CREATE UNIQUE INDEX one ON t${unique}`);
            for (const db of [memory, sqlite]) run(db, setup);
            for (const sql of [...create("t", rows).slice(1), ...writes]) {
              compareWriteOrReport("write", sql, setup, memory.exec(sql), sqlite.exec(sql));
              compareStateOrReport(`after ${sql}`, setup, memory, sqlite);
            }
            for (const sql of queries) compareOrReport("read", sql, setup, memory.query(sql), sqlite.query(sql));
          });
        },
      ),
      fuzzAssertConfig(40),
    );
  });

  test("rows that move along a unique key", () => {
    // RETURNING, as without it SQLite may go by an index that the statement leaves alone.
    const moveArb = fc
      .tuple(
        fc.constantFrom("", "OR IGNORE ", "OR REPLACE ", "OR FAIL "),
        fc.constantFrom("a = a + 1", "a = a - 1", "a = 13 - a", "id = id + 1", "id = 9 - id", "a = a + 1, id = id - 1"),
        fc.constantFrom("a", "b", "id"),
        fc.constantFrom("<", ">", ">=", "<>"),
        fc.integer({ min: 0, max: 12 }),
      )
      .map(([or, set, column, op, bound]) => `UPDATE ${or}t SET ${set} WHERE ${column} ${op} ${bound} RETURNING id, a`);
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 12 }), { minLength: 2, maxLength: 8 }),
        fc.constantFrom("", " WITHOUT ROWID"),
        fc.array(moveArb, { minLength: 1, maxLength: 5 }),
        (values, without, moves) => {
          withDatabases((memory, sqlite) => {
            const setup = [
              `CREATE TABLE t(id INTEGER PRIMARY KEY, a INTEGER UNIQUE, b INTEGER)${without}`,
              "CREATE INDEX tb ON t(b)",
              ...values.map((value, index) => `INSERT INTO t VALUES (${index + 1}, ${value}, ${(value * 5) % 13})`),
            ];
            for (const db of [memory, sqlite]) run(db, setup);
            for (const sql of moves) {
              compareOrReport("move", sql, setup, memory.query(sql), sqlite.query(sql));
              compareStateOrReport(`after ${sql}`, setup, memory, sqlite);
            }
          });
        },
      ),
      fuzzAssertConfig(40),
    );
  });

  test("conditions on two columns with an index on one of them", () => {
    const rowArb = fc.record({
      id: fc.integer({ min: 1, max: 40 }),
      a: intArb,
      b: textArb.filter((text) => text.length <= 8),
    });
    fc.assert(
      fc.property(
        fc.uniqueArray(rowArb, { selector: (row) => row.id, minLength: 1, maxLength: 12 }),
        intArb,
        textArb.filter((text) => text.length <= 8),
        (rows, a, b) => {
          const setup = [
            "CREATE TABLE t(id INTEGER PRIMARY KEY, a INT, b TEXT)",
            ...rows.map((row) => `INSERT INTO t VALUES (${row.id}, ${row.a}, ${sqlLiteral(row.b)})`),
          ];
          const known = rows[0]!;
          check(
            "equality",
            setup,
            ["CREATE INDEX idx_a ON t(a)"],
            [
              `SELECT id, a, b FROM t WHERE a = ${a} ORDER BY id`,
              `SELECT id, a, b FROM t WHERE a = ${a} AND b = ${sqlLiteral(b)} ORDER BY id`,
              `SELECT id, a, b FROM t WHERE a = ${known.a} AND b = ${sqlLiteral(b)} ORDER BY id`,
              `SELECT id, a, b FROM t WHERE a = ${known.a} AND b = ${sqlLiteral(known.b)} ORDER BY id`,
            ],
          );
        },
      ),
      fuzzAssertConfig(25),
    );
  });

  test("numeric ranges of an index keep the other conditions", () => {
    const setup = ["CREATE TABLE t(id INTEGER PRIMARY KEY, a INT, b TEXT)"];
    for (let i = 0; i < 100; i++) setup.push(`INSERT INTO t VALUES (${i}, ${i % 20}, '${i}')`);
    const queries = [
      [-1, 10],
      [5, 5],
      [10, 5],
      [0, 20],
    ].flatMap(([lower, upper]) =>
      [">", ">="].map(
        (op) =>
          `SELECT id,a,b FROM t WHERE a ${op} ${lower} AND a < ${upper} AND id <> 3 ORDER BY id DESC LIMIT 7 OFFSET 1`,
      ),
    );
    check("range", setup, ["CREATE INDEX t_a ON t(a)"], queries);
  });

  test("declared and explicit collations", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("NOCASE", "RTRIM"),
        fc.array(fc.constantFrom("abc", "ABC", "Abc ", "b", "B ", "x  ", "x"), { minLength: 1, maxLength: 40 }),
        (collation, rows) => {
          const setup = [
            `CREATE TABLE t(id INTEGER PRIMARY KEY, value TEXT COLLATE ${collation})`,
            ...rows.map((value) => `INSERT INTO t(value) VALUES ('${value}')`),
          ];
          const queries = [
            "value = 'ABC'",
            "value = 'ABC' COLLATE BINARY",
            "value = 'abc' COLLATE NOCASE",
            "value = 'x' COLLATE RTRIM",
          ].map((predicate) => `SELECT id, value FROM t WHERE ${predicate}`);
          check("collation", setup, ["CREATE INDEX value_idx ON t(value)"], queries);
        },
      ),
      fuzzAssertConfig(20),
    );
  });

  test("an inner join by an equality", () => {
    const setup = [
      "CREATE TABLE l(id INTEGER PRIMARY KEY, k INT, v TEXT)",
      "CREATE TABLE r(id INTEGER PRIMARY KEY, k INT, v TEXT)",
      "INSERT INTO l VALUES (1,10,'a'),(2,20,'b')",
      "INSERT INTO r VALUES (1,10,'x'),(2,30,'y')",
    ];
    check(
      "join",
      setup,
      ["CREATE INDEX r_k ON r(k)"],
      ["SELECT l.v, r.v FROM l INNER JOIN r ON l.k = r.k ORDER BY l.id, r.id"],
    );
  });
});

test("a subquery that reads nothing from around it, and ones that do", () => {
  const setup = [
    "CREATE TABLE t(n)",
    "INSERT INTO t VALUES (1),(2),(3)",
    "CREATE TABLE u(x)",
    "INSERT INTO u VALUES (2)",
  ];
  check(
    "subquery",
    setup,
    ["CREATE INDEX t_n ON t(n)", "CREATE INDEX u_x ON u(x)"],
    [
      "SELECT n, n IN (SELECT x FROM u) AS found FROM t ORDER BY n",
      "SELECT o.n, (SELECT count(*) FROM t AS i WHERE i.n < o.n) AS prior FROM t AS o ORDER BY o.n",
      "SELECT n, EXISTS (SELECT 1 FROM u WHERE x = n) AS found FROM t ORDER BY n",
      "SELECT o.n, (SELECT (SELECT o.n) FROM u LIMIT 1) AS nested FROM t AS o ORDER BY o.n",
      "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n IN (SELECT n) LIMIT 4) SELECT * FROM r",
    ],
  );
});

test("rows, errors and counters of inserts by rowid and into NOT NULL columns", () => {
  for (const schema of [
    "CREATE TABLE t(id INTEGER PRIMARY KEY, a INT NOT NULL, b TEXT NOT NULL)",
    "CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, a INT NOT NULL, b TEXT DEFAULT 'default')",
    "CREATE TABLE t(id INT, a INT NOT NULL, b TEXT)",
  ]) {
    withDatabases((memory, sqlite) => {
      for (const db of [memory, sqlite]) run(db, [schema]);
      for (const sql of [
        "INSERT INTO t VALUES (1, 2, 'a')",
        "INSERT INTO t VALUES (2, 3, 'b')",
        "INSERT INTO t VALUES (2, 4, 'duplicate')",
        "INSERT INTO t VALUES (NULL, 5, 'allocated')",
        "INSERT INTO t VALUES (4, NULL, 'not-null')",
        "INSERT INTO t VALUES (5, 6, NULL)",
        "INSERT INTO t(id, a) VALUES (7, 8)",
        "INSERT INTO t VALUES ('invalid', 9, 'type')",
        "INSERT INTO t(missing, a) VALUES (10, 11)",
        "INSERT INTO t VALUES (20, 2, 'x'), (21, 3, 'y')",
        "INSERT INTO t VALUES (22, 2, 'x'), (21, 3, 'y')",
      ]) {
        compareOrReport("insert", sql, schema, memory.exec(sql), sqlite.exec(sql));
        for (const read of [
          "SELECT rowid, * FROM t ORDER BY rowid",
          "SELECT changes() AS n, total_changes() AS total, last_insert_rowid() AS id",
        ])
          compareOrReport(`after ${sql}`, read, schema, memory.query(read), sqlite.query(read));
      }
    });
  }
});

test("an alias hides the name of its table", () => {
  withDatabases((memory, sqlite) => {
    for (const db of [memory, sqlite]) run(db, ["CREATE TABLE t(a)", "INSERT INTO t VALUES (1)"]);
    for (const sql of ["SELECT t.a FROM t AS x", "SELECT x.a FROM t AS x WHERE t.a = 1", "SELECT t.* FROM t AS x"]) {
      const result = memory.query(sql);
      expect(result.ok, sql).toBe(false);
      compareOrReport("alias", sql, "", result, sqlite.query(sql));
    }
  });
});
