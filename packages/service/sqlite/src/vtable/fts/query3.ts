import { SqliteError } from "../../errors/index.ts";
import { DEFAULT_DISTANCE, type FtsQuery, join, NONE, type Phrase, type QueryTarget } from "./query.ts";
import type { Tokenizer } from "./tokenize.ts";

/** What a query of an FTS3 or FTS4 table is read against. */
export interface Fts3Target extends Pick<QueryTarget, "columns" | "column"> {
  readonly tokenize: Tokenizer;
  /** `^word` is only for the first word of a column. FTS3 has no such thing. */
  readonly firsts: boolean;
}

interface Operator {
  type: "near" | "not" | "and" | "or";
  distance: number;
}

/** The later in the list, the weaker an operator binds. */
const STRENGTH = ["near", "not", "and", "or"];

/** Reads a query of an FTS3 or FTS4 table, in SQLite's enhanced syntax. */
export function parseFts3Query(text: string, target: Fts3Target): FtsQuery {
  const parser = new Fts3Parser(text, target);
  return parser.read();
}

class Fts3Parser {
  private at = 0;
  private depth = 0;

  constructor(
    private readonly text: string,
    private readonly target: Fts3Target,
  ) {}

  read(): FtsQuery {
    const query = this.sequence();
    if (this.depth !== 0) throw this.malformed();
    return query ?? NONE;
  }

  private malformed(): SqliteError {
    return new SqliteError(`malformed MATCH expression: [${this.text}]`, "other");
  }

  /** Phrases, groups and operators up to the end, or up to a closing parenthesis. */
  private sequence(): FtsQuery | null {
    const operands: FtsQuery[] = [];
    const operators: Operator[] = [];
    let expectsOperand = true;
    const reduce = (strength: number): void => {
      while (operators.length > 0 && STRENGTH.indexOf(operators.at(-1)!.type) <= strength) {
        const right = operands.pop()!;
        const left = operands.pop()!;
        operands.push(this.combine(left, operators.pop()!, right));
      }
    };
    const operate = (operator: Operator): void => {
      reduce(STRENGTH.indexOf(operator.type));
      operators.push(operator);
    };
    for (let item = this.item(); item !== "end"; item = this.item()) {
      if (item === null) continue;
      if ("distance" in item) {
        if (expectsOperand) throw this.malformed();
        operate(item);
        expectsOperand = true;
      } else {
        if (!expectsOperand) operate({ type: "and", distance: 0 });
        operands.push(item);
        expectsOperand = false;
      }
    }
    if (operands.length === 0 && operators.length === 0) return null;
    if (expectsOperand) throw this.malformed();
    reduce(STRENGTH.length);
    return operands[0]!;
  }

  private combine(left: FtsQuery, { type, distance }: Operator, right: FtsQuery): FtsQuery {
    if (type === "not") return { type, wanted: left, unwanted: right };
    if (type !== "near") return join(type, left, right);
    if (left.type === "none" || right.type === "none") return NONE;
    if (left.type !== "near" || right.type !== "near" || right.phrases.length !== 1) throw this.malformed();
    return { type, phrases: [...left.phrases, ...right.phrases], within: [...(left.within as number[]), distance] };
  }

  /** The next phrase, group or operator. null when a text without words was passed over. */
  private item(): FtsQuery | Operator | "end" | null {
    while (/\s/.test(this.text[this.at] ?? "")) this.at++;
    const rest = this.text.slice(this.at);
    if (rest === "") return "end";
    const keyword = /^(?:(OR|AND|NOT)|NEAR(?:\/(\d+))?)(?=[\s"()]|$)/.exec(rest);
    if (keyword) {
      this.at += keyword[0].length;
      const [, word, distance] = keyword;
      const type = (word?.toLowerCase() ?? "near") as Operator["type"];
      return { type, distance: distance === undefined ? DEFAULT_DISTANCE : Number(distance) };
    }
    if (rest.startsWith('"')) {
      const end = rest.indexOf('"', 1);
      if (end < 0) throw this.malformed();
      this.at += end + 1;
      return this.phrase(rest.slice(1, end), this.target.column);
    }
    if (rest.startsWith("(")) {
      this.at++;
      this.depth++;
      return this.sequence();
    }
    if (rest.startsWith(")")) {
      this.at++;
      this.depth--;
      return "end";
    }
    return this.word(rest);
  }

  private phrase(text: string, column: number | null): FtsQuery {
    const { firsts, tokenize } = this.target;
    const tokens = tokenize(text);
    if (tokens.length === 0) return NONE;
    const phrase: Phrase = {
      words: tokens.map(({ word, end }) => ({ text: word, prefix: text[end] === "*" })),
      first: firsts && text[tokens[0]!.start - 1] === "^",
      columns: column === null ? null : new Set([column]),
    };
    return { type: "near", phrases: [phrase], within: [] };
  }

  private word(rest: string): FtsQuery | null {
    const { columns, tokenize } = this.target;
    let { column } = this.target;
    const named = columns.findIndex((name) => rest.toLowerCase().startsWith(`${name.toLowerCase()}:`));
    let start = 0;
    if (named >= 0) {
      column = named;
      start = columns[named]!.length + 1;
    }
    const length = rest.slice(start).search(/["()]|$/);
    const piece = rest.slice(start, start + length);
    const [token] = tokenize(piece);
    if (!token) {
      this.at += start + length;
      return null;
    }
    const end = piece[token.end] === "*" ? token.end + 1 : token.end;
    this.at += start + end;
    const before = this.target.firsts && piece[token.start - 1] === "^" ? token.start - 1 : token.start;
    return this.phrase(piece.slice(before, end), column);
  }
}
