import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"

type SpecConfig = {
  name: string
  tla: string
  cfg: string
  invariants: string[]
  apalacheLength: number
}

const root = resolve(import.meta.dirname, "..")

const SPECS: SpecConfig[] = [
  {
    name: "FleetArchiveLifecycle",
    tla: join(root, "sites/fleet/formal/FleetArchiveLifecycle.tla"),
    cfg: join(root, "sites/fleet/formal/FleetArchiveLifecycle.cfg"),
    invariants: [
      "NoLostCommittedData",
      "NoResurrection",
      "PermanentNeverExpires",
      "R2AccountingNonNegative",
      "R2NeverUnderCountsLive",
      "R2AccountingExactWhenQuiescent",
      "BudgetMatchesSqlState",
    ],
    apalacheLength: 5,
  },
  {
    name: "TcpHibernationCredits",
    tla: join(root, "sites/fleet/formal/TcpHibernationCredits.tla"),
    cfg: join(root, "sites/fleet/formal/TcpHibernationCredits.cfg"),
    invariants: [
      "CreditConservation",
      "SingleSavedCreditHolder",
      "NoUnbudgetedMessage",
      "NoZombieServer",
      "BoundedSockets",
    ],
    apalacheLength: 5,
  },
  {
    name: "EdgeMissGate",
    tla: join(root, "sites/fleet/formal/EdgeMissGate.tla"),
    cfg: join(root, "sites/fleet/formal/EdgeMissGate.cfg"),
    invariants: [
      "NoBurstAmplification",
      "ConfirmedMissRetainsToken",
      "ExactProbeHoldCount",
      "NoProbeHijack",
      "NoHitMissContradiction",
    ],
    apalacheLength: 5,
  },
  {
    name: "PostgresDurability",
    tla: join(root, "sites/fleet/formal/PostgresDurability.tla"),
    cfg: join(root, "sites/fleet/formal/PostgresDurability.cfg"),
    invariants: [
      "DurableBeforeAck",
      "HashChainIntegrity",
      "NoCrossPartitionClobber",
      "ChunkLayoutConsistency",
      "NoWipedColdCache",
      "NoStaleWriteState",
    ],
    apalacheLength: 5,
  },
  {
    name: "WorkspaceMergeDurability",
    tla: join(root, "packages/service/postgres/formal/WorkspaceMergeDurability.tla"),
    cfg: join(root, "packages/service/postgres/formal/WorkspaceMergeDurability.cfg"),
    invariants: ["JournalReplayEquivalence", "UniqueDurableIds", "NoLostUpdates"],
    apalacheLength: 5,
  },
]

function findMiseBinary(pkgDir: string, relativePaths: string[]): string | undefined {
  const base = join(homedir(), ".local/share/mise/installs", pkgDir)
  if (!existsSync(base)) return undefined
  const versions = readdirSync(base).sort().reverse()
  for (const version of versions) {
    for (const rel of relativePaths) {
      const candidate = join(base, version, rel)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

function findTla2Tools(): string | undefined {
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: standalone formal verification script outside turbo
  const env = process.env.TLA2TOOLS_JAR
  if (env && existsSync(env)) return env
  return findMiseBinary("http-tla2tools", ["tla2tools.jar", "lib/tla2tools.jar"])
}

function findApalache(): string | undefined {
  // biome-ignore lint/suspicious/noUndeclaredEnvVars: standalone formal verification script outside turbo
  const env = process.env.APALACHE_MC
  if (env && existsSync(env)) return env
  return findMiseBinary("http-apalache", ["bin/apalache-mc"])
}

function runCommand(cmd: string[]): { code: number; output: string; elapsedMs: number } {
  const start = Date.now()
  const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" })
  const stdout = new TextDecoder().decode(proc.stdout)
  const stderr = new TextDecoder().decode(proc.stderr)
  return {
    code: proc.exitCode,
    output: `${stdout}\n${stderr}`,
    elapsedMs: Date.now() - start,
  }
}

const tlcOnly = process.argv.includes("--tlc-only")
const tlcJar = findTla2Tools()
if (!tlcJar) {
  console.error("Missing tla2tools.jar. Set TLA2TOOLS_JAR or install http-tla2tools via mise.")
  process.exit(1)
}
const apalacheBin = tlcOnly ? undefined : findApalache()
const scratch = mkdtempSync(join(tmpdir(), "emulates-formal-"))

type Row = {
  name: string
  states: string
  distinct: string
  tlc: string
  apalache: string
}

const rows: Row[] = []
let failed = false

try {
  for (const spec of SPECS) {
    const tlcDir = join(scratch, `tlc-${spec.name}`)
    console.log(`Checking ${spec.name} with TLC...`)
    const tlc = runCommand([
      "java",
      "-Xmx1g",
      "-XX:+UseParallelGC",
      "-cp",
      tlcJar,
      "tlc2.TLC",
      "-workers",
      "2",
      "-cleanup",
      "-metadir",
      tlcDir,
      "-config",
      spec.cfg,
      spec.tla,
    ])
    const counts = /(\d+) states generated, (\d+) distinct states found/.exec(tlc.output)
    const tlcStatus =
      tlc.code === 0 ? `PASS (${(tlc.elapsedMs / 1000).toFixed(1)}s)` : `FAIL (exit ${tlc.code})`
    if (tlc.code !== 0) {
      failed = true
      console.error(tlc.output)
    }

    let apalacheStatus = tlcOnly ? "SKIP" : "N/A"
    if (apalacheBin) {
      const apalacheDir = join(scratch, `apalache-${spec.name}`)
      console.log(`Checking ${spec.name} with Apalache (length=${spec.apalacheLength})...`)
      const apalache = runCommand([
        apalacheBin,
        "check",
        `--out-dir=${apalacheDir}`,
        `--inv=${spec.invariants.join(",")}`,
        `--length=${spec.apalacheLength}`,
        spec.tla,
      ])
      apalacheStatus =
        apalache.code === 0
          ? `PASS (${(apalache.elapsedMs / 1000).toFixed(1)}s)`
          : `FAIL (exit ${apalache.code})`
      if (apalache.code !== 0) {
        failed = true
        console.error(apalache.output)
      }
    }

    rows.push({
      name: spec.name,
      states: counts?.[1] ?? "?",
      distinct: counts?.[2] ?? "?",
      tlc: tlcStatus,
      apalache: apalacheStatus,
    })
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

console.log("")
console.log("Formal Verification Summary")
console.log("---------------------------")
for (const row of rows) {
  console.log(
    `${row.name.padEnd(26)} states=${row.states.padStart(7)} distinct=${row.distinct.padStart(7)}  TLC=${row.tlc.padEnd(14)} Apalache=${row.apalache}`,
  )
}

if (failed) process.exit(1)
