const WORD = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[(?:[^\]]|\]\])*\]|[\w$\u0080-\uffff]+/;
const WORDS = new RegExp(WORD, "g");
const NAME_AND_VALUE = new RegExp(`^(${WORD.source})\\s*(=?)\\s*(${WORD.source})?$`);

/** A word of an argument of CREATE VIRTUAL TABLE without the quotes that it may be in. */
export function dequoted(word: string): string {
  const [open] = word;
  if (!open || !"'\"`[".includes(open)) return word;
  const close = open === "[" ? "]" : open;
  return word.slice(1, -1).replaceAll(close + close, close);
}

/** The words of an argument, whatever is between them. */
export const wordsIn = (argument: string): string[] => (argument.match(WORDS) ?? []).map(dequoted);

/** An argument that is a name, or two words that may have a `=` between them. null for any other. */
export function nameAndValue(argument: string): { name: string; isOption: boolean; value: string | null } | null {
  const [, name, equals, value] = NAME_AND_VALUE.exec(argument) ?? [];
  if (name === undefined) return null;
  return { name: dequoted(name), isOption: equals !== "", value: value === undefined ? null : dequoted(value) };
}
