import type { Rowid } from "../../storage/row.ts";
import { hasRowid } from "../../storage/row-order.ts";
import type { RowidList } from "../../storage/rowid-list.ts";
import type { FtsIndex, FtsRow } from "./fts-index.ts";
import { columnAt, hasWords, type Near, placesNear, placesOfEach, wordsBefore } from "./places.ts";
import type { FtsQuery, Phrase, QueryWord } from "./query.ts";

/** A phrase of the query in a row. */
export interface Instance {
  /** Which phrase it is, by its number in the query. */
  readonly phrase: number;
  readonly column: number;
  /** How many words the column has before it. */
  readonly start: number;
  /** How many words it has itself. */
  readonly length: number;
}

/** How often a column has a phrase. */
export interface PhraseCount {
  hits: number;
  /** How many rows have it there. */
  rows: number;
}

/** A word has a list of rows for each column, but the beginning of one can have very many. */
const FEW_LISTS = 8;

/** Where a row has the phrases of a part of the query, as far as the functions of the table tell of it. */
interface Look {
  /** Whether the row matches the part. */
  matches: boolean;
  /**
   * Whether SQLite comes by the row while it looks for those that match the part, as it has all the words.
   * What it found by then stays known when another part of the query lets the row match.
   */
  passes: boolean;
  places: number[][];
}

/** The rows that a query finds, for as long as the table stays as it is. */
export class FtsMatch {
  /** The phrases that the functions of the table know of. FTS3 and FTS4 leave out those after NOT. */
  readonly phrases: readonly Phrase[];
  /** The groups of phrases that have to be near each other, with the number of the first one. */
  private readonly groups: readonly { near: Near; first: number }[];
  private known: readonly Rowid[] | undefined;
  private last: { row: FtsRow; places: number[][] } | undefined;
  private readonly counts: (readonly PhraseCount[])[] = [];
  private readonly frequencies: number[] = [];

  constructor(
    readonly index: FtsIndex,
    readonly query: FtsQuery,
    /** The texts of the query, one for each MATCH that it is made of. */
    readonly texts: readonly string[],
    private readonly isFts5: boolean,
  ) {
    let first = 0;
    this.groups = groupsOf(query, isFts5).map((near) => {
      const group = { near, first };
      first += near.phrases.length;
      return group;
    });
    this.phrases = this.groups.flatMap(({ near }) => near.phrases);
  }

  /** In order. */
  get rowids(): readonly Rowid[] {
    this.known ??= this.find(this.query);
    return this.known;
  }

  has(rowid: Rowid): boolean {
    return hasRowid(this.rowids, rowid);
  }

  /** Where a row has each of the phrases, in order. */
  placesIn(row: FtsRow): readonly (readonly number[])[] {
    if (this.last?.row !== row) {
      const { places } = this.isFts5 ? this.look(this.query, row) : this.look3(this.query, row, true);
      this.last = { row, places };
    }
    return this.last.places;
  }

  /** The phrases in a row, from its first word to its last. */
  instancesIn(row: FtsRow): Instance[] {
    return this.placesIn(row)
      .flatMap((places, phrase) => places.map((place) => ({ place, phrase })))
      .sort((left, right) => left.place - right.place || left.phrase - right.phrase)
      .map(({ place, phrase }) => ({
        phrase,
        column: columnAt(place),
        start: wordsBefore(place),
        length: this.phrases[phrase]!.words.length,
      }));
  }

  /** How many rows of the table have the phrase. */
  frequencyOf(phrase: number): number {
    this.frequencies[phrase] ??= this.find({ type: "near", phrases: [this.phrases[phrase]!], within: 0 }).length;
    return this.frequencies[phrase];
  }

  /** How often each column has the phrase, in all the rows where those that it has to be near are near it. */
  countsOf(phrase: number): readonly PhraseCount[] {
    let counts = this.counts[phrase];
    if (!counts) {
      const { near, first } = this.groups.find((group) => phrase < group.first + group.near.phrases.length)!;
      const all = this.countAll(near);
      all.forEach((count, index) => {
        this.counts[first + index] = count;
      });
      counts = all[phrase - first]!;
    }
    return counts;
  }

  private countAll(near: Near): PhraseCount[][] {
    const counts = near.phrases.map(() => this.index.columns.map((): PhraseCount => ({ hits: 0, rows: 0 })));
    for (const rowid of this.find(near))
      placesNear(near, this.index.rows.get(rowid)!)!.forEach((places, phrase) => {
        let last = -1;
        for (const column of places.map(columnAt)) {
          const count = counts[phrase]![column]!;
          count.hits++;
          if (column !== last) count.rows++;
          last = column;
        }
      });
    return counts;
  }

  /** The rows that match a part of the query, or those of them that are among some already found. */
  private find(query: FtsQuery, among?: readonly Rowid[]): readonly Rowid[] {
    switch (query.type) {
      case "none":
        return [];
      case "or":
        return unite(query.children.map((child) => this.find(child, among)));
      case "not": {
        const wanted = this.find(query.wanted, among);
        const unwanted = this.find(query.unwanted, wanted);
        return wanted.filter((rowid) => !hasRowid(unwanted, rowid));
      }
      case "and":
        // The rarest first, so that few rows are left to look for the others in.
        return query.children
          .map((child) => ({ child, size: this.sizeOf(child) }))
          .sort((left, right) => left.size - right.size)
          .reduce((found, { child }) => this.find(child, found), among)!;
      case "near": {
        const words = query.phrases.flatMap((phrase) => phrase.words.map((word) => this.listsOf(word, phrase)));
        const rarest = words.reduce((least, lists) => (sizeOf(lists) < sizeOf(least) ? lists : least));
        const found = rowsOf(rarest, among);
        if (words.length === 1 && !query.phrases[0]!.first) return found;
        return found.filter((rowid) => placesNear(query, this.index.rows.get(rowid)!) !== null);
      }
    }
  }

  /** How many rows a part of the query matches at most. */
  private sizeOf(query: FtsQuery): number {
    switch (query.type) {
      case "none":
        return 0;
      case "or":
        return query.children.reduce((sum, child) => sum + this.sizeOf(child), 0);
      case "and":
        return Math.min(...query.children.map((child) => this.sizeOf(child)));
      case "not":
        return this.sizeOf(query.wanted);
      case "near":
        return Math.min(
          ...query.phrases.flatMap((phrase) => phrase.words.map((word) => sizeOf(this.listsOf(word, phrase)))),
        );
    }
  }

  /** The rows that have a word, by the columns of its phrase. */
  private listsOf(word: QueryWord, { columns }: Phrase): RowidList[] {
    return this.index.columns.flatMap((column, index) =>
      !columns || columns.has(index) ? column.find(word).map((posting) => posting.rows) : [],
    );
  }

  private look(query: FtsQuery, row: FtsRow): Look {
    switch (query.type) {
      case "none":
        return { matches: false, passes: false, places: [] };
      case "near": {
        const places = placesNear(query, row);
        if (places) return { matches: true, passes: true, places };
        const passes = hasWords(query, row);
        const each = passes ? placesOfEach(query, row) : [];
        // It gives up at the first phrase that the row does not have.
        const missing = each.findIndex((places) => places.length === 0);
        return {
          matches: false,
          passes,
          places: query.phrases.map((_, phrase) => (phrase < missing ? each[phrase]! : [])),
        };
      }
      case "not": {
        const wanted = this.look(query.wanted, row);
        const unwanted = this.look(query.unwanted, row);
        const matches = wanted.matches && !unwanted.matches;
        const passes = wanted.passes && !unwanted.matches;
        return { matches, passes, places: told(passes, [wanted, unwanted]) };
      }
      case "and": {
        const parts = query.children.map((child) => this.look(child, row));
        const matches = parts.every((part) => part.matches);
        return { matches, passes: parts.every((part) => part.passes), places: told(matches, parts) };
      }
      case "or": {
        const parts = query.children.map((child) => this.look(child, row));
        const passes = parts.some((part) => part.passes);
        return { matches: parts.some((part) => part.matches), passes, places: told(passes, parts) };
      }
    }
  }

  /**
   * The same for FTS3 and FTS4, which test a row on the words first and on how near they are after that. They stop at
   * the first part that fails, and tell of all the phrases in a part that they did not test.
   */
  private look3(query: FtsQuery, row: FtsRow, tested: boolean): Pick<Look, "matches" | "places"> {
    switch (query.type) {
      case "none":
        return { matches: false, places: [] };
      case "near": {
        const each = placesOfEach(query, row);
        const places = each.every((list) => list.length > 0) && (tested ? placesNear(query, row) : each);
        return { matches: tested && !!places, places: places || query.phrases.map(() => []) };
      }
      case "not": {
        const { matches, places } = this.look3(query.wanted, row, tested);
        return { matches: matches && !this.look3(query.unwanted, row, true).matches, places };
      }
      case "and": {
        let matches = tested && comesBy(query, row);
        const parts = query.children.map((child) => {
          const part = this.look3(child, row, matches);
          matches &&= part.matches;
          return part.places;
        });
        return { matches, places: parts.flat() };
      }
      case "or": {
        const parts = query.children.map((child) => this.look3(child, row, tested));
        return { matches: parts.some((part) => part.matches), places: parts.flatMap((part) => part.places) };
      }
    }
  }
}

/** Whether a row has the phrases that a part of the query asks for, near each other or not. */
function comesBy(query: FtsQuery, row: FtsRow): boolean {
  switch (query.type) {
    case "none":
      return false;
    case "near":
      return placesOfEach(query, row).every((places) => places.length > 0);
    case "not":
      return comesBy(query.wanted, row);
    case "and":
      return query.children.every((child) => comesBy(child, row));
    case "or":
      return query.children.some((child) => comesBy(child, row));
  }
}

/** Where a row has the phrases of all parts, without those of a part that SQLite did not come by the row for. */
const told = (known: boolean, parts: readonly Look[]): number[][] =>
  parts.flatMap((part) => (known && part.passes ? part.places : part.places.map(() => [])));

/** The groups of phrases in a query, in its order. */
function groupsOf(query: FtsQuery, withUnwanted: boolean): Near[] {
  switch (query.type) {
    case "none":
      return [];
    case "near":
      return [query];
    case "not":
      return [query.wanted, ...(withUnwanted ? [query.unwanted] : [])].flatMap((part) => groupsOf(part, withUnwanted));
    default:
      return query.children.flatMap((child) => groupsOf(child, withUnwanted));
  }
}

const sizeOf = (lists: readonly RowidList[]): number => lists.reduce((sum, list) => sum + list.length, 0);

/** The rowids in any of the lists, or those of them that are in `among` too. */
function rowsOf(lists: readonly RowidList[], among: readonly Rowid[] | undefined): readonly Rowid[] {
  if (among && lists.length < FEW_LISTS) return among.filter((rowid) => lists.some((list) => list.has(rowid)));
  const all = unite(lists.map((list) => list.read()));
  return among ? among.filter((rowid) => hasRowid(all, rowid)) : all;
}

/** The rowids of all lists, each once, in order. */
function unite(lists: readonly (readonly Rowid[])[]): readonly Rowid[] {
  if (lists.length <= 1) return lists[0] ?? [];
  const middle = lists.length >> 1;
  const left = unite(lists.slice(0, middle));
  const right = unite(lists.slice(middle));
  const all: Rowid[] = [];
  let at = 0;
  for (const rowid of left) {
    while (right[at]! < rowid) all.push(right[at++]!);
    if (right[at] === rowid) at++;
    all.push(rowid);
  }
  while (at < right.length) all.push(right[at++]!);
  return all;
}
