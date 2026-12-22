/** Longer words are left as they are. */
const LONGEST = 64;

/** The stem of an English word in lower case, by Porter's algorithm as SQLite has it. */
export function porterStem(word: string): string {
  if (word.length < 3 || word.length > LONGEST) return word;
  let stem = withoutPlural(word);
  if (stem.length > 3 && stem.endsWith("eed")) {
    if (measure(stem.slice(0, -3)) > 0) stem = stem.slice(0, -1);
  } else {
    const cut = stem.endsWith("ed") ? stem.slice(0, -2) : stem.endsWith("ing") ? stem.slice(0, -3) : "";
    if (/[aeiou]|.y/.test(cut)) stem = completed(cut);
  }
  if (stem.endsWith("y") && /[aeiou]|.y/.test(stem.slice(0, -1))) stem = `${stem.slice(0, -1)}i`;
  stem = replaceSuffix(stem, DERIVED, 1);
  stem = replaceSuffix(stem, ADJECTIVES, 1);
  stem = replaceSuffix(stem, ENDINGS, 2);
  if (stem.endsWith("e")) {
    const rest = stem.slice(0, -1);
    const size = measure(rest);
    if (size > 1 || (size === 1 && !endsShort(rest))) stem = rest;
  }
  return stem.endsWith("ll") && measure(stem.slice(0, -1)) > 1 ? stem.slice(0, -1) : stem;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** The same for FTS3 and FTS4, which leave out the middle of a long word that they have no stem for. */
export function porterStem3(word: string): string {
  if (/^[a-z]{3,20}$/.test(word)) return ENDINGS_ALONE.get(word) ?? porterStem(word);
  const most = /\d/.test(word) ? 3 : 10;
  const bytes = encoder.encode(word);
  if (bytes.length <= 2 * most) return word;
  return decoder.decode(bytes.slice(0, most)) + decoder.decode(bytes.slice(-most));
}

/** Words that are nothing but an ending. FTS5 only looks for one after something else. */
const ENDINGS_ALONE = new Map([
  ["ies", "i"],
  ["sses", "ss"],
  ["eed", "eed"],
]);

function withoutPlural(word: string): string {
  if (!word.endsWith("s") || word.endsWith("ss")) return word;
  return /.(ss|i)es$/.test(word) ? word.slice(0, -2) : word.slice(0, -1);
}

/** What is left of a word without its -ed or -ing. */
function completed(stem: string): string {
  if (/.(at|bl|iz)$/.test(stem)) return `${stem}e`;
  if (/([^aeioulsz])\1$/.test(stem)) return stem.slice(0, -1);
  return measure(stem) === 1 && endsShort(stem) ? `${stem}e` : stem;
}

/** The first suffix that a word ends with decides, even if too little comes before it. */
function replaceSuffix(word: string, suffixes: readonly (readonly [string, string])[], least: number): string {
  for (const [suffix, instead] of suffixes) {
    if (word.length <= suffix.length || !word.endsWith(suffix)) continue;
    const rest = word.slice(0, -suffix.length);
    const enough = measure(rest) >= least && (suffix !== "ion" || /[st]$/.test(rest));
    return enough ? rest + instead : word;
  }
  return word;
}

const DERIVED = [
  ["ational", "ate"],
  ["tional", "tion"],
  ["enci", "ence"],
  ["anci", "ance"],
  ["izer", "ize"],
  ["logi", "log"],
  ["bli", "ble"],
  ["alli", "al"],
  ["entli", "ent"],
  ["eli", "e"],
  ["ousli", "ous"],
  ["ization", "ize"],
  ["ation", "ate"],
  ["ator", "ate"],
  ["alism", "al"],
  ["iveness", "ive"],
  ["fulness", "ful"],
  ["ousness", "ous"],
  ["aliti", "al"],
  ["iviti", "ive"],
  ["biliti", "ble"],
] as const;

const ADJECTIVES = [
  ["icate", "ic"],
  ["ative", ""],
  ["alize", "al"],
  ["iciti", "ic"],
  ["ical", "ic"],
  ["ful", ""],
  ["ness", ""],
] as const;

const ENDINGS = [
  "al",
  "ance",
  "ence",
  "er",
  "ic",
  "able",
  "ible",
  "ant",
  "ement",
  "ment",
  "ent",
  "ion",
  "ou",
  "ism",
  "ate",
  "iti",
  "ous",
  "ive",
  "ize",
].map((suffix) => [suffix, ""] as const);

/** Which letters are consonants: `c` for each that is one, and `v` for a vowel. A y after a consonant is a vowel. */
function letters(word: string): string {
  let kinds = "";
  for (const letter of word) kinds += "aeiou".includes(letter) || (letter === "y" && kinds.endsWith("c")) ? "v" : "c";
  return kinds;
}

/** How often a consonant follows a vowel. */
const measure = (word: string): number => letters(word).match(/vc/g)?.length ?? 0;

/** It ends like "hop": a vowel between two consonants, of which the last is not w, x or y. */
const endsShort = (word: string): boolean => letters(word).endsWith("cvc") && !/[wxy]$/.test(word);
