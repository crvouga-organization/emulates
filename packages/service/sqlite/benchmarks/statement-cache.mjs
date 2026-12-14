// Run with Node after bun run build. Timings are descriptive, never a CI threshold.
import assert from "node:assert/strict";
import { Database } from "../dist/index.js";

const sql = "SELECT n FROM t WHERE id = ?";
function fixture(statementCacheSize) {
  const db = new Database({ statementCacheSize });
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, n INTEGER); INSERT INTO t VALUES(1,3),(2,5)");
  return db;
}

const plain = fixture(0);
const cached = fixture(32);
const statement = plain.prepare(sql);
const cases = {
  disabled: (id) => plain.prepare(sql).all(id)[0].n,
  enabled: (id) => cached.prepare(sql).all(id)[0].n,
  retained: (id) => statement.all(id)[0].n,
};
function batch(read) {
  let sum = 0;
  const start = performance.now();
  for (let i = 0; i < 10_000; i++) sum += read(1 + (i % 2));
  const ms = performance.now() - start;
  assert.equal(sum, 40_000);
  return ms;
}
function median(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  return Number(sorted[Math.floor(sorted.length / 2)].toFixed(2));
}

console.log(process.version, "10,000 alternating lookups, ms");
const entries = Object.entries(cases);
const first = Object.fromEntries(entries.map(([name, read]) => [name, batch(read)]));
const warm = { disabled: [], enabled: [], retained: [] };
for (let i = 0; i < 7; i++) {
  for (const [name, read] of i % 2 ? entries.toReversed() : entries) warm[name].push(batch(read));
}
console.table(entries.map(([name]) => ({ name, first: first[name].toFixed(2), warmMedian: median(warm[name]) })));

const snapshot = cached.snapshot();
const samples = { cold: { open: [], first: [] }, warm: { open: [], first: [] } };
for (let i = 0; i < 1000; i++) {
  for (const mode of i % 2 ? ["cold", "warm"] : ["warm", "cold"]) {
    const start = performance.now();
    const fork = mode === "cold" ? snapshot.open({ statementCacheSize: 32 }) : snapshot.open();
    const opened = performance.now();
    const n = fork.prepare(sql).all(1 + (i % 2))[0].n;
    const queried = performance.now();
    assert.equal(n, i % 2 ? 5 : 3);
    samples[mode].open.push(1000 * (opened - start));
    samples[mode].first.push(1000 * (queried - opened));
    fork.close();
  }
}
console.log("1,000 forks per mode, median microseconds");
console.table(Object.entries(samples).map(([name, times]) => ({
  name, open: median(times.open), firstLookup: median(times.first),
})));
