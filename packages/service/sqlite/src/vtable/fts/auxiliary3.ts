import { SqliteError } from "../../errors/index.ts";
import type { Marks, Text } from "./auxiliary.ts";
import type { FtsRow } from "./fts-index.ts";
import type { FtsMatch, Instance } from "./match.ts";

/** Where the words of the query are: column, number of the word in the query, first byte and length of each. */
export function offsets(match: FtsMatch, row: FtsRow, read: (column: number) => Text | null): string {
  const terms: number[] = [];
  let count = 0;
  for (const { words } of match.phrases) {
    terms.push(count);
    count += words.length;
  }
  const found = match
    .instancesIn(row)
    .flatMap(({ phrase, column, start, length }) =>
      Array.from({ length }, (_, index) => ({ column, word: start + index, term: terms[phrase]! + index })),
    )
    .sort((left, right) => left.column - right.column || left.word - right.word || left.term - right.term);
  const all: number[] = [];
  let source: Text | null = null;
  let last = -1;
  let units = 0;
  let bytes = 0;
  for (const { column, word, term } of found) {
    if (column !== last) {
      source = read(column);
      last = column;
      units = bytes = 0;
    }
    const token = source?.tokens[word];
    if (!source || !token) continue;
    bytes += bytesOf(source.text.slice(units, token.start));
    units = token.start;
    all.push(column, term, bytes, bytesOf(source.text.slice(token.start, token.end)));
  }
  return all.join(" ");
}

const encoder = new TextEncoder();
const bytesOf = (text: string): number => encoder.encode(text).length;

/** What `format` asks for, a letter for each kind of number, as 32-bit integers. */
export function matchinfo(match: FtsMatch, row: FtsRow, format: string, isFts4: boolean): Uint8Array {
  const { phrases, index } = match;
  const { size } = index.rows;
  const columns = index.columns.map((_, column) => column);
  const instances = match.instancesIn(row);
  const hits = phrases.map((_, phrase) =>
    columns.map((column) => instances.filter((item) => item.phrase === phrase && item.column === column).length),
  );
  const numbers = [...format].flatMap((letter): number[] => {
    switch (isFts4 || !"nal".includes(letter) ? letter : "") {
      case "p":
        return [phrases.length];
      case "c":
        return [columns.length];
      case "n":
        return [size];
      case "a":
        return index.columns.map(({ total }) => Math.floor((total + Math.floor(size / 2)) / size));
      case "l":
        return row.words.map((words) => words.length);
      case "s":
        return columns.map((column) => longestRun(match, instances, column));
      case "x":
        return hits.flatMap((own, phrase) =>
          match.countsOf(phrase).flatMap((all, column) => [own[column]!, all.hits, all.rows]),
        );
      case "y":
        return hits.flat();
      case "b":
        return hits.flatMap((own) => {
          const flags = new Array<number>(Math.ceil(columns.length / 32)).fill(0);
          own.forEach((count, column) => {
            if (count > 0) flags[column >> 5]! |= 1 << (column & 31);
          });
          return flags;
        });
      default:
        throw new SqliteError(`unrecognized matchinfo request: ${letter}`, "other");
    }
  });
  const view = new DataView(new ArrayBuffer(numbers.length * 4));
  numbers.forEach((number, at) => {
    view.setUint32(at * 4, number >>> 0, true);
  });
  return new Uint8Array(view.buffer);
}

/** How many phrases a column has next to each other in the order of the query, at most. */
function longestRun({ phrases }: FtsMatch, instances: readonly Instance[], column: number): number {
  let before = 0;
  // Phrases that follow one another as in the query have the same number here.
  const lines = phrases.map(({ words }, phrase) => {
    const own = instances.filter((item) => item.phrase === phrase && item.column === column);
    const line = own.map(({ start }) => start - before);
    before += words.length;
    return { line, at: 0 };
  });
  let longest = 0;
  for (;;) {
    let least: (typeof lines)[number] | undefined;
    let run = 0;
    let previous: number | undefined;
    for (const item of lines) {
      const number = item.line[item.at];
      if (number === undefined) run = 0;
      else {
        run = run > 0 && number !== previous ? 1 : run + 1;
        if (!least || number < least.line[least.at]!) least = item;
      }
      previous = number;
      longest = Math.max(longest, run);
    }
    if (!least) return longest;
    least.at++;
  }
}

export interface Snippet3Options extends Marks {
  readonly column: number | null;
  readonly ellipsis: string;
  /** How many words it has in all its pieces together, or in each of them when it is negative. */
  readonly size: number;
}

/** Words of a column next to each other. */
interface Piece {
  column: number;
  first: number;
  score: number;
  /** The phrases that it has. */
  phrases: ReadonlySet<number>;
  /** The words to mark, counted from the first. */
  marked: ReadonlySet<number>;
}

const MOST_WORDS = 64;
const MOST_PIECES = 4;

/** Pieces of a row that together have all the phrases that the row has, as few as will do. */
export function snippet3(
  match: FtsMatch,
  row: FtsRow,
  read: (column: number) => Text | null,
  { column, ellipsis, size, ...marks }: Snippet3Options,
): string | null {
  const instances = match.instancesIn(row);
  const columns = row.words.map((_, index) => index).filter((index) => column === null || index === column);
  if (size === 0 || columns.length === 0) return "";
  const present = new Set(instances.filter((item) => columns.includes(item.column)).map((item) => item.phrase));
  const words = Math.min(Math.abs(size), MOST_WORDS);
  let pieces: Piece[] = [];
  let length = words;
  for (let count = 1; count <= MOST_PIECES; count++) {
    if (size > 0) length = Math.ceil(words / count);
    const covered = new Set<number>();
    pieces = [];
    while (pieces.length < count) {
      const best = columns
        .map((index) => bestPiece(instances, index, length, covered))
        .reduce((left, right) => (right.score > left.score ? right : left));
      pieces.push(best);
      for (const phrase of best.phrases) covered.add(phrase);
    }
    if (covered.size === present.size) break;
  }
  const texts = pieces.flatMap((piece, index) => {
    const source = read(piece.column);
    return source ? [textOf(source, piece, length, index > 0, index === pieces.length - 1, ellipsis, marks)] : [];
  });
  return texts.length > 0 ? texts.join("") : null;
}

function bestPiece(
  instances: readonly Instance[],
  column: number,
  length: number,
  covered: ReadonlySet<number>,
): Piece {
  const own = instances
    .filter((item) => item.column === column)
    .map(({ phrase, start, length: size }) => ({ phrase, size, last: start + size - 1 }))
    .sort((left, right) => left.phrase - right.phrase || left.last - right.last);
  const starts = new Set([0, ...own.flatMap(({ last }) => (last >= length ? [last - length + 1] : []))]);
  let best: Piece = { column, first: 0, score: -1, phrases: new Set(), marked: new Set() };
  for (const first of [...starts].sort((left, right) => left - right)) {
    const phrases = new Set<number>();
    const marked = new Set<number>();
    let score = 0;
    for (const { phrase, size, last } of own) {
      if (last < first || last >= first + length) continue;
      score += phrases.has(phrase) || covered.has(phrase) ? 1 : 1000;
      phrases.add(phrase);
      for (let word = Math.max(first, last - size + 1); word <= last; word++) marked.add(word - first);
    }
    if (score > best.score) best = { column, first, score, phrases, marked };
  }
  return best;
}

function textOf(
  { text, tokens }: Text,
  { first, marked }: Piece,
  length: number,
  follows: boolean,
  isLast: boolean,
  ellipsis: string,
  { open, close }: Marks,
): string {
  if (first >= tokens.length) return text;
  // As many words before the first mark as after the last one, if the text goes on for long enough.
  const left = Math.min(...marked);
  const right = length - 1 - Math.max(...marked);
  const wanted = marked.size > 0 ? Math.trunc((left - right) / 2) : 0;
  const shift = Math.max(0, Math.min(wanted, tokens.length - first - length));
  const from = first + shift;
  let piece = from > 0 || follows ? ellipsis : text.slice(0, tokens[0]!.start);
  let end = 0;
  for (let index = from; index < from + length; index++) {
    const token = tokens[index];
    if (!token) return piece + text.slice(end);
    if (index > from) piece += text.slice(end, token.start);
    const word = text.slice(token.start, token.end);
    piece += marked.has(index - first) ? open + word + close : word;
    end = token.end;
  }
  if (from + length < tokens.length) return isLast ? piece + ellipsis : piece;
  return piece + text.slice(end);
}
