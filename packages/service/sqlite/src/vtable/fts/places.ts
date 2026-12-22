import type { FtsRow } from "./fts-index.ts";
import type { FtsQuery, Phrase, QueryWord } from "./query.ts";

/** What tells the places in one column from those in the next: a place is this times the column, plus the words before it. */
const COLUMN = 2 ** 32;

export const placeAt = (column: number, words: number): number => column * COLUMN + words;
export const columnAt = (place: number): number => Math.floor(place / COLUMN);
export const wordsBefore = (place: number): number => place % COLUMN;

export type Near = Extract<FtsQuery, { type: "near" }>;

/** Where the row has each of the phrases, in order. */
export const placesOfEach = ({ phrases }: Near, row: FtsRow): number[][] =>
  phrases.map((phrase) => placesOf(phrase, row));

/** Whether the row has all the words of the phrases, though maybe not as phrases. */
export const hasWords = ({ phrases }: Near, row: FtsRow): boolean =>
  phrases.every((phrase) =>
    phrase.words.every((word) => placesOf({ ...phrase, words: [word], first: false }, row).length > 0),
  );

/** Where it has them near each other, or null when it does not. */
export function placesNear(near: Near, row: FtsRow): number[][] | null {
  const { phrases, within } = near;
  const places = placesOfEach(near, row);
  if (places.some((list) => list.length === 0)) return null;
  if (phrases.length === 1) return places;
  const lengths = phrases.map(({ words }) => words.length);
  const found = typeof within === "number" ? together(places, lengths, within) : inTurn(places, lengths, within);
  return found.every((list) => list.length > 0) ? found : null;
}

function placesOf({ words, first, columns }: Phrase, row: FtsRow): number[] {
  const places: number[] = [];
  row.words.forEach((column, index) => {
    if (columns && !columns.has(index)) return;
    const last = first ? Math.min(0, column.length - words.length) : column.length - words.length;
    for (let at = 0; at <= last; at++) if (isAt(at, column, words)) places.push(placeAt(index, at));
  });
  return places;
}

function isAt(at: number, column: readonly string[], words: readonly QueryWord[]): boolean {
  for (let index = 0; index < words.length; index++) {
    const { text, prefix } = words[index]!;
    const word = column[at + index]!;
    if (prefix ? !word.startsWith(text) : word !== text) return false;
  }
  return true;
}

/** FTS5: all phrases within `distance` words of each other, found the way that SQLite looks for them. */
function together(places: readonly number[][], lengths: readonly number[], distance: number): number[][] {
  const found = places.map((): number[] => []);
  const at = places.map(() => 0);
  const placeOf = (phrase: number, ahead = 0): number =>
    places[phrase]![at[phrase]! + ahead] ?? Number.POSITIVE_INFINITY;
  for (;;) {
    let latest = placeOf(0);
    for (let settled = false; !settled; ) {
      settled = true;
      for (let phrase = 0; phrase < places.length; phrase++) {
        const earliest = latest - lengths[phrase]! - distance;
        if (placeOf(phrase) >= earliest && placeOf(phrase) <= latest) continue;
        settled = false;
        while (placeOf(phrase) < earliest) at[phrase]!++;
        latest = Math.max(latest, placeOf(phrase));
        if (latest === Number.POSITIVE_INFINITY) return found;
      }
    }
    found.forEach((list, phrase) => {
      if (list.at(-1) !== placeOf(phrase)) list.push(placeOf(phrase));
    });
    let next = 0;
    for (let phrase = 1; phrase < places.length; phrase++) if (placeOf(phrase, 1) < placeOf(next, 1)) next = phrase;
    if (placeOf(next, 1) === Number.POSITIVE_INFINITY) return found;
    at[next]!++;
  }
}

/** FTS3: each phrase with no more words between it and the one before it than its distance says. */
function inTurn(places: readonly number[][], lengths: readonly number[], distances: readonly number[]): number[][] {
  const found = [...places];
  const keepNear = (phrase: number, other: number, distance: number): void => {
    const own = lengths[phrase]!;
    const length = lengths[other]!;
    const others = found[other]!;
    let at = 0;
    found[phrase] = found[phrase]!.filter((place) => {
      // The nearest ones that end before it does, and after.
      while (at < others.length && others[at]! + length < place + own) at++;
      const after = others[at] !== undefined && others[at]! + length === place + own ? at + 1 : at;
      const isNear = (from: number | undefined, to: number | undefined): boolean =>
        from !== undefined && to !== undefined && to - from <= distance;
      const before = others[at - 1];
      return isNear(before === undefined ? undefined : before + length, place) || isNear(place + own, others[after]);
    });
  };
  for (let phrase = 1; phrase < places.length; phrase++) keepNear(phrase, phrase - 1, distances[phrase - 1]!);
  for (let phrase = places.length - 2; phrase >= 0; phrase--) keepNear(phrase, phrase + 1, distances[phrase]!);
  return found;
}
