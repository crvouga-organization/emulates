import { SqliteError } from "../../errors/index.ts";
import { porterStem, porterStem3 } from "./porter.ts";

/** A word of a text: the form it is looked for in, and where the text has it. */
export interface Token {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

export type Tokenizer = (text: string) => Token[];

/** Makes a tokenizer from the words after its name. */
type Create = (args: readonly string[]) => Tokenizer;

const failure = (): SqliteError => new SqliteError("error in tokenizer constructor", "other");

/** The tokenizer that an FTS5 table asks for with words such as `porter unicode61 remove_diacritics 2`. */
export function fts5Tokenizer([name = "unicode61", ...args]: readonly string[]): Tokenizer {
  const create = FTS5.get(name.toLowerCase());
  if (!create) throw new SqliteError(`no such tokenizer: ${name}`, "other");
  return create(args);
}

const FTS5: ReadonlyMap<string, Create> = new Map<string, Create>([
  [
    "unicode61",
    (args) => {
      const options = pairs(args, {
        remove_diacritics: /^[012]$/,
        tokenchars: /^/,
        separators: /^/,
        categories: { test: (value) => wordsOf(value).every((name) => CATEGORY.test(name)) },
      });
      const { categories, remove_diacritics = 1 } = Object.fromEntries(options);
      return wordTokenizer(inCategories(categories), exceptions(options), folding(Number(remove_diacritics)));
    },
  ],
  ["ascii", (args) => wordTokenizer(isAsciiWord, exceptions(pairs(args, { tokenchars: /^/, separators: /^/ })), null)],
  [
    "porter",
    ([base = "unicode61", ...args]) => {
      const name = base.toLowerCase();
      const create = FTS5.get(name);
      if (!create) throw failure();
      const tokenize = create(args);
      // It takes the ending off once, even when asked to twice.
      return name === "porter" ? tokenize : stemmed(tokenize, porterStem);
    },
  ],
  [
    "trigram",
    (args) => {
      const options = new Map(pairs(args, { case_sensitive: /^[01]$/, remove_diacritics: /^[012]$/ }));
      const exact = options.get("case_sensitive") === "1";
      const plain = (options.get("remove_diacritics") ?? "0") !== "0";
      if (exact && plain) throw failure();
      return trigramTokenizer(exact ? (character) => character : folding(plain ? 2 : 0));
    },
  ],
]);

/** The options of an FTS5 tokenizer: names, each with a value after it that looks as `known` says. */
function pairs(
  args: readonly string[],
  known: Readonly<Record<string, Pick<RegExp, "test">>>,
): [name: string, value: string][] {
  return args.flatMap((word, index): [string, string][] => {
    if (index % 2 === 1) return [];
    const name = word.toLowerCase();
    const value = args[index + 1];
    if (value === undefined || !known[name]?.test(value)) throw failure();
    return [[name, value]];
  });
}

/** The tokenizer that an FTS3 or FTS4 table asks for with words such as `unicode61 "tokenchars=-_"`. */
export function fts3Tokenizer([name = "", ...args]: readonly string[]): Tokenizer {
  switch (name) {
    case "simple": {
      // The second word has all characters that are between words.
      const [, separators] = args;
      const inWords = separators === undefined ? isAsciiWord : (character: string) => !separators.includes(character);
      return wordTokenizer(inWords, [], null);
    }
    case "porter":
      return stemmed(
        wordTokenizer((character) => character === "_" || isAsciiWord(character), [], null),
        porterStem3,
      );
    case "unicode61": {
      const options = args.map((arg): [string, string] => {
        const [, option, value] = /^(remove_diacritics(?==[012]$)|tokenchars|separators)=(.*)$/s.exec(arg) ?? [];
        if (!option) throw new SqliteError("unknown tokenizer", "other");
        return [option, value!];
      });
      const { remove_diacritics = 1 } = Object.fromEntries(options);
      return wordTokenizer(inCategories(), exceptions(options), folding(Number(remove_diacritics)));
    }
    default:
      throw new SqliteError(`unknown tokenizer: ${name}`, "other");
  }
}

const isAsciiWord = (character: string): boolean => character > "\u007f" || /[\da-z]/i.test(character);

/** Kinds of characters by the names that Unicode has for them, such as `L* Nd`; what follows in the word is ignored. */
const CATEGORY = /^(?:C[cfnso*]|L[ultmoC*]|M[nce*]|N[dlo*]|P[cdseifo*]|S[mcko*]|Z[slp*])/;

const wordsOf = (categories: string): string[] => categories.split(/[ \t]+/).filter((name) => name !== "");

/** What SQLite has no category for, and takes as parts of words then: the unused, ideographs, and syllables of Hangul. */
const UNKNOWN = "\\p{Cn}\\p{Unified_Ideograph}\\uac00-\\ud7a3";

function inCategories(categories = "L* N* Co"): (character: string) => boolean {
  const names = wordsOf(categories);
  if (names.length === 0) return () => false;
  const kinds = names.map((name) => `\\p{${name.slice(0, 2).replaceAll("*", "")}}`);
  const pattern = new RegExp(`[${kinds.join("")}${UNKNOWN}]`, "u");
  return (character) => pattern.test(character);
}

/** Characters that are in words, or are not, whatever they are otherwise. */
type Exceptions = readonly (readonly [character: string, inWords: boolean])[];

const exceptions = (options: readonly (readonly [string, string])[]): Exceptions =>
  options
    .filter(([name]) => name === "tokenchars" || name === "separators")
    .flatMap(([name, characters]) => [...characters].map((character) => [character, name === "tokenchars"] as const));

const stemmed =
  (tokenize: Tokenizer, stem: (word: string) => string): Tokenizer =>
  (text) =>
    tokenize(text).map(({ word, start, end }) => ({ word: stem(word), start, end }));

/** What a character does in a text. A mark belongs to the word that it follows, but does not begin one. */
type Kind = "word" | "mark" | "between";

/** The accents from U+0300 to U+0331 that SQLite knows. */
const ACCENTS = [0x08029fdf, 0x000361f8];

const isAccent = (code: number): boolean =>
  code >= 0x300 && code <= 0x331 && ((ACCENTS[(code - 0x300) >> 5]! >>> ((code - 0x300) & 31)) & 1) === 1;

/** `fold` gives the form that a character outside of ASCII is looked for in, or is null if that is itself. */
function wordTokenizer(
  inWords: (character: string) => boolean,
  except: Exceptions,
  fold: ((character: string) => string) | null,
): Tokenizer {
  const kinds = new Map<number, Kind>();
  for (const [character, inWords] of except) {
    const code = character.codePointAt(0)!;
    if (!isAccent(code)) kinds.set(code, inWords ? "word" : "between");
  }
  const kindOf = (code: number): Kind => {
    let kind = kinds.get(code);
    if (!kind) {
      if (inWords(String.fromCodePoint(code))) kind = "word";
      else kind = fold && isAccent(code) ? "mark" : "between";
      kinds.set(code, kind);
    }
    return kind;
  };
  const plain = Array.from({ length: 128 }, (_, code) => kindOf(code) === "word");

  return (text) => {
    const tokens: Token[] = [];
    const { length } = text;
    let start = -1;
    let simple = true;
    const finish = (end: number): void => {
      const written = text.slice(start, end);
      const word = simple ? written.toLowerCase() : foldEach(written, fold);
      if (word !== "") tokens.push({ word, start, end });
      start = -1;
      simple = true;
    };
    for (let at = 0; at < length; ) {
      const code = text.codePointAt(at)!;
      const inWord = code < 128 ? plain[code]! : isPart(kindOf(code), start >= 0);
      if (inWord) {
        if (start < 0) start = at;
        if (code > 127) simple = false;
      } else if (start >= 0) finish(at);
      at += code > 0xffff ? 2 : 1;
    }
    if (start >= 0) finish(length);
    return tokens;
  };
}

const isPart = (kind: Kind, inside: boolean): boolean => kind === "word" || (kind === "mark" && inside);

function foldEach(text: string, fold: ((character: string) => string) | null): string {
  let folded = "";
  for (const character of text) {
    if (character > "\u007f") folded += fold ? fold(character) : character;
    else folded += character >= "A" && character <= "Z" ? character.toLowerCase() : character;
  }
  return folded;
}

/** Characters in lower case. 1 also takes the accent off a letter that has one, and 2 all of them. */
function folding(accents: number): (character: string) => string {
  const known = new Map<string, string>();
  return (character) => {
    let folded = known.get(character);
    if (folded === undefined) {
      folded = lowerCase(character);
      if (accents > 0) {
        const [letter, ...marks] = folded.normalize("NFD");
        if (isAccent(folded.codePointAt(0)!)) folded = "";
        else if (/[a-z]/i.test(letter!) && (marks.length === 1 || (marks.length > 1 && accents === 2)))
          folded = letter!.toLowerCase();
      }
      known.set(character, folded);
    }
    return folded;
  };
}

/** One character for one. By way of the upper case, which brings variants such as ς and σ together. */
function lowerCase(character: string): string {
  const single = (text: string): boolean => text.length === (text.codePointAt(0)! > 0xffff ? 2 : 1);
  const upper = character.toUpperCase();
  const lower = (single(upper) && character !== "ı" ? upper : character).toLowerCase();
  return single(lower) ? lower : character;
}

function trigramTokenizer(fold: (character: string) => string): Tokenizer {
  return (text) => {
    const characters: string[] = [];
    const starts: number[] = [];
    let at = 0;
    for (const character of text) {
      const folded = fold(character);
      if (folded !== "") {
        characters.push(folded);
        starts.push(at);
      }
      at += character.length;
    }
    starts.push(at);
    return characters.slice(2).map((last, index) => ({
      word: characters[index]! + characters[index + 1]! + last,
      start: starts[index]!,
      end: starts[index + 3]!,
    }));
  };
}
