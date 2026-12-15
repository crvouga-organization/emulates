import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";
import { errorParity, parityTyped, sequenceParity } from "../helpers.ts";

// #1277 gin_clean_pending_list(regclass) → bigint (PostgreSQL 18 docs, "Index Maintenance Functions";
// src/backend/access/gin/ginfast.c). The engine keeps no pending list, so a GIN index has nothing to
// move and the function returns 0, which is also what PostgreSQL returns for an empty or `fastupdate =
// off` index (the only states compared here: a populated pending list can free pages there).

const setup = [
  "CREATE TABLE documents (id int PRIMARY KEY, body jsonb, words tsvector)",
  "CREATE INDEX documents_body_gin ON documents USING gin (body)",
  "CREATE INDEX documents_words_gin ON documents USING gin (words) WITH (fastupdate = off)",
  "CREATE INDEX documents_id_btree ON documents (id)",
];

parityTyped(
  "#1277 gin_clean_pending_list on a GIN index returns bigint 0",
  setup,
  "SELECT pg_catalog.gin_clean_pending_list('documents_body_gin'::regclass) AS cleaned",
);
parityTyped(
  "#1277 gin_clean_pending_list on a fastupdate = off GIN index after writes returns 0",
  [...setup, `INSERT INTO documents VALUES (1, '{"a": 1}', to_tsvector('simple', 'one two'))`],
  "SELECT gin_clean_pending_list('documents_words_gin') AS cleaned",
);
parityTyped(
  "#1277 gin_clean_pending_list(NULL) is NULL (strict)",
  setup,
  "SELECT gin_clean_pending_list(NULL) AS cleaned, gin_clean_pending_list(NULL::regclass) AS typed",
);
parityTyped(
  "#1277 gin_clean_pending_list over every GIN index of a table",
  setup,
  `SELECT c.relname, gin_clean_pending_list(c.oid) AS cleaned
   FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid JOIN pg_am a ON a.oid = c.relam
   WHERE i.indrelid = 'documents'::regclass AND a.amname = 'gin' ORDER BY c.relname`,
);
sequenceParity("#1277 PERFORM gin_clean_pending_list inside a DO block", setup, [
  {
    sql: "DO $$ BEGIN PERFORM pg_catalog.gin_clean_pending_list('documents_body_gin'::regclass); END $$",
  },
  { sql: "SELECT count(*)::int AS n FROM documents", query: true },
]);

errorParity(
  "#1277 gin_clean_pending_list on a btree index",
  setup,
  "SELECT gin_clean_pending_list('documents_id_btree'::regclass)",
);
errorParity("#1277 gin_clean_pending_list on a table", setup, "SELECT gin_clean_pending_list('documents'::regclass)");
errorParity(
  "#1277 gin_clean_pending_list on a missing relation",
  setup,
  "SELECT gin_clean_pending_list('missing_index'::regclass)",
);
errorParity(
  "#1277 gin_clean_pending_list on an oid that names no relation",
  setup,
  "SELECT gin_clean_pending_list(987654::oid::regclass)",
);

const failure = (sql: string): { sqlState?: string; message?: string } => {
  const db = new Database();
  for (const statement of setup) db.exec(statement);
  try {
    db.query(sql);
  } catch (error) {
    return { sqlState: (error as { sqlState?: string }).sqlState, message: (error as Error).message };
  }
  return {};
};

test("#1277 PostgreSQL's messages and SQLSTATEs for what is not a GIN index", () => {
  // ginfast.c: relkind != RELKIND_INDEX || relam != GIN_AM_OID → 42809 "\"%s\" is not a GIN index"
  expect(failure("SELECT gin_clean_pending_list('documents_id_btree'::regclass)")).toEqual({
    sqlState: "42809",
    message: '"documents_id_btree" is not a GIN index',
  });
  // index_open → validate_relation_kind (indexam.c) → 42809 "\"%s\" is not an index"
  expect(failure("SELECT gin_clean_pending_list('documents'::regclass)")).toEqual({
    sqlState: "42809",
    message: '"documents" is not an index',
  });
  expect(failure("SELECT gin_clean_pending_list('missing_index'::regclass)")).toEqual({
    sqlState: "42P01",
    message: 'relation "missing_index" does not exist',
  });
  // relation_open on an oid that names no relation → XX000 "could not open relation with OID %u"
  expect(failure("SELECT gin_clean_pending_list(987654::oid::regclass)")).toEqual({
    sqlState: "XX000",
    message: "could not open relation with OID 987654",
  });
});
