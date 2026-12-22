import { scriptParity } from "../helpers.ts";

const ENDLESS = "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c)";

scriptParity("a recursion without an end gives as many rows as are read", [
  `${ENDLESS} SELECT n FROM c LIMIT 5`,
  `${ENDLESS} SELECT n FROM c LIMIT 3 OFFSET 4`,
  `${ENDLESS} SELECT n * 2 FROM c WHERE n % 3 = 0 LIMIT 4`,
  `${ENDLESS} SELECT * FROM (SELECT n FROM c LIMIT 6) WHERE n > 2`,
  `${ENDLESS} SELECT count(*), sum(n) FROM (SELECT n FROM c LIMIT 100)`,
  `${ENDLESS} SELECT a.n FROM c a LIMIT 2`,
  "WITH RECURSIVE c(n) AS (SELECT 1 UNION SELECT (n + 1) % 7 FROM c) SELECT n FROM c",
  "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT 10 UNION ALL SELECT n + 1 FROM c WHERE n % 5 <> 0) SELECT n FROM c",
  "WITH RECURSIVE c(n, d) AS (SELECT 1, 0 UNION ALL SELECT n * 2, d + 1 FROM c UNION ALL SELECT n * 2 + 1, d + 1 FROM c ORDER BY 2 LIMIT 9) SELECT n FROM c",
]);
