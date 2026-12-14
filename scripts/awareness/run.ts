import { mkdir, mkdtemp, rename } from "node:fs/promises"
import { join } from "node:path"
import { evidence } from "./evidence.ts"
import { downloads } from "./metrics.ts"
import { research } from "./research.ts"

// Isolate each run. A failed step cannot overwrite the previous recording or report.
const root = ".awareness"
await mkdir(root, { recursive: true })
const out = await mkdtemp(join(root, `${new Date().toISOString().slice(0, 10)}-`))
const report = ["# Mockingbird adoption", "", new Date().toISOString(), ""]
const failures: string[] = []
async function step(name: string, action: () => Promise<string>) {
  report.push(`## ${name}`, "")
  try {
    report.push(await action(), "")
  } catch (error) {
    failures.push(name)
    report.push("Unavailable. See the local run output.", "")
    console.error(name, error)
  }
}

async function run(script: string, ...args: string[]) {
  const child = Bun.spawn([process.execPath, `scripts/awareness/${script}.ts`, ...args], {
    stdout: "pipe",
    stderr: "inherit",
  })
  const output = await new Response(child.stdout).text()
  if ((await child.exited) !== 0) throw new Error(`${script} failed`)
  return output
}

await step("Documented adoption", async () => {
  const counts = await evidence()
  return [
    "Counts reflect recorded independent projects only. Missing evidence does not imply zero actual users.",
    `Integrations ${counts.integrations}/10 · confirmed at 14+ days ${counts.retained}/5 · public CI ${counts.ci}/3`,
  ].join("\n\n")
})

await step("Distribution queue", async () => {
  await run("content/generate", join(out, "content"))
  const { drafts } = await Bun.file(join(out, "content/manifest.json")).json()
  if (!drafts.length) throw new Error("No drafts")
  const links = []
  for (const item of drafts) {
    if (!(await Bun.file(join(out, "content", item.file)).exists())) throw new Error(item.file)
    links.push(`- ${item.channel} · [${item.title}](content/${item.file})`)
  }
  return ["Generated drafts. No deliveries.", "", ...links].join("\n")
})

await step("Postgres microbenchmark", async () => {
  const json = await run("benchmark", ...(process.argv.includes("--docker") ? ["--docker"] : []))
  const data = JSON.parse(json)
  if (data.schemaVersion !== 1 || data.results.length < 2) throw new Error("Missing comparison")
  await Bun.write(join(out, "benchmark.json"), json)
  return [
    "[Raw results and methodology](benchmark.json). These timings do not measure an E2E suite.",
    ...data.results.map(
      (entry: { name: string; startupMs: number; workloadMs: number }) =>
        `${entry.name} • setup ${entry.startupMs.toFixed(2)} ms • SQL workload ${entry.workloadMs.toFixed(2)} ms`,
    ),
    ...data.limitations,
  ].join("\n\n")
})

await step("Example verification", async () => {
  const build = await Bun.build({
    entrypoints: ["scripts/awareness/examples/demo.ts"],
    target: "bun",
    naming: "checkout.mjs",
    outdir: out,
  })
  if (!build.success) throw new AggregateError(build.logs)
  const video = join(out, "demo.webm")
  const log = await run("examples/verify", "--record", video)
  if (!Bun.file(video).size) throw new Error("Missing recording")
  await Bun.write(join(out, "verification.txt"), log)
  return "[Standalone demo](checkout.mjs) · [Recording](demo.webm) · [Verification output](verification.txt)"
})

if (!process.argv.includes("--offline")) {
  await step("Public conversations", async () => {
    const data = await research()
    await Bun.write(join(out, "research.json"), JSON.stringify(data, null, 2))
    return [
      "Private reading list from the past 14 days. These matches do not establish demand or adoption.",
      ...data.unavailable.map((item) => `Unavailable • ${item}`),
      ...data.findings.map((item) => `- [${item.topic}](${item.url}) • ${item.date}`),
    ].join("\n")
  })
  await step("Weekly npm downloads", async () => {
    const data = await downloads()
    await Bun.write(join(out, "downloads.json"), JSON.stringify(data, null, 2))
    const { start, split, end } = data.window
    const table = [
      `Two weeks from ${start} through ${end} UTC. The second starts ${split}.`,
      "Downloads include reinstalls and automation. They do not identify users or retention.",
      "",
      "| Package | Previous | Current |",
      "| --- | ---: | ---: |",
      ...data.results.map(
        ({ name, url, counts, status }) =>
          `| [${name}](${url}) | ${counts?.previous ?? "—"} | ${counts?.current ?? status} |`,
      ),
    ]
    return table.join("\n")
  })
}

await Bun.write(join(out, "report.md"), report.join("\n"))
const tmp = join(out, "pointer")
await Bun.write(tmp, `${out}\n`)
await rename(tmp, join(root, "latest"))
console.log(join(out, "report.md"))
if (failures.length) {
  console.error("Incomplete steps", failures)
  process.exitCode = 1
}
