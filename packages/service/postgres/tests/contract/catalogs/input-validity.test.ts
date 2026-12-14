import { parity, queryErrorParity } from "../helpers.ts";

parity(
  "input validation guards JSONB casts including embedded invalid escapes",
  [],
  String.raw`SELECT s, pg_catalog.pg_input_is_valid(s, 'pg_catalog.jsonb') AS valid,
     CASE WHEN pg_input_is_valid(s, 'jsonb') THEN s::jsonb END AS parsed
   FROM (VALUES ('bad'), ('{}'), ('{"k":"\q"}'), ('{"k":"\u0000"}'), ('{"k":"\\q"}'), (NULL)) AS v(s)`,
);

parity(
  "input validation uses database types, modifiers and strict nulls",
  ["CREATE TYPE mood AS ENUM ('happy', 'sad')", "CREATE DOMAIN positive AS int CHECK (VALUE > 0)"],
  `SELECT pg_input_is_valid('happy', 'public.mood') AS good,
          pg_input_is_valid('unknown', 'mood') AS bad,
          pg_input_is_valid('-1','positive') AS negative,
          pg_input_is_valid('42000000000','integer') AS overflow,
          pg_input_is_valid('1234.567','numeric(7,4)') AS too_large,
          pg_input_is_valid('a', NULL) AS nil`,
);

queryErrorParity("unknown input type raises 42704", [], "SELECT pg_input_is_valid('x', 'missing_type')");

parity(
  "JSONB requires paired surrogate escapes while JSON preserves the input text",
  [],
  String.raw`SELECT pg_input_is_valid(s, 'jsonb') AS binary_valid, pg_input_is_valid(s, 'json') AS text_valid
    FROM (VALUES ('"\ud800"'), ('"\udc00"'), ('"\ud800\udc00"'), ('"\u0000"')) AS v(s)`,
);

queryErrorParity("validation needs two text arguments", [], "SELECT pg_input_is_valid(1, 'int')");
queryErrorParity("serial is not an input type", [], "SELECT pg_input_is_valid('1', 'serial')");
