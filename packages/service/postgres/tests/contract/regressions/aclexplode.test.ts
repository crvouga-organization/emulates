import { errorParity, parity } from "../helpers.ts";

const table = ["CREATE TABLE t(id int)"];
const expand = `FROM pg_catalog.pg_class c
  CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) g
  WHERE c.relname = 't'`;

parity(
  "#1221 pg_type links aclitem and its array",
  [],
  "SELECT oid, typname, typelem, typarray, typlen FROM pg_type WHERE typname IN ('aclitem', '_aclitem') ORDER BY oid",
);
parity(
  "#1221 relacl has the PostgreSQL ACL array type even before a grant",
  table,
  "SELECT pg_typeof(relacl)::text AS acl_type, relacl IS NULL AS unset FROM pg_class WHERE relname = 't'",
);
parity("#1221 null relation ACL yields no privileges", table, `SELECT g.* ${expand}`);
parity(
  "#1221 aclexplode exposes owner and PUBLIC grants",
  [...table, "GRANT SELECT ON t TO PUBLIC"],
  `SELECT g.grantor, g.grantee, g.privilege_type, g.is_grantable ${expand} ORDER BY 2, 3`,
);
parity(
  "#1221 grant options apply separately to each privilege",
  [
    ...table,
    'CREATE ROLE "read=write"',
    'GRANT SELECT ON t TO "read=write" WITH GRANT OPTION',
    'GRANT UPDATE ON t TO "read=write"',
  ],
  `SELECT pg_get_userbyid(g.grantee) AS recipient, g.privilege_type, g.is_grantable ${expand} ORDER BY 1, 2`,
);
errorParity(
  "#1221 aclexplode rejects text arrays",
  [],
  "SELECT * FROM aclexplode(ARRAY['=r/postgres']::text[])",
  "undefined_function",
);

parity(
  "#1221 typed ACL literal expands one row per privilege",
  [],
  "SELECT * FROM aclexplode('{=r/postgres,postgres=aw*/postgres}'::aclitem[])",
);
errorParity("#1221 zero-dimensional ACL array", [], "SELECT * FROM aclexplode('{}'::aclitem[])");
errorParity("#1221 null entry in ACL array", [], "SELECT * FROM aclexplode('{NULL}'::aclitem[])");
