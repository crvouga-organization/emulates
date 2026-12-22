import { expect, test } from "bun:test";
import { Database } from "../../../src/index.ts";

test("a clock may read the database that asks it for the time", () => {
  let years: Database | undefined;
  const db = new Database({
    now: () => {
      const last = years?.query<{ year: number }>("SELECT max(year) AS year FROM years WHERE year < ?", [2100])[0];
      return new Date(Date.UTC(last?.year ?? 2000, 0, 2));
    },
  });
  db.exec("CREATE TABLE years(year INTEGER); INSERT INTO years VALUES (2001), (2010)");
  years = db;
  expect(db.query("SELECT year, date('now') AS today FROM years WHERE year > ? ORDER BY year", [2005])).toEqual([
    { year: 2010, today: "2010-01-02" },
  ]);
  db.query("INSERT INTO years VALUES (strftime('%Y', 'now') + ?)", [1]);
  expect(db.query("SELECT date('now') AS today, count(*) AS n FROM years")).toEqual([{ today: "2011-01-02", n: 3 }]);
});
