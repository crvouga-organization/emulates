import { describe, expect, test } from "bun:test";
import pg from "pg";
import type { Snapshot } from "../../src/api/snapshot.ts";
import { Database } from "../../src/index.ts";
import { serve } from "../../src/wire/index.ts";

type ContextModule = typeof import("../../src/runtime/database-context.ts");

// #1278: a listener given a Database or Snapshot reported `postgres` from current_database() although
// its catalog held only the URL's database. The published 3.27.x builds bundled the main entry and the
// wire entry separately, so the engine's module state existed twice: the wire copy attached the catalog
// context to the database, and the main copy's SQL functions (which a `new Database()` from the main
// entry runs) never saw it.

const supplied: [string, () => Database | Snapshot | undefined][] = [
  ["no database", () => undefined],
  ["a Database", () => new Database()],
  ["a Snapshot", () => new Database().snapshot()],
];

describe("#1278 current_database() of a served Database or Snapshot", () => {
  for (const [label, make] of supplied) {
    test(`the URL's database names itself with ${label}`, async () => {
      const database = make();
      const server = await serve({
        url: "postgresql://postgres@127.0.0.1:0/app",
        ...(database !== undefined ? { database } : {}),
      });
      const client = new pg.Client({ connectionString: `postgresql://postgres@127.0.0.1:${server.port}/app` });
      try {
        await client.connect();
        const { rows } = await client.query(
          "SELECT current_database() AS db, current_catalog AS catalog, (SELECT array_agg(datname::text ORDER BY datname) FROM pg_database) AS names",
        );
        expect(rows).toEqual([{ db: "app", catalog: "app", names: ["app"] }]);
        expect(server.databaseNames()).toEqual(["app"]);
        // The database the server holds reports the same name through the API.
        expect(server.database.query("SELECT current_database() AS db")).toEqual([{ db: "app" }]);
      } finally {
        await client.end().catch(() => undefined);
        await server.close();
      }
    });

    test(`another database name is refused with ${label}`, async () => {
      const database = make();
      const server = await serve({
        url: "postgresql://postgres@127.0.0.1:0/app",
        ...(database !== undefined ? { database } : {}),
      });
      const client = new pg.Client({ connectionString: `postgresql://postgres@127.0.0.1:${server.port}/other` });
      try {
        const error = await client.connect().then(
          () => null,
          (cause: { code?: string }) => cause,
        );
        expect(error?.code).toBe("3D000");
      } finally {
        await client.end().catch(() => undefined);
        await server.close();
      }
    });
  }

  test("the catalog context survives a second copy of the engine's modules", async () => {
    // A bundler (or two installed versions) can load the engine twice; the context attached by one
    // copy must be what the other copy's SQL functions read.
    const copy = (n: number): Promise<ContextModule> =>
      import(`../../src/runtime/database-context.ts?copy=${n}`) as Promise<ContextModule>;
    const [first, second] = [await copy(1), await copy(2)];
    expect(first.databaseCatalogContext).not.toBe(second.databaseCatalogContext);
    const db = new Database();
    first.setDatabaseCatalogContext(db.state, { name: "app", names: () => ["app"] });
    expect(second.databaseCatalogContext(db.state).name).toBe("app");
  });
});
