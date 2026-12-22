import { SqliteError } from "../../errors/index.ts";
import type { FtsDetail } from "./options.ts";

/** A word to look for, or the beginning of one. */
export interface QueryWord {
  readonly text: string;
  readonly prefix: boolean;
}

/** Words that follow one another in a column. */
export interface Phrase {
  readonly words: readonly QueryWord[];
  /** Only where a column begins with it. */
  readonly first: boolean;
  /** The columns to look in, or null for all of them. */
  readonly columns: ReadonlySet<number> | null;
}

export type FtsQuery =
  /** Phrases near each other. `within` is how many words may be between all of them, or between each and the next. */
  | { type: "near"; phrases: readonly Phrase[]; within: number | readonly number[] }
  | { type: "and" | "or"; children: readonly FtsQuery[] }
  | { type: "not"; wanted: FtsQuery; unwanted: FtsQuery }
  /** Nothing matches it. */
  | { type: "none" };

/** What a query is read against. */
export interface QueryTarget {
  readonly columns: readonly string[];
  readonly detail: FtsDetail;
  /** The column that the query is about, or null for the table. */
  readonly column: number | null;
  /** Splits a text into words the way the table does. */
  words(text: string): string[];
}

export const NONE: FtsQuery = { type: "none" };

/** How many words may be between the phrases of a NEAR that does not say. */
export const DEFAULT_DISTANCE = 10;

/** `left` and `right` joined by AND or OR. */
export function join(type: "and" | "or", left: FtsQuery, right: FtsQuery): FtsQuery {
  return { type, children: [...(left.type === type ? left.children : [left]), right] };
}

const LONE = ["(", ")", "{", "}", ":", ",", "+", "*", "-", "^"] as const;
const OPERATORS = ["AND", "OR", "NOT"] as const;
type Kind = "word" | (typeof LONE)[number] | (typeof OPERATORS)[number] | "end" | "invalid";

interface Lexeme {
  kind: Kind;
  text: string;
}

const isOneOf = <T extends string>(list: readonly T[], text: string): text is T =>
  (list as readonly string[]).includes(text);

function lexemesOf(query: string): Lexeme[] {
  const lexemes: Lexeme[] = [];
  const pattern = /\s*(?:("(?:[^"]|"")*"|[\w\u0080-\uffff]+)|(.))/gsy;
  // SQLite's string ends at a NUL.
  const [text] = query.split("\0");
  for (let found = pattern.exec(text!); found; found = pattern.exec(text!)) {
    const [, word, other] = found;
    if (word !== undefined) lexemes.push({ kind: isOneOf(OPERATORS, word) ? word : "word", text: word });
    else if (other!.trim() !== "") lexemes.push({ kind: isOneOf(LONE, other!) ? other : "invalid", text: other! });
  }
  lexemes.push({ kind: "end", text: "" });
  return lexemes;
}

const syntaxError = (near: string): SqliteError => new SqliteError(`fts5: syntax error near "${near}"`, "syntax");

/** How tightly an operator binds. Words next to each other bind tighter than any. */
const STRENGTH: Partial<Record<Kind, number>> = { OR: 1, AND: 2, NOT: 3 };

type Columns = Phrase["columns"];

/** Reads a query of an FTS5 table. */
export function parseFts5Query(text: string, target: QueryTarget): FtsQuery {
  if (text.startsWith("*")) throw new SqliteError(`unknown special query: ${text.slice(1).trim()}`, "other");
  const query = new Fts5Parser(text, target).read();
  return limited(query, target.column === null ? null : new Set([target.column]), target);
}

/** The query about these columns only, or all of it without any. */
function limited(query: FtsQuery, columns: Columns, { detail }: QueryTarget): FtsQuery {
  if (!columns) return query;
  if (detail === "none") throw new SqliteError("fts5: column queries are not supported (detail=none)", "unsupported");
  return inColumns(query, columns);
}

/** Follows the grammar of SQLite, and also when it reports what: a mistake counts once the word after it is read. */
class Fts5Parser {
  private readonly lexemes: readonly Lexeme[];
  private at = 0;

  constructor(
    text: string,
    private readonly target: QueryTarget,
  ) {
    this.lexemes = lexemesOf(text);
  }

  read(): FtsQuery {
    const query = this.expression();
    this.expect("end");
    return query;
  }

  private get next(): Lexeme {
    const lexeme = this.lexemes[this.at]!;
    if (lexeme.kind !== "invalid") return lexeme;
    if (lexeme.text === '"') throw new SqliteError("unterminated string", "syntax");
    throw syntaxError(lexeme.text);
  }

  private take(kind: Kind): Lexeme | null {
    const { next } = this;
    if (next.kind !== kind) return null;
    this.at++;
    if (kind !== "end") void this.next;
    return next;
  }

  private expect(kind: Kind): Lexeme {
    const taken = this.take(kind);
    if (!taken) throw syntaxError(this.next.text);
    return taken;
  }

  private expression(strength = 0): FtsQuery {
    let left = this.operand();
    for (;;) {
      const { kind } = this.next;
      const own = STRENGTH[kind] ?? 0;
      if (own <= strength) return left;
      this.take(kind);
      const right = this.expression(own);
      left =
        kind === "NOT"
          ? { type: "not", wanted: left, unwanted: right }
          : join(kind === "OR" ? "or" : "and", left, right);
    }
  }

  private operand(): FtsQuery {
    const columns = this.next.kind === "(" ? null : this.columnFilter();
    if (this.take("(")) {
      const inner = this.expression();
      this.expect(")");
      return limited(inner, columns, this.target);
    }
    // Each has to match. One without any word is left out, unless there is no other.
    let list = [limited(this.near(), columns, this.target)];
    while (["word", "^", "{", "-"].includes(this.next.kind)) {
      const own = this.columnFilter();
      const item = limited(this.near(), own, this.target);
      if (item.type === "none") continue;
      if (list.at(-1)!.type === "none") list = list.slice(0, -1);
      list.push(item);
    }
    return list.length === 1 ? list[0]! : { type: "and", children: list };
  }

  /** `a :`, `{a b} :`, or one of them after a minus, for all other columns. */
  private columnFilter(): Columns {
    const { kind } = this.next;
    if (kind === "word" && this.lexemes[this.at + 1]!.kind !== ":") return null;
    if (kind !== "word" && kind !== "{" && kind !== "-") return null;
    const others = this.take("-") !== null;
    const columns = new Set<number>();
    if (this.take("{")) {
      do columns.add(this.column());
      while (this.next.kind === "word");
      this.expect("}");
    } else columns.add(this.column());
    this.expect(":");
    return others
      ? new Set(this.target.columns.map((_, index) => index).filter((index) => !columns.has(index)))
      : columns;
  }

  private column(): number {
    const name = unquoted(this.expect("word").text);
    const index = this.target.columns.findIndex((column) => column.toLowerCase() === name.toLowerCase());
    if (index < 0) throw new SqliteError(`no such column: ${name}`, "no_such_column");
    return index;
  }

  /** A phrase, or several in NEAR( ). */
  private near(): FtsQuery {
    const first = this.take("^") !== null;
    const word = this.expect("word");
    if (first || !this.take("(")) return this.group([this.phrase(word, first)]);
    const phrases: Phrase[] = [];
    do phrases.push(this.phrase(this.expect("word"), false));
    while (this.next.kind === "word");
    const distance = this.take(",") ? this.expect("word").text : null;
    this.expect(")");
    if (word.text !== "NEAR") throw syntaxError(word.text);
    if (distance !== null && !/^\d+$/.test(distance))
      throw new SqliteError(`expected integer, got "${distance}"`, "other");
    const wordy = phrases.filter(({ words }) => words.length > 0);
    return this.group(wordy.length > 0 ? wordy : phrases.slice(0, 1), distance === null ? undefined : Number(distance));
  }

  private group(phrases: Phrase[], within = DEFAULT_DISTANCE): FtsQuery {
    const [phrase] = phrases;
    if (phrase!.words.length === 0) return NONE;
    if (this.target.detail !== "full" && (phrases.length > 1 || phrase!.words.length > 1 || phrase!.first)) {
      const what = phrases.length > 1 ? "NEAR" : "phrase";
      throw new SqliteError(`fts5: ${what} queries are not supported (detail!=full)`, "unsupported");
    }
    return { type: "near", phrases, within };
  }

  /** `one + two*`, of which the first word is already read. */
  private phrase(start: Lexeme, first: boolean): Phrase {
    const words: QueryWord[] = [];
    for (let word = start; ; word = this.expect("word")) {
      for (const text of this.target.words(unquoted(word.text))) words.push({ text, prefix: false });
      const last = words.pop();
      const prefix = this.take("*") !== null;
      if (last) words.push({ ...last, prefix });
      if (!this.take("+")) return { words, first, columns: null };
    }
  }
}

const unquoted = (text: string): string => (text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text);

/** The query about these columns only. */
function inColumns(query: FtsQuery, columns: ReadonlySet<number>): FtsQuery {
  switch (query.type) {
    case "near": {
      const phrases = query.phrases.map((phrase) => ({
        ...phrase,
        columns: phrase.columns ? new Set([...phrase.columns].filter((column) => columns.has(column))) : columns,
      }));
      return { ...query, phrases };
    }
    case "and":
    case "or":
      return { ...query, children: query.children.map((child) => inColumns(child, columns)) };
    case "not":
      return { ...query, wanted: inColumns(query.wanted, columns), unwanted: inColumns(query.unwanted, columns) };
    case "none":
      return query;
  }
}
