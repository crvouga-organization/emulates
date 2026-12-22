import { scriptParity } from "../helpers.ts";

/** Decimals that end in a 5, which no binary number is exactly, and the ends of what can be rounded. */
const halves = [
  0.5, 1.5, 2.5, -0.5, -2.5, 0.05, 0.15, 0.25, 0.35, 0.005, 1.005, 2.675, 8.345, 1.255, 10.235, 9.995, 99.95, -9.995,
  -1.005, 1234.565, 0.285, 1.45, 5.015, 1.0049999999999999, 0.49999999999999994,
];
const ends = [0, 1e300, 1e-300, 1e-20, 4503599627370495.5, 4503599627370497, 123456789012345680000, 100000000000000.5];

scriptParity(
  "round() of decimals halfway between two others",
  [
    ...[0, 1, 2, 3, 5].map((places) => `SELECT ${halves.map((value) => `round(${value}, ${places})`).join(", ")}`),
    ...[-1, 0, 2, 30, 40].map((places) => `SELECT ${ends.map((value) => `round(${value}, ${places})`).join(", ")}`),
    `SELECT ${[...halves, ...ends].map((value) => `round(${value})`).join(", ")}`,
    "SELECT round(NULL), round(1.5, NULL), round('2.675', 2), round('x', 2), round(7), typeof(round(7)), round(x'31')",
    "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 999) SELECT i, round((i * 10 + 5) / 1000.0, 2) FROM n",
  ],
  { counters: false },
);
