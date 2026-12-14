// Run with Node after building the package. Timings are observations, never gates.
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { Database } from "../dist/index.js";

const sql = "SELECT n FROM t WHERE id = $1";
const count = 10_000;
function make(size) {
  const db = new Database({ statementCacheSize: size });
  db.exec("CREATE TABLE t (id int PRIMARY KEY, n int); INSERT INTO t VALUES (1,3), (2,5)");
  return db;
}
function measure(read) {
  let sum = 0;
  const start = performance.now();
  for (let i = 0; i < count; i++) sum += read(1 + (i % 2));
  const elapsed = performance.now() - start;
  assert.equal(sum, 40000);
  return elapsed;
}
function median(ms) {
  return ms.toSorted((a, b) => a - b)[Math.floor(ms.length / 2)];
}
const uncached = make(0);
const cached = make(32);
const held = uncached.prepare(sql);
const paths = [
  ["uncached", (id) => uncached.query(sql, [id])[0].n],
  ["cached", (id) => cached.query(sql, [id])[0].n],
  ["retained", (id) => held.all(id)[0].n],
];
console.log(process.version, process.platform, process.arch);
const first = paths.map(([, read]) => measure(read));
const samples = paths.map(() => []);
for (let pass = 0; pass < 5; pass++) {
  for (let i = 0; i < paths.length; i++) {
    const index = (i + pass) % paths.length;
    samples[index].push(measure(paths[index][1]));
  }
}
for (const [index, [label]] of paths.entries()) {
  console.log(label, "ms/10000 first pass", first[index].toFixed(1), "warm median", median(samples[index]).toFixed(1));
}

function forks(seed) {
  const open = [];
  const query = [];
  let sum = 0;
  for (let i = 0; i < 1000; i++) {
    const start = performance.now();
    const db = seed.open();
    const ready = performance.now();
    sum += db.query(sql, [1 + (i % 2)])[0].n;
    const end = performance.now();
    open.push((ready - start) * 1000);
    query.push((end - ready) * 1000);
    db.close();
  }
  assert.equal(sum, 4000);
  return [median(open), median(query)].map((x) => x.toFixed(2));
}
for (const [name, db] of [
  ["uncached", uncached],
  ["cached", cached],
]) {
  console.log(name, "median µs/fork [open, first query]", forks(db.snapshot()));
}

// Keep the family alive while dropping a child and caller-owned bytes.
if (global.gc) {
  const seed = cached.snapshot();
  function release() {
    const db = seed.open();
    const bytes = new Uint8Array(1024);
    db.query("SELECT $1::bytea AS payload", [bytes]);
    db.close();
    return [new WeakRef(db), new WeakRef(bytes)];
  }
  const refs = release();
  for (let i = 0; i < 3; i++) {
    await setImmediate();
    global.gc();
  }
  console.log(
    "collected [database, bytes]",
    refs.map((ref) => ref.deref() === undefined),
  );
  assert.equal(seed.open().query(sql, [1])[0].n, 3);
}
