import { outOfContext, SqliteError } from "../../errors/index.ts";
import { asSqlReal, coerceToNumberPrefix, type SqlValue, textValue } from "../../types/value.ts";
import { bm25, highlight, snippet } from "./auxiliary.ts";
import { matchinfo, offsets, snippet3 } from "./auxiliary3.ts";
import type { FullTextRow } from "./full-text-row.ts";

/** `args` are those after the first, which stands for the table. */
type RowFunction = (row: FullTextRow, args: readonly SqlValue[]) => SqlValue;

const wrongCount = (name: string): SqliteError =>
  new SqliteError(`wrong number of arguments to function ${name}()`, "other");

const numberIn = (value: SqlValue): number => Math.trunc(coerceToNumberPrefix(value));
const textIn = (value: SqlValue): string => (value === null ? "" : textValue(value));

const FTS5: Readonly<Record<string, RowFunction>> = {
  bm25: (row, weights) => asSqlReal(row.match ? bm25(row, row.match, weights.map(coerceToNumberPrefix)) : 0),
  /** The hidden column of that name. */
  rank: (row) => (row.match ? asSqlReal(bm25(row, row.match, row.weights)) : null),
  highlight(row, args) {
    if (args.length !== 3) throw wrongCount("highlight");
    const [column, open, close] = args as [SqlValue, SqlValue, SqlValue];
    const at = numberIn(column);
    if (at < 0 || at >= row.table.columns.length) return "";
    const text = row.read(at);
    const instances = row.instances.filter((instance) => instance.column === at);
    return text && highlight(text, instances, { open: textIn(open), close: textIn(close) });
  },
  snippet(row, args) {
    if (args.length !== 5) throw wrongCount("snippet");
    const [column, open, close, ellipsis, size] = args as [SqlValue, SqlValue, SqlValue, SqlValue, SqlValue];
    const at = numberIn(column);
    if (at >= row.table.columns.length) throw new SqliteError("column index out of range", "other", "SQLITE_RANGE");
    return snippet(row, row.instances, row.read, {
      column: at < 0 ? null : at,
      open: textIn(open),
      close: textIn(close),
      ellipsis: textIn(ellipsis),
      size: numberIn(size),
    });
  },
};

const FTS3: Readonly<Record<string, RowFunction>> = {
  snippet(row, args) {
    if (args.length > 5) throw wrongCount("snippet");
    const [open = "<b>", close = "</b>", ellipsis = "<b>...</b>", column = -1, size = 15] = args;
    if (!row.match) return "";
    const at = numberIn(column);
    return snippet3(row.match, row, row.read, {
      column: at < 0 ? null : at,
      open: textIn(open),
      close: textIn(close),
      ellipsis: textIn(ellipsis),
      size: numberIn(size),
    });
  },
  offsets(row, args) {
    if (args.length > 0) throw wrongCount("offsets");
    return row.match ? offsets(row.match, row, row.read) : "";
  },
  matchinfo(row, args) {
    if (args.length > 1) throw wrongCount("matchinfo");
    const [format = "pcx"] = args;
    return row.match ? matchinfo(row.match, row, textIn(format), row.table.kind === "fts4") : new Uint8Array();
  },
};

/** What a function such as `highlight()` gives for a row of a full-text table. */
export function callRowFunction(name: string, row: FullTextRow, args: readonly SqlValue[]): SqlValue {
  const own = (row.table.kind === "fts5" ? FTS5 : FTS3)[name.toLowerCase()];
  if (!own) throw outOfContext(name);
  return own(row, args);
}
