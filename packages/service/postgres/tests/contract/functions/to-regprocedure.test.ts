import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { parity, queryErrorParity } from "../helpers.ts";

const create = "CREATE FUNCTION public.optional_cleanup(text) RETURNS text LANGUAGE sql AS 'SELECT $1'";
const probe = "SELECT to_regprocedure('public.optional_cleanup(text)') IS NULL AS absent";
const guarded = `DO $$ BEGIN
  IF to_regprocedure('public.optional_cleanup(text)') IS NOT NULL THEN
    INSERT INTO cleaned VALUES (public.optional_cleanup('done'));
  END IF;
END $$`;

parity("#1257 absent cleanup routine", [], probe);
parity(
  "#1257 exact signature, output, and catalog identity",
  [create],
  `SELECT to_regprocedure('public.optional_cleanup(text)')::text AS signature,
    pg_typeof(to_regprocedure(NULL))::text AS kind,
    to_regprocedure('optional_cleanup(text)')::oid = oid AS same,
    to_regprocedure('optional_cleanup(integer)') IS NULL AS wrong_type,
    to_regprocedure('optional_cleanup()') IS NULL AS wrong_arity,
    to_regprocedure('other.optional_cleanup(text)') IS NULL AS wrong_schema,
    to_regprocedure('optional_cleanup(missing_type)') IS NULL AS missing_type,
    to_regprocedure('optional_cleanup(text') IS NULL AS malformed,
    to_regprocedure(NULL) IS NULL AS null_input
   FROM pg_proc WHERE proname = 'optional_cleanup'`,
);
parity(
  "#1257 guarded teardown runs only while the routine exists",
  ["CREATE TABLE cleaned (v text)", guarded, create, guarded, "DROP FUNCTION optional_cleanup(text)", guarded],
  "SELECT v FROM cleaned",
);
parity(
  "#1257 distinguish same-arity overloads, normalize aliases and quoted names",
  [
    create,
    "CREATE FUNCTION optional_cleanup(integer) RETURNS integer LANGUAGE sql AS 'SELECT $1'",
    'CREATE SCHEMA "S"',
    `CREATE FUNCTION "S"."Odd(Name"(numeric, text[]) RETURNS int LANGUAGE sql AS 'SELECT 1'`,
  ],
  `SELECT to_regprocedure('optional_cleanup(int4)')::text AS n,
    to_regprocedure('optional_cleanup(int)')::oid <> to_regprocedure('optional_cleanup(text)')::oid AS distinct_oids,
    to_regprocedure('"S"."Odd(Name"(numeric(10,2),text[])')::text AS quoted`,
);

parity(
  "#1257 procedure identity excludes OUT arguments",
  ["CREATE PROCEDURE cleanup(a int, OUT b int) LANGUAGE sql AS 'SELECT a * 2'"],
  `SELECT to_regprocedure('cleanup(integer)')::text AS name,
    to_regprocedure('cleanup(int,int)') IS NULL AS extra,
    'cleanup(int)'::regprocedure::oid = to_regprocedure('cleanup(int)')::oid AS same`,
);
queryErrorParity("#1257 a direct cast stays strict", [], "SELECT 'no_routine(text)'::regprocedure");
queryErrorParity("#1257 lookup requires a text argument", [], "SELECT to_regprocedure(123)");

test("#1257 lookup follows each snapshot fork's catalog, including after DROP", () => {
  const db = new Database({ statementCacheSize: 8 });
  db.exec(create);
  const seed = db.snapshot();
  const a = seed.open();
  const b = seed.open();
  const statement = a.prepare(probe);
  expect(statement.all()).toEqual([{ absent: false }]);
  a.exec("DROP FUNCTION public.optional_cleanup(text)");
  expect(statement.all()).toEqual([{ absent: true }]);
  expect(b.query(probe)).toEqual([{ absent: false }]);
  expect(seed.open().query(probe)).toEqual([{ absent: false }]);
});
