import { afterEach, describe, expect, test } from "bun:test"
import { checkBotId } from "botid/server"
import { createRuntime } from "./src/index.js"

const BASE = "http://botid.test"
const PAGE = "https://shop.example.test"
const CONTEXT = Symbol.for("@vercel/request-context")
const globals = globalThis as unknown as Record<PropertyKey, unknown>
const realFetch = globalThis.fetch
const realEnv = { ...process.env }

const PAGE_GLOBALS = ["window", "document", "location", "XMLHttpRequest"] as const
const originals = new Map(
  [...PAGE_GLOBALS, "V_C", "__botidChallenge", CONTEXT].map((name) => [name, globals[name]]),
)

afterEach(() => {
  globalThis.fetch = realFetch
  for (const [name, value] of originals) {
    if (value === undefined) delete globals[name]
    else globals[name] = value
  }
  process.env = { ...realEnv }
})

/** Enough of a page for the published client: it loads one script and patches `fetch`. */
const openPage = (runtime: ReturnType<typeof createRuntime>) => {
  const sent: Request[] = []
  const events = new EventTarget()
  Object.assign(globals, {
    window: globalThis,
    location: new URL(`${PAGE}/checkout`),
    addEventListener: events.addEventListener.bind(events),
    XMLHttpRequest: class {
      open() {}
      send() {}
    },
    document: {
      querySelector: () => null,
      createElement: () => ({}),
      head: {
        appendChild(script: { src: string; onload(): void; onerror(error: unknown): void }) {
          const search = new URL(script.src, PAGE).search
          runtime
            .fetch(new Request(`${BASE}/v1/challenge${search}`))
            .then(async (response) => {
              new Function(await response.text())()
              script.onload()
            })
            .catch(script.onerror)
        },
      },
    },
  })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(new Request(new URL(input instanceof Request ? input.url : input, PAGE), init))
    return new Response("ok")
  }) as typeof fetch
  return sent
}

/** Run the published server check for a visitor who sent `headers`. */
const check = (runtime: ReturnType<typeof createRuntime>, headers: Record<string, string>) => {
  Object.assign(process.env, { OVERRIDE_BOTID_SERVER_URL: BASE, NODE_ENV: "production" })
  globals[CONTEXT] = { get: () => ({ headers, url: "", mutateResponseHeadersBeforeFlush() {} }) }
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    runtime.fetch(new Request(input, init))) as typeof fetch
  return checkBotId({ advancedOptions: { vercelOidcToken: "fake-oidc-token" } })
}

describe("the published botid SDK", () => {
  test("the client sends a protected request once the challenge answers", async () => {
    const runtime = createRuntime({ requireChallengeHeaders: true })
    const sent = openPage(runtime)
    const { initBotId } = await import("botid/client/core")
    initBotId({ protect: [{ path: "/api/checkout", method: "POST" }] })

    const response = await fetch("/api/checkout", { method: "POST" })
    expect(await response.text()).toBe("ok")
    await fetch("/api/open", { method: "POST" })

    const [guarded, open] = sent.map((request) => Object.fromEntries(request.headers))
    expect(guarded).toEqual({
      "x-is-human": '{"b":1}',
      "x-path": "/api/checkout",
      "x-method": "POST",
    })
    // The client marks only the routes it protects.
    expect(open).toEqual({})

    // The server's check reads what the client sent.
    expect((await check(runtime, guarded ?? {})).isHuman).toBe(true)
    const direct = await check(runtime, { "user-agent": "curl/8.5.0" })
    expect(direct).toMatchObject({
      isBot: true,
      classificationReason: "missing_challenge_headers",
    })
  })

  test("a challenge that ran first is there for a client that starts later", async () => {
    const response = await createRuntime().fetch(new Request(`${BASE}/v1/challenge`))
    const page: { V_C?: unknown[] } = {}
    new Function("globalThis", "window", await response.text())(page, page)
    expect(page.V_C).toEqual([{ b: 1 }])
  })

  test("header and user-agent rules match the pairs the server check sends", async () => {
    const runtime = createRuntime()
    for (const rule of [
      { headers: { "X-Test-Bot": "1" }, verdict: "bot" },
      { userAgentContains: "Googlebot", verdict: "verified_bot" },
    ]) {
      await runtime.fetch(
        new Request(`${BASE}/__admin/rules`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(rule),
        }),
      )
    }
    expect((await check(runtime, { "x-test-bot": "1" })).isBot).toBe(true)
    expect((await check(runtime, { "user-agent": "Googlebot/2.1" })).isVerifiedBot).toBe(true)
    expect((await check(runtime, { "user-agent": "Safari" })).isHuman).toBe(true)
  })
})
