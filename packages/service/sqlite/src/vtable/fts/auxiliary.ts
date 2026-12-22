import type { FtsRow } from "./fts-index.ts";
import type { FtsMatch, Instance } from "./match.ts";
import { columnAt } from "./places.ts";
import type { Token } from "./tokenize.ts";

/** A text of a row, and the words in it. */
export interface Text {
  readonly text: string;
  readonly tokens: readonly Token[];
}

/** What is put around each phrase that was looked for. */
export interface Marks {
  readonly open: string;
  readonly close: string;
}

const K1 = 1.2;
const B = 0.75;

/** How well a row matches, the less the better. `weights` has how much each column counts, which is 1 if it does not say. */
export function bm25(row: FtsRow, match: FtsMatch, weights: readonly number[]): number {
  const { rows, columns } = match.index;
  const { size } = rows;
  const average = columns.reduce((sum, column) => sum + column.total, 0) / size;
  const length = row.words.reduce((sum, words) => sum + words.length, 0);
  let score = 0;
  match.placesIn(row).forEach((places, phrase) => {
    const having = match.frequencyOf(phrase);
    const rarity = Math.log((size - having + 0.5) / (having + 0.5));
    const frequency = places.reduce((sum, place) => sum + (weights[columnAt(place)] ?? 1), 0);
    score +=
      (rarity > 0 ? rarity : 1e-6) * ((frequency * (K1 + 1)) / (frequency + K1 * (1 - B + (B * length) / average)));
  });
  return -1 * score;
}

/** Words that phrases cover, by the numbers of the first and the last one. */
interface Range {
  from: number;
  to: number;
}

/** The words that phrases of one column cover. Phrases that have words in common are one range. */
function rangesOf(instances: readonly Instance[]): Range[] {
  const ranges: Range[] = [];
  for (const { start, length } of instances) {
    const last = ranges.at(-1);
    const to = start + length - 1;
    if (last && start <= last.to) last.to = Math.max(last.to, to);
    else ranges.push({ from: start, to });
  }
  return ranges;
}

/** The text from the word `first` to the word `last`, with marks around the ranges, and how much of it that is. */
function mark({ text, tokens }: Text, ranges: readonly Range[], { open, close }: Marks, first: number, last: number) {
  let marked = "";
  let copied = first > 0 ? (tokens[first]?.start ?? 0) : 0;
  let next = ranges.findIndex(({ from }) => from >= first);
  let isOpen = false;
  const copyTo = (end: number): void => {
    marked += text.slice(copied, end);
    copied = end;
  };
  for (let index = first; index <= last && index < tokens.length; index++) {
    const { start, end } = tokens[index]!;
    const range = ranges[next];
    // The words of some tokenizers overlap. Marks that would touch are joined then.
    if (isOpen && (!range || index <= range.from) && start > copied) {
      marked += close;
      isOpen = false;
    }
    if (index === range?.from && !isOpen) {
      copyTo(start);
      marked += open;
      isOpen = true;
    }
    if (index === range?.to) {
      copyTo(end);
      next++;
    }
    if (index !== last) continue;
    const following = ranges[next];
    if (isOpen && following && index >= following.from) copyTo(end);
    if (isOpen) marked += close;
    isOpen = false;
    copyTo(end);
  }
  return { marked: isOpen ? marked + close : marked, copied };
}

/** The text of a column with marks around the phrases that match. */
export function highlight(source: Text, instances: readonly Instance[], marks: Marks): string {
  const { marked, copied } = mark(source, rangesOf(instances), marks, 0, Number.POSITIVE_INFINITY);
  return marked + source.text.slice(copied);
}

/** What to look for the best part of: a column, or all of them for null, and how many words that part has. */
export interface SnippetOptions extends Marks {
  readonly column: number | null;
  readonly ellipsis: string;
  readonly size: number;
}

/** The part of a row that says most about why it matches, or null when its column has no text. */
export function snippet(
  row: FtsRow,
  instances: readonly Instance[],
  read: (column: number) => Text | null,
  { column, ellipsis, size, ...marks }: SnippetOptions,
): string | null {
  let best = { column: column ?? 0, first: 0, score: 0 };
  for (let at = column ?? 0; at < (column === null ? row.words.length : column + 1); at++) {
    const own = instances.filter((instance) => instance.column === at);
    const text = own.length > 0 ? read(at) : null;
    const words = row.words[at]?.length ?? 0;
    const sentences = text && words > size ? sentencesOf(text) : [];
    let sentence = 0;
    for (const { start } of own) {
      const { score, first } = rate(own, start, size);
      if (score > best.score) best = { column: at, first: Math.max(0, Math.min(first, words - size)), score };
      while (sentences[sentence + 1]! <= start) sentence++;
      const begin = sentences[sentence];
      if (begin === undefined || begin >= start) continue;
      const whole = rate(own, begin, size).score + (begin === 0 ? 120 : 100);
      if (whole > best.score) best = { column: at, first: begin, score: whole };
    }
  }
  const source = read(best.column);
  if (!source) return null;
  const last = best.first + size - 1;
  const ranges = rangesOf(instances.filter((instance) => instance.column === best.column));
  const { marked, copied } = mark(source, ranges, marks, best.first, last);
  const words = row.words[best.column]?.length ?? 0;
  return (best.first > 0 ? ellipsis : "") + marked + (last >= words - 1 ? source.text.slice(copied) : ellipsis);
}

/** What `size` words of a column from `from` on are worth, and where to begin to have their phrases in the middle. */
function rate(instances: readonly Instance[], from: number, size: number): { score: number; first: number } {
  const seen = new Set<number>();
  let score = 0;
  let first = -1;
  let end = 0;
  for (const { phrase, start, length } of instances) {
    if (start < from) continue;
    if (start >= from + size) break;
    score += seen.has(phrase) ? 1 : 1000;
    seen.add(phrase);
    if (first < 0) first = start;
    end = start + length;
  }
  return { score, first: first - Math.trunc((size - (end - first)) / 2) };
}

/** The numbers of the words that a sentence begins with. */
function sentencesOf({ text, tokens }: Text): number[] {
  const isFirst = (start: number): boolean => {
    let before = start - 1;
    while (before >= 0 && " \t\n\r".includes(text[before]!)) before--;
    return before < start - 1 && (text[before] === "." || text[before] === ":");
  };
  return tokens.flatMap(({ start }, index) => (index === 0 || isFirst(start) ? [index] : []));
}
