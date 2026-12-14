import { parity, queryErrorParity } from "../helpers.ts";

const setup = ["CREATE TABLE items (id int PRIMARY KEY)", "INSERT INTO items VALUES (1)"];

for (const tokens of ["'1','invalid','9999999999'", "'invalid','9999999999','1'", "'9999999999','1','invalid'"]) {
  parity(
    `#1220 JOIN respects nested CASE cast guards for ${tokens}`,
    setup,
    `SELECT id FROM unnest(ARRAY[${tokens}]) AS r(token)
     JOIN items ON id = CASE WHEN r.token ~ '^[0-9]{1,10}$' THEN
       CASE WHEN r.token::bigint <= 2147483647 THEN r.token::integer END
     END`,
  );
}

queryErrorParity(
  "#1220 a selected nested CASE still raises an invalid cast",
  setup,
  `SELECT id FROM unnest(ARRAY['invalid']) AS r(token)
   JOIN items ON id = CASE WHEN r.token IS NOT NULL THEN
     CASE WHEN r.token::bigint <= 2147483647 THEN r.token::integer END
   END`,
);

queryErrorParity(
  "#1220 an unselected nested CASE still requires a boolean condition",
  setup,
  "SELECT CASE WHEN id = 1 THEN 1 ELSE CASE WHEN id THEN 2 END END FROM items",
);

parity(
  "#1220 later WHEN conditions and boolean results stay guarded",
  setup,
  `SELECT id FROM unnest(ARRAY['invalid', '1']) AS r(token)
   JOIN items ON CASE WHEN r.token = 'invalid' THEN false
     WHEN r.token::bigint = id THEN r.token::integer > 0 AND id = 1
     ELSE false END`,
);
