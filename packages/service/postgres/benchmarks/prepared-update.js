// Run with Node after building the package. Timings are observations, never gates.
import assert from "node:assert/strict";
import { Database } from "../dist/index.js";

console.log(process.version, process.platform, process.arch);
for (const tables of [0, 50, 250, 500, 0]) {
  const db = new Database();
  db.exec(
    "CREATE TABLE target(id int PRIMARY KEY, val int); INSERT INTO target VALUES(1,0); CREATE TABLE other(id int PRIMARY KEY)",
  );
  for (let i = 0; i < tables; i++) db.exec(`CREATE TABLE rel${i}(id int PRIMARY KEY, ref int REFERENCES other(id))`);
  const statement = db.prepare("UPDATE target SET val=$1 WHERE id=1 RETURNING val");
  const times = [];
  for (let pass = 0; pass < 6; pass++) {
    const start = performance.now();
    for (let i = 0; i < 1000; i++) assert.equal(statement.all(i)[0].val, i);
    times.push(+(performance.now() - start).toFixed(1));
  }
  console.log(tables, times);
  db.close();
}
