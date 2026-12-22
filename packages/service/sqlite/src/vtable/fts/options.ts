import { SqliteError } from "../../errors/index.ts";
import { dequoted, nameAndValue, wordsIn } from "../arguments.ts";
import { fts3Tokenizer, fts5Tokenizer, type Tokenizer } from "./tokenize.ts";

export type FtsKind = "fts5" | "fts3" | "fts4";

const DETAILS = ["none", "full", "columns"] as const;

/** Whether the index of an FTS5 table says where in a column a word is, only in which column, or neither. */
export type FtsDetail = (typeof DETAILS)[number];

export interface FtsColumn {
  readonly name: string;
  /** MATCH does not find what is in it. */
  readonly unindexed: boolean;
}

export interface FtsTableOptions {
  readonly columns: readonly FtsColumn[];
  /** Whether the table has its texts itself, has none, or reads them from another table. */
  readonly content: "normal" | "contentless" | "external";
  readonly contentTable: string | null;
  readonly contentRowid: string;
  readonly contentlessDelete: boolean;
  /** A table without texts still has those of the columns that MATCH does not look into. */
  readonly contentlessUnindexed: boolean;
  readonly detail: FtsDetail;
  /** Rows come from the last to the first where a query does not say in which order. */
  readonly descending: boolean;
  readonly tokenize: Tokenizer;
}

/** The arguments of CREATE VIRTUAL TABLE for a full-text table. */
export interface FtsDeclaration {
  readonly kind: FtsKind;
  readonly table: string;
  readonly args: readonly string[];
  /** The columns of another table or view. */
  readonly columnsOf: (table: string) => readonly string[];
}

const refused = (message: string): SqliteError => new SqliteError(message, "other");

export function readFtsOptions(declaration: FtsDeclaration): FtsTableOptions {
  const { kind, table } = declaration;
  const options = kind === "fts5" ? readFts5Options(declaration) : readFts3Options(declaration);
  const names = [table, kind === "fts5" ? "rank" : "docid", ...options.columns.map((column) => column.name)];
  if (options.columns.length === 0 || new Set(names.map((name) => name.toLowerCase())).size < names.length)
    throw refused(`vtable constructor failed: ${table}`);
  return options;
}

const contentOf = (table: string | undefined): Pick<FtsTableOptions, "content" | "contentTable"> =>
  table === undefined
    ? { content: "normal", contentTable: null }
    : { content: table === "" ? "contentless" : "external", contentTable: table || null };

/** The options of FTS5. A name stands for the first of them that begins with it. */
const FTS5_OPTIONS = [
  "prefix",
  "tokenize",
  "content",
  "contentless_delete",
  "contentless_unindexed",
  "content_rowid",
  "columnsize",
  "locale",
  "detail",
  "tokendata",
] as const;
type Fts5Option = (typeof FTS5_OPTIONS)[number];

const FTS5_ONCE: readonly Fts5Option[] = ["tokenize", "content", "content_rowid"];

function readFts5Options({ table, args }: FtsDeclaration): FtsTableOptions {
  if (table.toLowerCase() === "rank") throw refused("reserved fts5 table name: rank");
  const columns: FtsColumn[] = [];
  const given = new Map<Fts5Option, string>();
  for (const argument of args) {
    const { name, isOption, value } = nameAndValue(argument) ?? {};
    if (name === undefined || (isOption && !/^\w/.test(argument))) throw refused(`parse error in "${argument}"`);
    if (isOption) {
      const option = FTS5_OPTIONS.find((known) => known.startsWith(name.toLowerCase()));
      if (!option) throw refused(`unrecognized option: "${name}"`);
      if (given.has(option) && FTS5_ONCE.includes(option)) throw refused(`multiple ${option}=... directives`);
      given.set(option, checkedOption(option, value ?? ""));
    } else {
      if (/^(rank|rowid)$/i.test(name)) throw refused(`reserved fts5 column name: ${name}`);
      if (value !== null && value !== undefined && value.toLowerCase() !== "unindexed")
        throw refused(`unrecognized column option: ${value}`);
      columns.push({ name, unindexed: value !== null });
    }
  }
  const content = given.get("content");
  const contentlessDelete = given.get("contentless_delete") === "1";
  const contentlessUnindexed = given.get("contentless_unindexed") === "1";
  if (contentlessDelete && content !== "") throw refused("contentless_delete=1 requires a contentless table");
  if (contentlessDelete && given.get("columnsize") === "0")
    throw refused("contentless_delete=1 is incompatible with columnsize=0");
  if (contentlessUnindexed && content !== "") throw refused("contentless_unindexed=1 requires a contentless table");
  return {
    columns,
    ...contentOf(content),
    contentRowid: given.get("content_rowid") ?? "rowid",
    contentlessDelete,
    contentlessUnindexed,
    detail: (given.get("detail") as FtsDetail | undefined) ?? "full",
    descending: false,
    tokenize: fts5Tokenizer(tokenizerWords(given.get("tokenize") ?? "")),
  };
}

function checkedOption(option: Fts5Option, value: string): string {
  const malformed = refused(`malformed ${option}=... directive`);
  switch (option) {
    case "tokenize":
    case "content":
    case "content_rowid":
      return value;
    case "prefix": {
      // Numbers with spaces or one comma between them.
      if (!/^[ \d,]*$/.test(value) || /^ *,|, *,|, *$/.test(value)) throw malformed;
      const lengths = value.match(/\d+/g) ?? [];
      if (lengths.some((length) => Number(length) < 1 || Number(length) > 999))
        throw refused("prefix length out of range (max 999)");
      return value;
    }
    case "detail": {
      const [detail, other] = DETAILS.filter((known) => known.startsWith(value.toLowerCase()));
      if (!detail || other) throw malformed;
      return detail;
    }
    default:
      if (!/^[01]$/.test(value)) throw malformed;
      return value;
  }
}

/** The words of `tokenize=`, such as `unicode61 tokenchars '-_'`. */
function tokenizerWords(value: string): string[] {
  const words = [...value.matchAll(/\s*('(?:[^']|'')*'|[\w\u0080-\uffff]+)\s*/gy)];
  if (words.reduce((length, [text]) => length + text.length, 0) < value.length)
    throw refused("parse error in tokenize directive");
  return words.map(([, word]) => dequoted(word!));
}

const FTS4_OPTIONS = ["matchinfo", "prefix", "compress", "uncompress", "order", "content", "languageid", "notindexed"];

/** FTS3 takes only a tokenizer. What are options for FTS4 are columns there. */
function readFts3Options({ kind, args, columnsOf }: FtsDeclaration): FtsTableOptions {
  const names: string[] = [];
  const notIndexed: string[] = [];
  const given = new Map<string, string>();
  let tokenizer: string[] | null = null;
  for (const argument of args) {
    const [, tokenize] = /^tokenize[^\w$\u0080-\uffff](.*)$/is.exec(argument) ?? [];
    const equals = argument.indexOf("=");
    if (tokenize !== undefined && !tokenizer) tokenizer = wordsIn(tokenize);
    else if (kind === "fts4" && equals >= 0) {
      const option = argument.slice(0, equals).toLowerCase();
      if (!FTS4_OPTIONS.includes(option)) throw refused(`unrecognized parameter: ${argument}`);
      const value = dequoted(argument.slice(equals + 1));
      if (option === "notindexed") notIndexed.push(value);
      else given.set(option, value);
    } else names.push(wordsIn(argument)[0] ?? "");
  }
  checkFts4Options(given);
  const content = given.get("content");
  if (names.length === 0 && content === undefined) names.push("content");
  if (names.length === 0) {
    const language = given.get("languageid")?.toLowerCase();
    names.push(...columnsOf(content!).filter((name) => name.toLowerCase() !== language));
  }
  const isNamed = (name: string) => (other: string) => other.toLowerCase() === name.toLowerCase();
  const unknown = notIndexed.find((name) => !names.some(isNamed(name)));
  if (unknown !== undefined) throw new SqliteError(`no such column: ${unknown}`, "no_such_column");
  return {
    columns: names.map((name) => ({ name, unindexed: notIndexed.some(isNamed(name)) })),
    ...contentOf(content),
    contentRowid: "rowid",
    contentlessDelete: false,
    contentlessUnindexed: false,
    detail: "full",
    descending: given.get("order")?.toLowerCase() === "desc",
    tokenize: fts3Tokenizer(tokenizer ?? ["simple"]),
  };
}

function checkFts4Options(given: ReadonlyMap<string, string>): void {
  const { matchinfo, order, prefix } = Object.fromEntries(given);
  if (matchinfo !== undefined && !/^fts3$/i.test(matchinfo)) throw refused(`unrecognized matchinfo: ${matchinfo}`);
  if (order !== undefined && !/^(asc|desc)$/i.test(order)) throw refused(`unrecognized order: ${order}`);
  if (prefix?.split(",").some((length) => !/^\d/.test(length)))
    throw refused(`error parsing prefix parameter: ${prefix}`);
  const missing = ["compress", "uncompress"].filter((option) => !given.has(option));
  if (missing.length === 1 && !given.has("content"))
    throw refused(`missing ${missing[0]} parameter in fts4 constructor`);
}
