/**
 * The recipes under `docs/` are complete tests a reader copies. Run each one as written, against
 * the built packages: `emulates/<name>` resolves to its workspace package, a vendor SDK to the
 * copy that service tests with, and `vitest` to Bun's compatible runner.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CHECKOUT } from "../src/lib/quick-start.ts"

const root = join(import.meta.dir, "../../..")
const guide = (name: string) => readFileSync(join(root, `docs/${name}.md`), "utf8")
const blocks = (markdown: string) =>
  [...markdown.matchAll(/```ts\n([\s\S]*?)```/g)].map(([, code]) => code as string)

const work = mkdtempSync(join(tmpdir(), "emulates-recipes-"))
afterAll(() => rmSync(work, { recursive: true, force: true }))

/** Rewrite each package import to the absolute path of the workspace's own copy. */
function resolveImports(code: string): string {
  const service = /from "emulates\/([a-z0-9-]+)/.exec(code)?.[1]
  if (!service) throw new Error("the example imports no emulator")
  const from = join(root, "packages/service", service)
  return code.replace(/from "([^".][^"]*)"/g, (_, name: string) => {
    if (name === "vitest") return 'from "bun:test"'
    const found = name.startsWith("emulates/")
      ? name.replace(/^emulates\//, "@crvouga/emulates-service-")
      : name
    return `from ${JSON.stringify(Bun.resolveSync(found, from))}`
  })
}

async function run(name: string, code: string) {
  const file = join(work, `${name}.test.ts`)
  writeFileSync(file, resolveImports(code))
  const child = Bun.spawn([process.execPath, "test", file], {
    cwd: work,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect([child.exitCode, child.exitCode === 0 ? "" : `${out}${err}`]).toEqual([0, ""])
}

describe("the recipes run as written", () => {
  for (const name of [
    "GETTING_STARTED",
    "SEED_DATA",
    "PARALLEL_POSTGRES",
    "STRIPE_WEBHOOKS_LOCALLY",
    "S3_WITHOUT_AWS",
  ])
    test(name, async () => {
      const example = blocks(guide(name)).find((code) => code.includes('from "vitest"'))
      if (!example) throw new Error(`docs/${name}.md has no test`)
      await run(name, example)
    }, 30_000)

  test("DISPOSABLE_DEMO", async () => {
    const example = blocks(guide("DISPOSABLE_DEMO"))[0]
    if (!example) throw new Error("docs/DISPOSABLE_DEMO.md has no example")
    writeFileSync(join(work, "demo.ts"), resolveImports(example))
    const { handle } = (await import(join(work, "demo.ts"))) as {
      handle(request: Request): Promise<Response>
    }
    const url = "http://demo.test/tasks"
    const titles = async (cookie?: string) => {
      const response = await handle(new Request(url, cookie ? { headers: { cookie } } : {}))
      return ((await response.json()) as { title: string }[]).map((task) => task.title)
    }
    const added = await handle(
      new Request(url, { method: "POST", body: JSON.stringify({ title: "Mine" }) }),
    )
    const cookie = added.headers.get("set-cookie")?.split(";")[0]
    expect(await titles(cookie)).toEqual(["Try the demo", "Mine"])
    expect(await titles()).toEqual(["Try the demo"])
  })
})

test("the checkout recipe shows the code the checkout example runs", () => {
  const recipe = guide("POSTGRES_STRIPE_CHECKOUT")
  for (const step of CHECKOUT.steps)
    expect([step.file, recipe.includes(step.code)]).toEqual([step.file, true])
})
