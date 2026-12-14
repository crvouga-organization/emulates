import { execFileSync } from "node:child_process"
import { cpus } from "node:os"
import { join } from "node:path"
import { Database as Postgres } from "../../packages/service/postgres/dist/index.js"

// Resolve the same PGlite installation used by the Postgres package's parity suite.
const postgresDir = join(import.meta.dir, "../../packages/service/postgres")
const { PGlite } = await import(Bun.resolveSync("@electric-sql/pglite", postgresDir))
const manifest = Bun.resolveSync("@electric-sql/pglite/package.json", postgresDir)
const pglitePackage = await Bun.file(manifest).json()

const samples = 5
const operations = 50

interface Database {
  query: (sql: string) => Promise<unknown[]>
  close?: () => Promise<void>
}

interface Engine {
  name: string
  open: () => Promise<Database>
}

const mockingbird: Engine = {
  name: "Mockingbird PostgreSQL",
  async open() {
    const db = new Postgres()
    return { query: async (sql) => db.query(sql) }
  },
}

const pglite: Engine = {
  name: "PGlite",
  async open() {
    const db = new PGlite()
    return {
      query: async (sql) => (await db.query(sql)).rows,
      close: () => db.close(),
    }
  },
}

async function measure(engine: Engine) {
  const start = performance.now()
  const db = await engine.open()
  try {
    await db.query("CREATE TABLE items (id INTEGER PRIMARY KEY, stock INTEGER NOT NULL)")
    const ready = performance.now()
    for (let id = 1; id <= operations; id++) {
      await db.query(`INSERT INTO items (id, stock) VALUES (${id}, 10)`)
      await db.query(`UPDATE items SET stock = stock - 1 WHERE id = ${id}`)
      const rows = await db.query(`SELECT stock FROM items WHERE id = ${id}`)
      if (rows.length !== 1 || (rows[0] as { stock: number }).stock !== 9) {
        throw new Error(`${engine.name}: incorrect stock for item ${id}`)
      }
    }
    return { startupMs: ready - start, workloadMs: performance.now() - ready }
  } finally {
    await db.close?.()
  }
}

function median(values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)] as number
}

async function run(withDocker: boolean) {
  const engines = [mockingbird, pglite]
  if (withDocker) {
    const { dockerEngine } = await import("./benchmarks/docker.ts")
    engines.push(await dockerEngine(postgresDir))
  }
  const records = engines.map((engine) => ({
    ...engine,
    trials: [] as Awaited<ReturnType<typeof measure>>[],
  }))
  // Warm each implementation once. Alternate order to limit drift from other tasks on the host.
  for (let round = 0; round <= samples; round++) {
    for (const engine of round % 2 ? [...records].reverse() : records) {
      const timing = await measure(engine)
      if (round > 0) engine.trials.push(timing)
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    environment: {
      bun: Bun.version,
      pglite: pglitePackage.version,
      checkout: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: postgresDir,
        encoding: "utf8",
      }).trim(),
      platform: process.platform,
      architecture: process.arch,
      processor: cpus()[0]?.model,
    },
    workload: {
      samples,
      warmups: 1,
      operations,
      startup: "Create an empty in-memory database and one table after module load.",
      operation: "Insert a row, decrement its stock, select and verify the new value.",
      aggregation: "Median milliseconds per trial, excluding teardown.",
    },
    results: records.map(({ name, trials }) => ({
      name,
      startupMs: median(trials.map((trial) => trial.startupMs)),
      workloadMs: median(trials.map((trial) => trial.workloadMs)),
      trials,
    })),
    limitations: [
      withDocker
        ? "Docker setup includes Compose, initdb, readiness and connection. Docker queries use pg over a Unix socket with tmpfs storage. Other engines are in-process."
        : "Single process, sequential queries, in-memory state, no persistence or concurrent clients.",
      "Measures database setup and a small SQL workload, not application E2E speed or SQL compatibility.",
      "Results depend on the machine, runtime, versions and competing workloads.",
    ],
  }
}

if (import.meta.main) {
  console.log(JSON.stringify(await run(process.argv.includes("--docker")), null, 2))
}
