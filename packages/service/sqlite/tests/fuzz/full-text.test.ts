import { describe, test } from "bun:test";
import * as fc from "fast-check";
import type { ContractDb, SqlValue } from "../harness/types.ts";
import { oracleIsAtLeast } from "../harness/oracle.ts";
import { fuzzAssertConfig } from "./config.ts";
import { compareOrReport, compareOutcomeOrReport, withDatabases } from "./helpers.ts";

const FTS5_TABLES = [
  "fts5(a, c UNINDEXED, b)",
  "fts5(a, c UNINDEXED, b, tokenize = 'porter')",
  "fts5(a, c UNINDEXED, b, tokenize = 'trigram')",
  "fts5(a, c UNINDEXED, b, tokenize = 'ascii', prefix = '2 3')",
  "fts5(a, c UNINDEXED, b, tokenize = \"unicode61 remove_diacritics 0 tokenchars '-.' separators 'o'\")",
  // Without all details, SQLite also counts the words of columns that are not indexed.
  "fts5(a, c, b, detail = column)",
  "fts5(a, c, b, detail = none)",
];

const FTS4_TABLES = [
  "fts3(a, c, b)",
  "fts4(a, c, b, notindexed = c, prefix = '2')",
  "fts4(a, c, b, tokenize = porter)",
  'fts4(a, c, b, tokenize = unicode61 "tokenchars=-")',
  "fts4(a, c, b, order = desc)",
];

const wordArb = fc.constantFrom(
  "one",
  "two",
  "Two",
  "three",
  "threes",
  "onto",
  "tw",
  "café",
  "cafe",
  "it's",
  "a-b",
  "x1",
);
const textArb = fc
  .tuple(fc.array(wordArb, { maxLength: 9 }), fc.constantFrom(" ", ", ", ". ", " - ", "  "))
  .map(([words, between]) => words.join(between));
const valueArb: fc.Arbitrary<SqlValue> = fc.oneof(
  { weight: 12, arbitrary: textArb },
  { weight: 1, arbitrary: fc.constantFrom(null, 7, 1.5) },
);
const rowidArb = fc.integer({ min: 1, max: 9 });

type Change = [sql: string, ...params: SqlValue[]];

const changeArb: fc.Arbitrary<Change> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc
      .tuple(fc.constantFrom("INSERT", "INSERT OR REPLACE"), rowidArb, valueArb, textArb, valueArb)
      .map(([verb, ...values]): Change => [`${verb} INTO f(rowid, a, c, b) VALUES (?, ?, ?, ?)`, ...values]),
  },
  fc.tuple(valueArb, rowidArb).map(([text, rowid]): Change => ["UPDATE f SET a = ? WHERE rowid = ?", text, rowid]),
  fc
    .tuple(valueArb, rowidArb)
    .map(([text, rowid]): Change => ["UPDATE f SET b = ?, c = a WHERE rowid < ?", text, rowid]),
  fc.tuple(rowidArb, rowidArb).map(([to, rowid]): Change => ["UPDATE f SET rowid = ? WHERE rowid = ?", to, rowid]),
  rowidArb.map((rowid): Change => ["DELETE FROM f WHERE rowid = ?", rowid]),
  fc.constantFrom<Change>(["SAVEPOINT s"], ["ROLLBACK TO s"], ["RELEASE s"], ["BEGIN"], ["COMMIT"], ["ROLLBACK"]),
);

/** A word, or one of which only the beginning is given. */
const singleArb = fc.constantFrom("one", "two", "three", "cafe", "onto", "x1", "on*", "t*", "nothing");
/** The same, or words side by side. */
const phraseArb = fc.oneof(
  { weight: 3, arbitrary: singleArb },
  {
    weight: 1,
    arbitrary: fc.constantFrom('"one two"', '"two, three"', '"one two three"', '"café"', '"it\'s"', '"a-b"'),
  },
);

const joined = (parts: fc.Arbitrary<string>, operators: readonly string[]): fc.Arbitrary<string> =>
  fc.tuple(parts, fc.constantFrom(...operators), parts).map((words) => words.join(" "));

const OPERATORS = ["AND", "OR", "NOT", ""];

/** A part, or two of them with an operator. */
const oneOrTwo = (parts: fc.Arbitrary<string>): fc.Arbitrary<string> => fc.oneof(parts, joined(parts, OPERATORS));

/** Queries with several operators and with parentheses. */
const nested = (parts: fc.Arbitrary<string>): fc.Arbitrary<string> => {
  const few = oneOrTwo(parts);
  return fc.oneof(
    few,
    joined(
      fc.oneof(
        few,
        few.map((query) => `(${query})`),
      ),
      OPERATORS,
    ),
  );
};

interface Queries {
  /** Queries of all kinds, to see which rows they find. */
  readonly any: fc.Arbitrary<string>;
  /**
   * Queries to see what the functions tell of the rows. They are simple ones: for others SQLite can tell of words that
   * it found in an earlier row or, with FTS4, of words in the first row that are not near each other.
   */
  readonly told: fc.Arbitrary<string>;
}

const near5 = (parts: fc.Arbitrary<string>): fc.Arbitrary<string> =>
  fc
    .tuple(parts, parts, fc.constantFrom("", ", 0", ", 1", ", 3"))
    .map(([left, right, distance]) => `NEAR(${left} ${right}${distance})`);
const parts5 = (near: fc.Arbitrary<string>): fc.Arbitrary<string> =>
  fc.oneof(
    { weight: 4, arbitrary: phraseArb },
    near,
    phraseArb.map((phrase) => `^${phrase}`),
    fc
      .tuple(fc.constantFrom("a", "b", "{a b}", "- a", "c"), phraseArb)
      .map(([column, phrase]) => `${column} : ${phrase}`),
  );
const fts5: Queries = { any: nested(parts5(near5(phraseArb))), told: oneOrTwo(parts5(near5(singleArb))) };

const near4 = (parts: fc.Arbitrary<string>): fc.Arbitrary<string> => joined(parts, ["NEAR", "NEAR/0", "NEAR/2"]);
const parts4 = fc.oneof(
  { weight: 4, arbitrary: phraseArb },
  fc.tuple(fc.constantFrom("a", "b"), singleArb).map(([column, word]) => `${column}:${word}`),
);
const fts4: Queries = {
  any: nested(fc.oneof({ weight: 4, arbitrary: parts4 }, near4(phraseArb))),
  told: oneOrTwo(parts4),
};

/** Queries that only say which rows there are, and in which order. */
const ROWS = [
  "SELECT rowid, a, b FROM f WHERE f MATCH ?",
  "SELECT rowid FROM f WHERE b MATCH ?",
  "SELECT rowid FROM f WHERE f MATCH ? AND rowid > 3 ORDER BY rowid DESC",
  "SELECT count(*) FROM f WHERE f MATCH ?",
];

/** What the functions of FTS5 tell of the rows. */
const FTS5_VALUES = [
  "SELECT rowid, highlight(f, 0, '[', ']'), highlight(f, 2, '[', ']') FROM f WHERE f MATCH ?",
  "SELECT rowid, snippet(f, -1, '[', ']', '..', 4), snippet(f, 2, '[', ']', '..', 2) FROM f WHERE f MATCH ?",
  "SELECT rowid, rank, bm25(f, 2.0, 5.0, 0.5) FROM f WHERE f MATCH ? ORDER BY rank, rowid",
  "SELECT rowid FROM f(?) ORDER BY bm25(f), rowid LIMIT 2",
];

/** What the functions of FTS4 tell of them. */
const FTS4_VALUES = [
  "SELECT rowid, offsets(f) FROM f WHERE f MATCH ?",
  "SELECT rowid, snippet(f, '[', ']', '..', -1, 4), snippet(f, '[', ']', '..', 2, -2) FROM f WHERE f MATCH ?",
  "SELECT rowid, hex(matchinfo(f)), hex(matchinfo(f, 'pcs')) FROM f WHERE f MATCH ?",
];

/** Before 3.54, SQLite takes some sound FTS3 and FTS4 tables for malformed when `fts4aux` lists their words. */
const compareWords: typeof compareOrReport = (label, sql, setup, memory, sqlite) => {
  if (!SINCE_354 && memory.ok && sqlite.error?.message.includes("malformed")) return;
  compareOrReport(label, sql, setup, memory, sqlite);
};
const SINCE_354 = oracleIsAtLeast(3, 54);

function agree(
  tables: readonly string[],
  { any, told }: Queries,
  values: readonly string[],
  words: string,
  runs: number,
): void {
  const searchArb = fc.record({
    any: fc.array(any, { minLength: 2, maxLength: 4 }),
    told: fc.array(told, { minLength: 2, maxLength: 3 }),
  });
  fc.assert(
    fc.property(
      fc.constantFrom(...tables),
      fc.array(changeArb, { minLength: 4, maxLength: 16 }),
      searchArb,
      (table, changes, { any, told }) => {
        withDatabases((memory, sqlite) => {
          const setup = { table, changes };
          const both = (
            sql: string,
            params: SqlValue[],
            compare: typeof compareOrReport,
            run: "exec" | "query",
          ): void => {
            const ask = (db: ContractDb) => db[run](sql, params);
            compare("full-text", sql, { ...setup, params }, ask(memory), ask(sqlite));
          };
          both(`CREATE VIRTUAL TABLE f USING ${table}`, [], compareOutcomeOrReport, "exec");
          // SQLite counts the rows it writes to the tables behind this one too.
          for (const [sql, ...params] of changes) both(sql, params, compareOutcomeOrReport, "exec");
          both("SELECT rowid, * FROM f", [], compareOrReport, "query");
          for (const query of any) for (const sql of ROWS) both(sql, [query], compareOrReport, "query");
          for (const query of told) for (const sql of values) both(sql, [query], compareOrReport, "query");
          both(`CREATE VIRTUAL TABLE words USING ${words}`, [], compareOutcomeOrReport, "exec");
          both("SELECT * FROM words", [], compareWords, "query");
        });
      },
    ),
    fuzzAssertConfig(runs),
  );
}

describe("full-text tables answer as SQLite does", () => {
  test("FTS5", () => agree(FTS5_TABLES, fts5, FTS5_VALUES, "fts5vocab(f, instance)", 60));
  test("FTS3 and FTS4", () => agree(FTS4_TABLES, fts4, FTS4_VALUES, "fts4aux(f)", 60));
});
