import { mkdir, mkdtemp, rename } from "node:fs/promises"
import { join } from "node:path"
import { downloads } from "./metrics.ts"

// Isolate each run. A failed step cannot overwrite the previous recording or report.
const root = ".awareness"
await mkdir(root, { recursive: true })
const out = await mkdtemp(join(root, new Date().toISOString().slice(0, 10) + "-"))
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
  const json = await run("benchmark")
  const data = JSON.parse(json)
  if (data.schemaVersion !== 1 || data.results.length < 2) throw new Error("Missing comparison")
  await Bun.write(join(out, "benchmark.json"), json)
  return [
    "[Raw results and methodology](benchmark.json). These timings do not measure an E2E suite.",
    ...data.limitations,
  ].join("\n\n")
})

await step("Example verification", async () => {
  const video = join(out, "demo.webm")
  const log = await run("examples/verify", "--record", video)
  if (!Bun.file(video).size) throw new Error("Missing recording")
  await Bun.write(join(out, "verification.txt"), log)
  return "[Recording](demo.webm) · [Verification output](verification.txt)"
})

if (!process.argv.includes("--offline")) {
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
      ...data.results.map(({ name, url, counts, status }) =>
        `| [${name}](${url}) | ${counts?.previous ?? "—"} | ${counts?.current ?? status} |`,
      ),
    ]
    return table.join("\n")
  })
}

await Bun.write(join(out, "report.md"), report.join("\n"))
const tmp = join(out, "pointer")
await Bun.write(tmp, out + "\n")
await rename(tmp, join(root, "latest"))
console.log(join(out, "report.md"))
if (failures.length) {
  console.error("Incomplete steps", failures)
  process.exitCode = 1
}
