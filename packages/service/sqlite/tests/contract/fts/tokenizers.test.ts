import { scriptParity } from "../helpers.ts";

const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** The words that each tokenizer finds in the texts. */
const words = (kind: "fts5" | "fts4", tokenizers: readonly string[], texts: readonly string[]): string[] =>
  tokenizers.flatMap((tokenizer, index) => [
    `CREATE VIRTUAL TABLE t${index} USING ${kind}(a, tokenize=${tokenizer})`,
    ...texts.map((text) => `INSERT INTO t${index}(a) VALUES (${quoted(text)})`),
    `CREATE VIRTUAL TABLE v${index} USING ${kind === "fts5" ? `fts5vocab(t${index}, instance)` : `fts4aux(t${index})`}`,
    `SELECT * FROM v${index}`,
  ]);

const counters = false;

const TEXTS = [
  "Ab_c d.e it's 12_3 abc123 x",
  "ÉTÉ déjà Straße ĳ İstanbul café cafe\u0301",
  "한국어 日本語 text ελληνικά ΣΟΦΟΣ",
  "tab\tnew\nline\u00a0space 😀 a😀b $5 ½ ² Ⅷ",
  "",
];

scriptParity(
  "words of FTS5",
  words(
    "fts5",
    [
      "unicode61",
      '"unicode61 remove_diacritics 0"',
      '"unicode61 remove_diacritics 2"',
      "\"unicode61 tokenchars '._' separators 'x'\"",
      "\"unicode61 categories 'L*'\"",
      "\"unicode61 categories 'N* Lu' tokenchars '.'\"",
      "\"unicode61 categories ''\"",
      "ascii",
      "\"ascii tokenchars '_' separators 'x'\"",
      "trigram",
      '"trigram case_sensitive 1"',
      '"trigram remove_diacritics 1"',
    ],
    TEXTS,
  ),
  { counters },
);

scriptParity(
  "words of FTS4",
  words(
    "fts4",
    [
      "simple",
      'simple x "abc"',
      "unicode61",
      'unicode61 "tokenchars=._"',
      'unicode61 "tokenchars=." "separators=x"',
      'unicode61 "remove_diacritics=0"',
      'unicode61 "remove_diacritics=2"',
      "porter",
    ],
    TEXTS,
  ),
  { counters },
);

// One word or more for each rule of the Porter stemmer.
const STEMS = [
  "caresses ponies ties caress cats feed agreed plastered bled motoring sing conflated troubled sized hopping tanned",
  "falling hissing fizzed failing filing happy sky relational conditional rational valenci hesitanci digitizer",
  "conformabli radicalli differentli vileli analogousli vietnamization predication operator feudalism decisiveness",
  "hopefulness callousness formaliti sensitiviti sensibiliti triplicate formative formalize electriciti electrical",
  "hopeful goodness revival allowance inference airliner gyroscopic adjustable defensible irritant replacement",
  "adjustment dependent adoption homologou communism activate angulariti homologous effective bowdlerize probate",
  "rate cease controll roll generalizations oscillators running flies dying a be sses ies eed ing ed yes yy",
  "x12345678y abcdefghijklmnopqrstuvwxyz abc1efghijklmno 12345678901 logi analogi possibly nothingness1",
];

scriptParity(
  "stems of FTS5",
  words("fts5", ["porter", '"porter ascii"', '"porter trigram"', '"porter porter ascii"'], STEMS),
  { counters },
);
scriptParity("stems of FTS4", words("fts4", ["porter"], STEMS), { counters });

scriptParity(
  "a query is read as the texts are",
  [
    "CREATE VIRTUAL TABLE p5 USING fts5(a, tokenize=porter)",
    "CREATE VIRTUAL TABLE p4 USING fts4(a, tokenize=porter)",
    "CREATE VIRTUAL TABLE s4 USING fts4(a)",
    "CREATE VIRTUAL TABLE g5 USING fts5(a, tokenize=trigram)",
    ...["p5", "p4", "s4", "g5"].flatMap((table) => [
      `INSERT INTO ${table}(a) VALUES ('Running a-b Ünter caféx1 connections')`,
      ...[
        "run",
        "running",
        "RUNS",
        "connect",
        "b",
        '"a-b"',
        "unter",
        "ünter",
        "Ünter",
        "cafe",
        "caféx1",
        "conn*",
        "nnec",
      ].map((word) => `SELECT count(*) FROM ${table} WHERE ${table} MATCH ${quoted(word)}`),
    ]),
  ],
  { counters },
);
