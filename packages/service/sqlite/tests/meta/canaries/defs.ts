/**
 * Deliberate sabotages. Each must cause the listed probe tests to fail.
 * Restored after every run by scripts/run-canaries.ts.
 *
 * Survivors are documented proof holes in the differential suite.
 */
export interface Canary {
  id: string;
  description: string;
  file: string;
  find: string;
  replace: string;
  /** Focused bun test paths that exercise the sabotaged code. */
  probe: string[];
}

export const CANARIES: Canary[] = [
  {
    id: "limit-off-by-one",
    description: "LIMIT returns one extra row (rows that need no sorting)",
    file: "src/executor/results.ts",
    find: "return this.rows.length >= this.take;",
    replace: "return this.rows.length > this.take;",
    probe: ["tests/contract/limits"],
  },
  {
    id: "null-eq-true",
    description: "NULL comparisons return true instead of unknown",
    file: "src/expressions/eval.ts",
    find: "  if (order === null) return null;\n  switch (op) {",
    replace: "  if (order === null) return booleanValue(true);\n  switch (op) {",
    probe: ["tests/contract/null"],
  },
  {
    id: "unique-skip",
    description: "No row ever has the unique key that another one is given",
    file: "src/executor/writer.ts",
    find: "return other === undefined ? undefined : table.get(other);",
    replace: "return other === undefined ? undefined : undefined;",
    probe: ["tests/contract/unique", "tests/contract/conflicts"],
  },
  {
    id: "affinity-integer-skip",
    description: "INTEGER affinity no longer coerces numeric text",
    file: "src/types/value.ts",
    find: 'case "INTEGER":\n    case "NUMERIC": {',
    replace: 'case "INTEGER":\n    case "NUMERIC": {\n      if (typeof value === "string") return value;',
    probe: ["tests/contract/types/affinity.test.ts", "tests/contract/types/affinity-matrix.test.ts"],
  },
  {
    id: "order-class-flip",
    description: "Cross-type ORDER BY class order flipped",
    file: "src/types/value.ts",
    find: "if (ca !== cb) return ca < cb ? -1 : 1;",
    replace: "if (ca !== cb) return ca < cb ? 1 : -1;",
    probe: ["tests/contract/ordering/mixed-types.test.ts"],
  },
  {
    id: "changes-zero",
    description: "recordChange always records zero changes",
    file: "src/storage/database-state.ts",
    find: "this.changes = count;\n    this.totalChanges += count;",
    replace: "this.changes = 0;\n    this.totalChanges += 0;",
    probe: ["tests/contract/api/freeze.test.ts", "tests/contract/integration/orm-crud.test.ts"],
  },
  {
    id: "stale-plan",
    description: "A compiled statement outlives the schema it was compiled for",
    file: "src/executor/env.ts",
    find: "    this.plans = new WeakMap();\n  }",
    replace: "  }",
    probe: ["tests/contract/api/plans.test.ts"],
  },
  {
    id: "undo-skip",
    description: "A statement that fails keeps what it had written",
    file: "src/executor/journal.ts",
    find: "for (let undo = this.undo.pop(); undo; undo = this.undo.pop()) undo();",
    replace: "this.undo.pop();",
    probe: ["tests/contract/writes/conflicts.test.ts"],
  },
  {
    id: "index-bound",
    description: "A range read from an index takes in the bound that it should leave out",
    file: "src/planner/access.ts",
    find: "low, above ? !above.of.inclusive : Boolean(below)",
    replace: "low, above ? false : Boolean(below)",
    probe: ["tests/contract/matrices/m3-comparisons.test.ts"],
  },
  {
    id: "index-order",
    description: "An UPDATE writes its rows in the order of the index that found them",
    file: "src/executor/dml.ts",
    find: "if (!(target instanceof Writer)) return items;",
    replace: "if (target) return items;",
    probe: ["tests/contract/writes/order.test.ts"],
  },
];
