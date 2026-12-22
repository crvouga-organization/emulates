import { compareRowids } from "../../storage/row.ts";
import type { SqlValue } from "../../types/value.ts";
import type { FtsIndex } from "./fts-index.ts";
import type { FtsTableOptions } from "./options.ts";

/** What a table that lists words has a row for. "aux" is for `fts4aux`, the others are those of `fts5vocab`. */
export type VocabularyType = "row" | "col" | "instance" | "aux";

/** The words of a full-text table. FTS5 only tells as much of them as its index would know. */
export function vocabulary(
  { columns, rows }: FtsIndex,
  { columns: declared, detail }: FtsTableOptions,
  type: VocabularyType,
): SqlValue[][] {
  const counted = (count: number): number | null => (detail === "full" ? count : null);
  const linesOf = (word: string): SqlValue[][] => {
    const postings = columns.flatMap((column, index) => {
      const posting = column.get(word);
      return posting ? [{ index, name: declared[index]!.name, rowids: posting.rows, count: posting.count }] : [];
    });
    const rowids = [...new Set(postings.flatMap((of) => of.rowids.read()))];
    const count = postings.reduce((sum, posting) => sum + posting.count, 0);
    switch (type) {
      case "row":
        return [[word, rowids.length, counted(count)]];
      case "aux":
        return [
          [word, "*", rowids.length, count],
          ...postings.map((of) => [word, of.index, of.rowids.length, of.count]),
        ];
      case "col":
        if (detail === "none") return [[word, null, rowids.length, null]];
        return postings.map((of) => [word, of.name, of.rowids.length, counted(of.count)]);
      case "instance":
        return rowids.sort(compareRowids).flatMap((rowid): SqlValue[][] => {
          if (detail === "none") return [[word, rowid, null, null]];
          return postings.flatMap(({ index, name }) => {
            const own = rows.get(rowid)!.words[index]!;
            const offsets = own.flatMap((other, offset) => (other === word ? [offset] : []));
            if (detail === "columns") return offsets.length > 0 ? [[word, rowid, name, null]] : [];
            return offsets.map((offset) => [word, rowid, name, offset]);
          });
        });
    }
  };
  return [...new Set(columns.flatMap((column) => column.words()))].sort().flatMap(linesOf);
}
