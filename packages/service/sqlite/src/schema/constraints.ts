import type { ColumnDef, CreateTableStmt, TableConstraint } from "../ast/nodes.ts";

/** The constraints of a column that are kept with those of its table. */
export const constraintsOfColumn = ({ name, constraints }: ColumnDef): TableConstraint[] =>
  constraints.flatMap((constraint): TableConstraint[] => {
    if (constraint.type === "check") return [constraint];
    if (constraint.type !== "references") return [];
    const { table: refTable, columns: refColumns, ...rest } = constraint;
    return [{ ...rest, type: "foreign_key", columns: [name], refTable, refColumns, name: null }];
  });

/** All constraints that a table is created with. */
export const constraintsOfTable = ({ columns, constraints }: Pick<CreateTableStmt, "columns" | "constraints">) => [
  ...constraints,
  ...columns.flatMap(constraintsOfColumn),
];
