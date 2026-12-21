/**
 * Exercise the built page with synthetic responses. To check the actual deployed
 * site and API, run LIVE_FLEET=1 bun test ./e2e/fleet.e2e.ts in sites/docs.
 */
import { expect, test } from "bun:test"
import { chromium } from "@playwright/test"
import { FLEETS_API, type HostedFleet } from "../src/lib/hosted-fleet.ts"
import { startStaticDocsServer } from "./static-server.ts"

// Route the production hostnames to two local Wrangler listeners, each with
// its own --local-upstream. Keep real browser CORS, TLS and clipboard behavior.
const localWorker = process.env.LOCAL_FLEET === "1"
const live = process.env.LIVE_FLEET === "1"

test("create a fleet, copy its service URLs, then delete it", async () => {
  if (live && localWorker) throw new Error("Choose one fleet target")
  const browser = await chromium.launch(
    localWorker
      ? {
          args: [
            "--host-resolver-rules=MAP emulates.dev 127.0.0.1:18781, MAP fleet.emulates.dev 127.0.0.1:18782",
            "--no-proxy-server",
          ],
        }
      : {},
  )
  const server = live || localWorker ? undefined : startStaticDocsServer()
  const origin = server?.origin ?? "https://emulates.dev"
  let created: HostedFleet | undefined
  let deleted = false
  try {
    const page = await browser.newPage({
      ignoreHTTPSErrors: localWorker,
      permissions: ["clipboard-read", "clipboard-write"],
    })
    if (server) {
      await page.route(`${FLEETS_API}**`, async (route) => {
        const request = route.request()
        const headers = {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "POST, DELETE",
          "access-control-allow-headers": "authorization",
        }
        if (request.method() === "POST")
          return route.fulfill({
            headers,
            json: {
              id: "example",
              adminToken: "example",
              urls: {
                stripe: "https://example.invalid/stripe",
                resend: "https://example.invalid/resend",
              },
            },
          })
        if (request.method() === "DELETE") {
          expect(request.url()).toBe(`${FLEETS_API}/example`)
          expect(request.headers().authorization).toBe("Bearer example")
        }
        await route.fulfill({ headers, status: 204 })
      })
    }
    await page.goto(`${origin}/fleet`)
    const button = (name: string) => page.getByRole("button", { name, exact: true })
    await page
      .locator("astro-island:not([ssr])")
      .filter({ has: button("Create fleet") })
      .waitFor()
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url() === FLEETS_API && r.request().method() === "POST"),
      button("Create fleet").click(),
    ])
    expect(response.ok()).toBe(true)
    created = (await response.json()) as HostedFleet
    for (const service of ["stripe", "resend"]) {
      await page.getByLabel("Emulator", { exact: true }).selectOption(service)
      await button("Copy base URL").click()
      await page.getByText("Base URL copied.", { exact: true }).waitFor()
      const copied = await page.evaluate(() => navigator.clipboard.readText())
      // Never include capabilities in assertion output.
      expect(copied === created.urls[service] && copied.startsWith("https://")).toBe(true)
      expect(page.url() === `${origin}/fleet`).toBe(true)
    }
    await button("Copy .env").click()
    await page.getByText(".env copied.", { exact: true }).waitFor()
    const env = await page.evaluate(() => navigator.clipboard.readText())
    expect(env.includes(`RESEND_BASE_URL=${created.urls.resend}`)).toBe(true)
    expect(env.includes(`EMULATES_ADMIN_TOKEN=${created.adminToken}`)).toBe(true)
    page.once("dialog", (dialog) => dialog.accept())
    await button("Delete fleet").click()
    await page.getByText("Fleet deleted.", { exact: true }).waitFor()
    deleted = true
    expect(await page.locator("[data-fleet-url]").count()).toBe(0)
  } finally {
    await browser.close()
    server?.stop()
    if (live && created && !deleted) {
      const cleanup = await fetch(`${FLEETS_API}/${created.id}`, {
        method: "DELETE",
        redirect: "error",
        headers: { Authorization: `Bearer ${created.adminToken}` },
      })
      expect(cleanup.ok).toBe(true)
    }
  }
}, 90000)
