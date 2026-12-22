import { SqliteError } from "../errors/index.ts";
import { sqliteAtoF } from "../types/sqlite-atof.ts";
import { integerResult } from "../types/value.ts";

const KEYWORDS = [
  "ABORT",
  "ACTION",
  "ADD",
  "AFTER",
  "ALL",
  "ALTER",
  "ANALYZE",
  "AND",
  "AS",
  "ASC",
  "ATTACH",
  "AUTOINCREMENT",
  "BEFORE",
  "BEGIN",
  "BETWEEN",
  "BY",
  "CASCADE",
  "CASE",
  "CAST",
  "CHECK",
  "COLLATE",
  "COLUMN",
  "COMMIT",
  "CONFLICT",
  "CONSTRAINT",
  "CREATE",
  "CROSS",
  "CURRENT",
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "DATABASE",
  "DEFAULT",
  "DEFERRABLE",
  "DEFERRED",
  "DELETE",
  "DESC",
  "DETACH",
  "DISTINCT",
  "DO",
  "DROP",
  "EACH",
  "ELSE",
  "END",
  "ESCAPE",
  "EXCEPT",
  "EXCLUDE",
  "EXCLUSIVE",
  "EXISTS",
  "EXPLAIN",
  "FAIL",
  "FILTER",
  "FIRST",
  "FOLLOWING",
  "FOR",
  "FOREIGN",
  "FROM",
  "FULL",
  "FALSE",
  "GENERATED",
  "GLOB",
  "GROUP",
  "GROUPS",
  "HAVING",
  "IF",
  "IGNORE",
  "IMMEDIATE",
  "IN",
  "INDEX",
  "INDEXED",
  "INITIALLY",
  "INNER",
  "INSERT",
  "INSTEAD",
  "INTERSECT",
  "INTO",
  "IS",
  "ISNULL",
  "JOIN",
  "KEY",
  "LAST",
  "LEFT",
  "LIKE",
  "LIMIT",
  "MATCH",
  "MATERIALIZED",
  "NATURAL",
  "NO",
  "NOT",
  "NOTHING",
  "NOTNULL",
  "NULL",
  "NULLS",
  "OF",
  "OFFSET",
  "ON",
  "OR",
  "ORDER",
  "OTHERS",
  "OUTER",
  "OVER",
  "PARTITION",
  "PLAN",
  "PRAGMA",
  "PRECEDING",
  "PRIMARY",
  "QUERY",
  "RAISE",
  "RANGE",
  "RECURSIVE",
  "REFERENCES",
  "REGEXP",
  "REINDEX",
  "RELEASE",
  "RENAME",
  "REPLACE",
  "RESTRICT",
  "RESPECT",
  "RETURNING",
  "RIGHT",
  "ROLLBACK",
  "ROW",
  "ROWS",
  "SAVEPOINT",
  "SELECT",
  "SET",
  "TABLE",
  "TEMP",
  "TEMPORARY",
  "THEN",
  "TIES",
  "TO",
  "TRANSACTION",
  "TRIGGER",
  "TRUE",
  "UNBOUNDED",
  "UNION",
  "UNIQUE",
  "UPDATE",
  "USING",
  "VACUUM",
  "VALUES",
  "VIEW",
  "VIRTUAL",
  "WHEN",
  "WHERE",
  "WINDOW",
  "WITH",
  "WITHOUT",
] as const;

const OPERATORS = [
  [".", "DOT"],
  [",", "COMMA"],
  [";", "SEMI"],
  ["(", "LPAREN"],
  [")", "RPAREN"],
  ["+", "PLUS"],
  ["-", "MINUS"],
  ["*", "STAR"],
  ["/", "SLASH"],
  ["%", "PERCENT"],
  ["=", "EQ"],
  ["==", "EQEQ"],
  ["!=", "NE"],
  ["<>", "NE"],
  ["<", "LT"],
  ["<=", "LE"],
  [">", "GT"],
  [">=", "GE"],
  ["||", "CONCAT"],
  ["&", "AMP"],
  ["|", "PIPE"],
  ["<<", "LSHIFT"],
  [">>", "RSHIFT"],
  ["->", "JSON_ARROW"],
  ["->>", "JSON_ARROW2"],
  ["~", "TILDE"],
] as const;

/** Lexer token kind: keywords, literals, operators, and punctuation. */
export type TokenKind =
  | "EOF"
  | "IDENT"
  | "STRING"
  | "NUMBER"
  | "BLOB"
  | "PARAM_POS"
  | "PARAM_NAMED"
  | (typeof OPERATORS)[number][1]
  | (typeof KEYWORDS)[number];

/** A single lexer token from {@link tokenize}. */
export interface Token {
  kind: TokenKind;
  value: string;
  /** For NUMBER/BLOB/STRING, the parsed value */
  literal?: string | number | bigint | Uint8Array | null;
  /** True when a NUMBER token used float/scientific syntax. */
  forceReal?: boolean;
  index?: number; // for PARAM_POS
  line: number;
  column: number;
  start: number;
  end: number;
}

const KEYWORD_KINDS: ReadonlyMap<string, TokenKind> = new Map(KEYWORDS.map((word) => [word, word]));
const OPERATOR_KINDS: ReadonlyMap<string, TokenKind> = new Map(OPERATORS);

/** How long the longest operator is that starts with a character. */
const OPERATOR_LENGTHS = new Map<string, number>();
for (const [text] of OPERATORS)
  OPERATOR_LENGTHS.set(text[0]!, Math.max(text.length, OPERATOR_LENGTHS.get(text[0]!) ?? 0));

/** Digits, which single underscores may group. */
const DIGITS = "\\d+(?:_\\d+)*";
const NUMBER = new RegExp(
  `0x[\\da-f]+(?:_[\\da-f]+)*|(?:${DIGITS}(?:\\.(?:${DIGITS})?)?|\\.${DIGITS})(?:e[+-]?${DIGITS})?`,
  "iy",
);

const isDigit = (code: number): boolean => code >= 48 && code <= 57;

/** Letters, the underscore, and everything outside ASCII. */
const startsWord = (code: number): boolean =>
  (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95 || code >= 128;

/** Where the word goes on to that has begun before `at`. */
function endOfWord(input: string, at: number): number {
  let end = at;
  for (let code = input.charCodeAt(end); startsWord(code) || isDigit(code) || code === 36; )
    code = input.charCodeAt(++end);
  return end;
}

/** The end of what `quote` closes, past it. Inside, two of them stand for one, except for brackets. */
function endOfQuoted(input: string, start: number, quote: string): number {
  let end = input.indexOf(quote, start + 1);
  while (end >= 0 && quote !== "]" && input[end + 1] === quote) end = input.indexOf(quote, end + 2);
  if (end < 0) throw unrecognized(input.slice(start));
  return end + 1;
}

const unquoted = (text: string, quote: string): string => {
  const inner = text.slice(1, -1);
  return inner.includes(quote) ? inner.replaceAll(quote + quote, quote) : inner;
};

/** A copy of `text`. A slice would keep all of the SQL in memory for as long as a row holds the value. */
const copyOf = (text: string): string => JSON.parse(JSON.stringify(text)) as string;

const unrecognized = (text: string): SqliteError => new SqliteError(`unrecognized token: "${text}"`, "syntax");

function bytesOf(text: string): Uint8Array {
  const hex = text.slice(2, -1);
  if (hex.length % 2 !== 0 || /[^\da-f]/i.test(hex)) throw unrecognized(text);
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++)
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

function numberOf(text: string): number | bigint | { real: number } {
  const digits = text.replaceAll("_", "");
  if (/^0x/i.test(digits)) {
    // A hexadecimal number is the 64 bits of a signed integer.
    const bits = BigInt(digits);
    if (bits > 0xffffffffffffffffn) throw new SqliteError(`hex literal too big: ${text}`, "other");
    return integerResult(BigInt.asIntN(64, bits));
  }
  if (/\D/.test(digits)) return { real: sqliteAtoF(digits) };
  if (digits.length <= 15) return Number(digits);
  const integer = BigInt(digits);
  return integer > 0x7fffffffffffffffn ? { real: sqliteAtoF(digits) } : integerResult(integer);
}

/**
 * Lex `input` into SQLite tokens (keywords, literals, operators, parameters).
 *
 * @param input - SQL source text.
 */
export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  const parameters = new Set<string>();
  let nextParameter = 1;
  let line = 1;
  let lineStart = 0;
  let start = 0;
  let end = 0;

  const push = (kind: TokenKind, value: string): Token => {
    const token: Token = { kind, value, line, column: start - lineStart + 1, start, end };
    tokens.push(token);
    return token;
  };
  const countLines = (): void => {
    const text = input.slice(start, end);
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
      line++;
      lineStart = start + at + 1;
    }
  };

  for (; start < input.length; start = end) {
    const code = input.charCodeAt(start);
    const char = input[start]!;
    const next = input[start + 1];
    end = start + 1;

    if (startsWord(code)) {
      if (next === "'" && (char === "x" || char === "X")) {
        const close = input.indexOf("'", start + 2);
        end = close < 0 ? input.length : close + 1;
        const text = input.slice(start, end);
        if (close < 0) throw unrecognized(text);
        push("BLOB", text.slice(2, -1)).literal = bytesOf(text);
        continue;
      }
      end = endOfWord(input, end);
      const word = input.slice(start, end);
      push(KEYWORD_KINDS.get(word.toUpperCase()) ?? "IDENT", word);
      continue;
    }

    if (isDigit(code) || (char === "." && isDigit(input.charCodeAt(end)))) {
      NUMBER.lastIndex = start;
      NUMBER.test(input);
      const last = NUMBER.lastIndex;
      end = endOfWord(input, last);
      const text = input.slice(start, end);
      if (end > last) throw unrecognized(text);
      const number = numberOf(text);
      const token = push("NUMBER", text);
      token.literal = typeof number === "object" ? number.real : number;
      if (typeof number === "object") token.forceReal = true;
      continue;
    }

    switch (char) {
      case " ":
      case "\t":
      case "\r":
      case "\f":
        break;
      case "\n":
        countLines();
        break;
      case "'": {
        end = endOfQuoted(input, start, char);
        const text = copyOf(unquoted(input.slice(start, end), char));
        push("STRING", text).literal = text;
        countLines();
        break;
      }
      case '"':
      case "`":
      case "[": {
        const quote = char === "[" ? "]" : char;
        end = endOfQuoted(input, start, quote);
        push("IDENT", unquoted(input.slice(start, end), quote));
        countLines();
        break;
      }
      case "?": {
        while (isDigit(input.charCodeAt(end))) end++;
        const text = input.slice(start, end);
        const index = text === "?" ? nextParameter : Number(text.slice(1));
        nextParameter = Math.max(nextParameter, index + 1);
        push("PARAM_POS", text).index = index;
        break;
      }
      case ":":
      case "@":
      case "$": {
        end = endOfWord(input, end);
        const name = input.slice(start, end);
        if (name === char) throw unrecognized(name);
        if (!parameters.has(name.toLowerCase())) nextParameter++;
        parameters.add(name.toLowerCase());
        push("PARAM_NAMED", name);
        break;
      }
      default: {
        if (char === "-" && next === "-") {
          const close = input.indexOf("\n", start);
          end = close < 0 ? input.length : close;
          break;
        }
        if (char === "/" && next === "*") {
          // A comment that nothing closes takes the rest.
          const close = input.indexOf("*/", start + 2);
          end = close < 0 ? input.length : close + 2;
          countLines();
          break;
        }
        let text = input.slice(start, start + (OPERATOR_LENGTHS.get(char) ?? 0));
        while (text && !OPERATOR_KINDS.has(text)) text = text.slice(0, -1);
        if (!text) throw unrecognized(char);
        end = start + text.length;
        push(OPERATOR_KINDS.get(text)!, text);
      }
    }
  }
  end = input.length;
  push("EOF", "");
  return tokens;
}
