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

async function show(page: Page, text: string, seconds: number) {
  if (!output) return
  await page.locator("#caption").evaluate((el, value) => {
    el.textContent = value
  }, text)
  await page.waitForTimeout(seconds * 1000)
}

async function verify() {
  const temp = await mkdtemp(join(tmpdir(), "mockingbird-"))
  const servers = []
  const browser = await launch()
  try {
    for (let i = 0; i < 2; i++) servers.push(await start())
    const [a, b] = servers.map((server) => server.url.href)
    assert(a && b && a !== b)
    const page = await browser.newPage({
      viewport: size,
      ...(output ? { recordVideo: { dir: temp, size } } : {}),
    })
    const peer = await browser.newPage()
    const blocked: string[] = []
    for (const tab of [page, peer]) {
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
    await Promise.all([page.goto(a), peer.goto(b)])
    await Promise.all([check(page, false), check(peer, false)])
    await show(page, "Worker A starts with its own database, cache, payment API and inbox.", 7)
    await page.locator("#buy").click()
    await check(page, true)
    await show(
      page,
      "Playwright submitted an order through the app. The Stripe emulator confirmed payment.",
      8,
    )
    await page.reload()
    await check(page, true)
    await show(
      page,
      "Reloading reads the saved order, remaining stock and receipt from the emulators.",
      8,
    )
    await page.goto(b)
    await check(page, false)
    await show(page, "Worker B starts empty. It shares no records with worker A.", 8)
    await page.locator("#buy").click()
    await check(page, true)
    await show(page, "The same checkout passes independently in worker B.", 7)
    await page.locator("#reset").click()
    await check(page, false)
    await show(page, "Reset worker B. All four emulators return to their starting state.", 7)
    await page.goto(a)
    await check(page, true)
    await show(page, "Worker A still has its original order. Resetting B did not affect it.", 8)
    await page.locator("#reset").click()
    await check(page, false)
    await Promise.all([page.locator("#buy").click(), peer.locator("#buy").click()])
    await Promise.all([check(page, true), check(peer, true)])
    assert.deepEqual(blocked, [])
    await show(page, "Both checkouts passed in parallel. No external services required.", 6)
    const video = page.video()
    await page.close()
    if (output) {
      assert(video)
      await mkdir(dirname(output), { recursive: true })
      await video.saveAs(output)
      assert(Bun.file(output).size > 0)
    }
    console.log("Checkout, persistence, reset and parallel isolation passed.")
  } finally {
    for (const server of servers) server.stop(true)
    await browser.close()
    await rm(temp, { recursive: true, force: true })
  }
}

await verify()
