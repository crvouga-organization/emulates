import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("agy stream-json process isolates quota, clock and stalls", async () => {
  const dirs = [mkdtempSync(join(tmpdir(), "agy-")), mkdtempSync(join(tmpdir(), "agy-"))] as const
  function seed(dir: string, now: number, stall = false) {
    writeFileSync(
      join(dir, "fixture.json"),
      JSON.stringify({ now, models: [{ model: "fixture", resetAt: 2000, stall }] }),
    )
  }
  async function run(dir: string, stall = false) {
    const child = spawn(
      "node",
      [
        join(import.meta.dir, "examples/agy.mjs"),
        "--model",
        "fixture",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--json-schema",
        "{}",
        "--disable-slash-commands",
        "--settings",
        "{}",
      ],
      { env: { PATH: process.env.PATH, MOCKINGBIRD_AGY_DIR: dir } },
    )
    let text = ""
    child.stdout.on("data", (chunk) => {
      text += chunk
      if (stall) child.kill()
    })
    child.stdin.end(
      JSON.stringify({ event: "user", message: { content: "private prompt" } }) + "\n",
    )
    const [code] = await once(child, "close")
    return {
      code,
      events: text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    }
  }
  try {
    seed(dirs[0], 0)
    seed(dirs[1], 2000)
    for (let i = 0; i < 2; i++) {
      const quota = await run(dirs[0])
      expect(quota.code).toBe(1)
      expect(quota.events[1].result).toMatchObject({ status_code: 429, retry_after_seconds: 2 })
    }
    const ok = await run(dirs[1])
    expect(ok.code).toBe(0)
    expect(ok.events[1].result).toMatchObject({
      conversation_id: ok.events[0].conversation_id,
      structured_output: { reply: "ok" },
    })
    seed(dirs[0], 2000)
    expect((await run(dirs[0])).code).toBe(0)
    seed(dirs[0], 2000, true)
    expect((await run(dirs[0], true)).events.map((e) => e.event)).toEqual(["init"])
    expect(readFileSync(join(dirs[0], "invocations.ndjson"), "utf8")).toBe(
      '{"model":"fixture"}\n'.repeat(4),
    )
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  }
})
