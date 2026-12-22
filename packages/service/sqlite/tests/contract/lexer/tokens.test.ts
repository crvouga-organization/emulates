import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { scriptParity } from "../helpers.ts";

const each = (texts: string[]): string[] => texts.map((text) => `SELECT ${text} AS v`);

scriptParity(
  "numbers, and what is none",
  each([
    ...["1", "1.", ".5", "1.5e3", "1e3", "1E+3", "1e-3", "0x1F", "0Xff", "1_000", "1_0.0_1", "1e1_0", "0x1_0"],
    ...["1_", "1__0", "1abc", "1e", "1e+", "1.5x", "0x", "0xg", ".", "1..2"],
    ...["1234567890123456", "9007199254740991", "9007199254740993", "9223372036854775807", "9223372036854775808"],
    ...["-9223372036854775808", "0x7fffffffffffffff", "0xffffffffffffffff", "0x1ffffffffffffffff"],
  ]),
  { counters: false },
);

scriptParity(
  "strings, blobs and quoted names",
  [
    'CREATE TABLE q([a b] INT, `c``d` INT, "e""f" INT, naïve INT, 名 INT, _x$1 INT)',
    "INSERT INTO q VALUES (1, 2, 3, 4, 5, 6)",
    "SELECT * FROM q",
    'SELECT [a b], `c``d`, "e""f", naïve, 名, _x$1 FROM q',
    ...each(["'it''s'", "''", "''''", "'a\nb'", "x'00ff'", "X'AbCd'", "x''"]),
    ...each(["'open", "x'0'", "x'0g'", "x'00", "[open", '"open', "`open"]),
  ],
  { counters: false },
);

scriptParity(
  "comments, operators and characters that are none",
  [
    "SELECT 1 -- to the end\n + 1 AS v",
    "SELECT 1 /* in\nbetween */ + 1 AS v",
    "SELECT 1 AS v /* never closed",
    "SELECT 5 /* a * b / c */ AS v",
    ...each([
      "1<<2",
      "8>>1",
      "5&4",
      "5|2",
      "~5",
      "1<>2",
      "1!=2",
      "1==1",
      "'a'||'b'",
      "5%3",
      "'{\"a\":1}'->>'a'",
      "'[1]'->0",
    ]),
    ...each(["#", "1 ! 2", "\\", "1 ^ 2", "\u0001"]),
  ],
  { counters: false },
);

test("an integer that a number holds comes back as one", () => {
  const db = new Database();
  expect(db.prepare("SELECT 1234567890123456 AS a, 9007199254740991 AS b, 9007199254740993 AS c").all()).toEqual([
    { a: 1234567890123456, b: 9007199254740991, c: 9007199254740993n },
  ]);
  db.close();
});
