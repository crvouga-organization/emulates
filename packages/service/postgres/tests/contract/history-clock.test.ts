import { expect, test } from "bun:test";
import { Database } from "../../src/index.ts";
import { systemClock } from "../../src/runtime/clock.ts";

test("checkout and reset can keep a moving clock across leases", () => {
  let time = Date.UTC(2025, 0, 1);
  const db = new Database().snapshot().openWithClock(() => new Date(time));
  db.query("create table events (created timestamptz default now())");
  const point = db.record();
  const read = () => db.query("select now() as t")[0]?.t;
  const original = read();
  time += 60_000;
  db.checkout(point.id, "main", { retainClock: true });
  time -= 120_000;
  expect(read()).toEqual("2024-12-31 23:59:00+00");
  time += 180_000;
  expect(db.query("select transaction_timestamp() as t")[0]?.t).toEqual("2025-01-01 00:02:00+00");
  expect(db.query("insert into events default values returning created")[0]?.created).toEqual("2025-01-01 00:02:00+00");
  db.reset({ retainClock: true });
  time += 60_000;
  expect(read()).toEqual("2025-01-01 00:03:00+00");
  db.checkout(point.id);
  time += 60_000;
  expect(read()).toEqual(original);
});

test("a forward jump only affects the system clock that observed it", () => {
  const first = systemClock();
  const second = systemClock();
  const now = Date.now;
  const future = now() + 86_400_000;
  try {
    Date.now = () => future;
    first();
  } finally {
    Date.now = now;
  }
  expect(first().getTime()).toBeGreaterThanOrEqual(future);
  expect(second().getTime()).toBeLessThan(future);
});
