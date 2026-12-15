// Bundle the sources directly so both builds start without injected name helpers.
import { strictEqual } from "node:assert";
import { fileURLToPath } from "node:url";
import { build, version } from "esbuild";

console.log({ node: process.version, esbuild: version });
for (const keepNames of [false, true, true, false]) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    minify: true,
    keepNames,
    write: false,
  });
  const source = Buffer.from(outputFiles[0].contents).toString("base64");
  const { Database } = await import("data:text/javascript;base64," + source);
  const db = new Database();
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, value INTEGER)");
  const insert = db.prepare("INSERT INTO t VALUES (?, ?)");
  for (let i = 0; i < 500; i++) insert.run(i, i % 10);
  const scan = db.prepare("SELECT sum(value) AS total FROM t WHERE value >= ?");
  const times = [];
  for (let pass = 0; pass < 6; pass++) {
    const start = performance.now();
    for (let i = 0; i < 250; i++) strictEqual(scan.get(5).total, 1750);
    if (pass > 0) times.push(performance.now() - start);
  }
  db.close();
  console.log({ keepNames, medianMs: times.sort((a, b) => a - b)[2] });
}
