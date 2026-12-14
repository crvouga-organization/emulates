import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { launch } from "../../../sites/storybook/scripts/stories.ts"
import { start } from "./demo.ts"

type Browser = Awaited<ReturnType<typeof launch>>
type Page = Awaited<ReturnType<Browser["newPage"]>>

const args = Bun.argv.slice(2)
if (args.length && (args.length !== 2 || args[0] !== "--record" || !args[1]?.endsWith(".webm"))) {
  throw new Error("Usage: bun verify.ts [--record output.webm]")
}
const output = args[1] && resolve(args[1])
const size = { width: 1280, height: 720 }

async function check(page: Page, paid: boolean) {
  await page.locator(paid ? "#buy:disabled" : "#buy:enabled").waitFor()
  await page.locator("#reset:enabled").waitFor()
  const expected = paid
    ? ["1", "9", "succeeded", "1", "Receipt for $12.00"]
    : ["0", "10", "—", "0", ""]
  assert.deepEqual(await page.locator("output, #receipt").allTextContents(), expected)
}

type WorkerState = { host: string; values: string[] }
type Scene = {
  stage: string
  title: string
  detail: string
  status: "RUN" | "PASS" | "FAIL"
  line: string
  workers: WorkerState[]
}

async function snapshot(page: Page) {
  return {
    host: new URL(page.url()).host,
    values: await page.locator("output, #receipt").allTextContents(),
  }
}

async function verify() {
  const temp = await mkdtemp(join(tmpdir(), "mockingbird-"))
  const servers = []
  const browser = await launch()
  try {
    servers.push(...(await Promise.all([start(), start()])))
    const [a, b] = servers.map((server) => server.url.href)
    assert(a && b && a !== b)
    const report = output
      ? await browser.newPage({ viewport: size, recordVideo: { dir: temp, size } })
      : null
    if (report) await report.setContent(await Bun.file(join(import.meta.dir, "report.html")).text())
    const left = await browser.newPage()
    const right = await browser.newPage()
    const tabs = [left, right]
    const blocked: string[] = []
    for (const tab of tabs) {
      tab.setDefaultTimeout(8000)
      await tab.route("**/*", (route) => {
        const url = new URL(route.request().url())
        if (url.origin === new URL(a).origin || url.origin === new URL(b).origin) {
          return route.continue()
        }
        blocked.push(url.hostname)
        return route.abort()
      })
    }

    let stage = "01 / 03   Shared state"
    async function show(
      title: string,
      detail: string,
      status: Scene["status"],
      line: string,
      ms: number,
    ) {
      if (!report) return
      const scene: Scene = {
        stage,
        title,
        detail,
        status,
        line,
        workers: await Promise.all(tabs.map(snapshot)),
      }
      await report.evaluate(
        (data) => window.dispatchEvent(new CustomEvent("snapshot", { detail: data })),
        scene,
      )
      if (ms) await report.waitForTimeout(ms)
    }
    async function click(tab: Page, action: "buy" | "reset") {
      await tab.locator(`#${action}`).click()
      await check(tab, action === "buy")
    }

    // Negative control. The app and test sequence are identical. Only B's URL changes.
    for (const isolated of [false, true]) {
      if (isolated) stage = "02 / 03   Isolated state"
      await Promise.all([left.goto(a), right.goto(isolated ? b : a)])
      await Promise.all(tabs.map((tab) => check(tab, false)))
      if (isolated)
        await show(
          "Give each test its own Mockingbird stack.",
          "Each app starts four emulators in memory. The two tests now use different local ports.",
          "RUN",
          "const stacks = await Promise.all([start(), start()])",
          3300,
        )
      await click(left, "buy")
      await right.reload()
      await check(right, !isolated)
      await show(
        isolated
          ? "Same checkout. Only A sees the order."
          : "Two checkout tests share one database.",
        isolated
          ? "B starts with its own empty database, full stock and empty inbox."
          : "A placed one order. B hasn’t placed any, but its inbox already contains A’s receipt.",
        "RUN",
        "A  →  POST /checkout      B  →  GET /state",
        3000,
      )
      await click(right, "reset")
      await left.reload()
      await check(left, isolated)
      const count = (await snapshot(left)).values[0]
      const passed = count === "1"
      assert.equal(passed, isolated)
      console.log(isolated ? "Isolated" : "Shared", "A orders after B reset", count)
      await show(
        passed ? "B resets. A keeps its order." : "B’s cleanup deletes A’s order.",
        passed
          ? "The payment, stock count and receipt in A also survived the reset."
          : "B reset the shared environment. A reloaded the order and found an empty database.",
        passed ? "PASS" : "FAIL",
        `A after B.reset()    expected 1 order    received ${count}`,
        3500,
      )
    }

    stage = "03 / 03   Parallel run"
    const trials = 10
    const parallel = async (completed: number, state: string) =>
      show(
        "Run both checkouts in parallel.",
        "Same item, same email address, two independent stacks.",
        "RUN",
        `${completed} / ${trials * 2} checkouts verified   ·   ${state}`,
        0,
      )
    await parallel(0, "Starting")
    const startTime = performance.now()
    for (let i = 0; i < trials; i++) {
      await Promise.all(tabs.map((tab) => click(tab, "reset")))
      await parallel(i * 2, "Reset complete")
      await Promise.all(tabs.map((tab) => click(tab, "buy")))
      await parallel((i + 1) * 2, "Orders verified")
    }
    const elapsed = performance.now() - startTime
    assert.deepEqual(blocked, [])
    const result = `${trials * 2} checkouts in ${(elapsed / 1000).toFixed(2)} s`
    console.log(result)
    await show(
      `${result}.`,
      "Two browser sessions, ten runs each. Timing includes resets and assertions after startup.",
      "PASS",
      "20 / 20 verified    ·    orders, stock, payment, receipt",
      4000,
    )
    if (report && output) {
      const video = report.video()
      await report.close()
      assert(video)
      await mkdir(dirname(output), { recursive: true })
      await video.saveAs(output)
      assert(Bun.file(output).size > 0)
    }
  } finally {
    for (const server of servers) server.stop(true)
    await browser.close()
    await rm(temp, { recursive: true, force: true })
  }
}

await verify()
