import { parity } from "../helpers.ts";

// pg_type has a row for the array type of each builtin type, which pg_attribute.atttypid names for
// an array column and the element type's typarray points at
parity(
  "builtin array types",
  [],
  `SELECT oid::int, typname, typtype, typcategory, typelem::int, typarray::int
   FROM pg_type WHERE oid IN (1009, 1007, 3807, 2951) ORDER BY oid`,
);
parity(
  "builtin element types point at their array types",
  [],
  "SELECT oid::int, typname, typarray::int FROM pg_type WHERE oid IN (25, 23, 3802, 2950) ORDER BY oid",
);
parity(
  "array column joins its pg_type row and element type",
  ["CREATE TABLE t (id int, tags text[], ns int4[], doc jsonb)"],
  `SELECT attname, pt.typname, elem.typname AS elem
   FROM pg_attribute
   JOIN pg_type pt ON pt.oid = atttypid
   LEFT JOIN pg_type elem ON elem.typarray = pt.oid
   WHERE attrelid = 't'::regclass AND attnum > 0 ORDER BY attnum`,
);
