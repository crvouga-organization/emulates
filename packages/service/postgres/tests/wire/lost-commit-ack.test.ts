import { expect, test } from "bun:test";
import pg from "pg";
import { serve } from "../../src/wire/index.ts";

for (const extended of [false, true]) {
  test(`#1222: lose one successful COMMIT acknowledgement (${extended ? "extended" : "simple"})`, async () => {
    const server = await serve({ port: 0 });
    const a = new pg.Client({ connectionString: server.connectionString, application_name: "writer" });
    const b = new pg.Client({ connectionString: server.connectionString, application_name: "background" });
    a.on("error", () => {}); // pg also emits an error when the socket closes.
    try {
      await Promise.all([a.connect(), b.connect()]);
      const pid = (await a.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await a.query("CREATE TABLE ops (id integer PRIMARY KEY)");
      const insert = "INSERT INTO ops VALUES (42) ON CONFLICT DO NOTHING";
      await a.query("BEGIN");
      await a.query(insert);
      server.fault({ dropCommitAck: extended ? { pid } : { applicationName: "writer" } });
      await b.query("BEGIN");
      await b.query("COMMIT");
      expect((await b.query("SELECT * FROM ops")).rows).toEqual([]);
      const commit = extended ? a.query({ name: "finish", text: "COMMIT" }) : a.query("COMMIT");
      await expect(commit).rejects.toThrow(/connection terminated|ECONNRESET/i);
      expect(server.faultState()).toEqual({ lastDroppedCommitAck: { pid, applicationName: "writer" } });
      expect((await b.query("SELECT * FROM ops")).rows).toEqual([{ id: 42 }]);
      await b.query("BEGIN");
      expect((await b.query(insert)).rowCount).toBe(0);
      await b.query("INSERT INTO ops VALUES (43)");
      await b.query("COMMIT");
      expect((await b.query("SELECT * FROM ops ORDER BY id")).rows).toEqual([{ id: 42 }, { id: 43 }]);
    } finally {
      await Promise.all([a.end(), b.end()]);
      await server.close();
    }
  });
}

test("#1222: failed, rolled back and implicit transactions leave the rule armed until cleared", async () => {
  const server = await serve({ port: 0 });
  const client = new pg.Client({ connectionString: server.connectionString });
  try {
    await client.connect();
    server.fault({ dropCommitAck: true });
    await client.query("COMMIT");
    await client.query("SELECT 1; SELECT 2");
    await client.query("BEGIN");
    await client.query("ROLLBACK");
    await client.query("BEGIN");
    await expect(client.query("SELECT 1/0")).rejects.toMatchObject({ code: "22012" });
    expect((await client.query("COMMIT")).command).toBe("ROLLBACK");
    await client.query("BEGIN");
    server.fault({ failCommit: "40001" });
    await expect(client.query("COMMIT")).rejects.toMatchObject({ code: "40001" });
    expect(server.faultState().dropCommitAck).toBe(true);
    expect(server.faultState().lastDroppedCommitAck).toBeUndefined();
    server.clearFaults();
    expect(server.faultState()).toEqual({});
    await client.query("BEGIN");
    expect((await client.query("COMMIT")).command).toBe("COMMIT");
  } finally {
    await client.end();
    await server.close();
  }
});
