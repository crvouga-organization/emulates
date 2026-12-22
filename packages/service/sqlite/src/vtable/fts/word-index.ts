import { ForkMap } from "@crvouga/emulates-core";
import type { Rowid } from "../../storage/row.ts";
import { RowidList } from "../../storage/rowid-list.ts";
import { SortedList } from "../../storage/sorted-list.ts";
import type { QueryWord } from "./query.ts";

/** A word, and the rows that have it. */
export interface Posting {
  readonly word: string;
  readonly rows: RowidList;
  /** How often they have it, all together. */
  count: number;
}

const compareWords = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** The words that rows have in one column. Forks share everything until one of them is written. */
export class WordIndex {
  /** How many words the rows have, all together. */
  total = 0;
  private postings = new ForkMap<string, Posting>();
  private sorted = new SortedList(compareWords);
  private owner = {};

  /** Take in the words of a row. It gives them back as the strings it knows them by, so that equal words are the same one. */
  add(rowid: Rowid, words: readonly string[]): string[] {
    this.total += words.length;
    return words.map((word) => {
      const posting = this.writable(word);
      posting.rows.add(rowid);
      posting.count++;
      return posting.word;
    });
  }

  remove(rowid: Rowid, words: readonly string[]): void {
    this.total -= words.length;
    for (const word of words) {
      const posting = this.writable(word);
      posting.rows.remove(rowid);
      posting.count--;
      if (posting.count > 0) continue;
      this.postings.delete(word);
      this.sorted.remove(word);
    }
  }

  get(word: string): Posting | undefined {
    return this.postings.get(word);
  }

  /** The words that a word of a query stands for. */
  find({ text, prefix }: QueryWord): Posting[] {
    if (!prefix) {
      const posting = this.postings.get(text);
      return posting ? [posting] : [];
    }
    const words = this.words();
    const found: Posting[] = [];
    let low = 0;
    let high = words.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (words[middle]! < text) low = middle + 1;
      else high = middle;
    }
    for (let word = words[low]; word?.startsWith(text); word = words[++low]) found.push(this.postings.get(word)!);
    return found;
  }

  /** Every word, in order. */
  words(): readonly string[] {
    return this.sorted.read(() => this.postings.keys());
  }

  fork(): WordIndex {
    const copy = new WordIndex();
    copy.total = this.total;
    copy.postings = this.postings.fork();
    copy.sorted = this.sorted.fork(compareWords);
    // Neither side may change the postings that they share from here on.
    this.owner = {};
    return copy;
  }

  private writable(word: string): Posting {
    const known = this.postings.get(word);
    if (known?.rows.owner === this.owner) return known;
    if (!known) this.sorted.add(word);
    const posting: Posting = {
      word: known?.word ?? word,
      rows: known?.rows.fork(this.owner) ?? new RowidList(this.owner),
      count: known?.count ?? 0,
    };
    this.postings.set(posting.word, posting);
    return posting;
  }
}
