import { describe, expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"
import { createServer } from "./src/server.js"
import { BotIdError, checkBotId, runChallengeScript } from "./test/consumer.js"

const BASE = "http://botid.test"
const TOKEN = "fake-oidc-token"

const runtimeFetch =
  (runtime: ReturnType<typeof createRuntime>) => (input: RequestInfo | URL, init?: RequestInit) =>
    runtime.fetch(new Request(input, init))

describe("Vercel BotID acceptance criteria (#1314)", () => {
  test("1. default POST /v1/is-bot?v=3 with token returns human verdict", async () => {
    const runtime = createRuntime()
    const result = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: TOKEN,
      path: "/api/signup",
      checkLevel: "basic",
      fetch: runtimeFetch(runtime),
    })
    expect(result).toEqual({
      isHuman: true,
      isBot: false,
      isVerifiedBot: false,
      bypassed: false,
    })
  })

  test("2. setting verdict to bot causes checkBotId() to return isBot: true, isHuman: false", async () => {
    const runtime = createRuntime()
    const put = await runtime.fetch(
      new Request(`${BASE}/__admin/verdict`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ verdict: "bot", classificationReason: "automated_client" }),
      }),
    )
    expect(put.status).toBe(200)

    const result = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: TOKEN,
      path: "/api/checkout",
      fetch: runtimeFetch(runtime),
    })
    expect(result.isBot).toBe(true)
    expect(result.isHuman).toBe(false)
    expect(result.isVerifiedBot).toBe(false)
    expect(result.classificationReason).toBe("automated_client")
  })

  test("3. verified bot verdict returns verifiedBotName and verifiedBotCategory", async () => {
    const runtime = createRuntime()
    await runtime.fetch(
      new Request(`${BASE}/__admin/verdict`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          verdict: "verified_bot",
          verifiedBotName: "chatgpt-operator",
          verifiedBotCategory: "ai_assistant",
        }),
      }),
    )

    const result = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: TOKEN,
      path: "/api/search",
      fetch: runtimeFetch(runtime),
    })
    expect(result.isBot).toBe(true)
    expect(result.isHuman).toBe(false)
    expect(result.isVerifiedBot).toBe(true)
    expect(result.verifiedBotName).toBe("chatgpt-operator")
    expect(result.verifiedBotCategory).toBe("ai_assistant")
  })

  test("4. path-scoped rule only applies to checks from that path", async () => {
    const runtime = createRuntime()
    const created = await runtime.fetch(
      new Request(`${BASE}/__admin/rules`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: "/api/checkout", verdict: "bot" }),
      }),
    )
    expect(created.status).toBe(201)

    const blocked = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: TOKEN,
      path: "/api/checkout",
      fetch: runtimeFetch(runtime),
    })
    const allowed = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: TOKEN,
      path: "/api/profile",
      fetch: runtimeFetch(runtime),
    })
    expect(blocked.isBot).toBe(true)
    expect(allowed.isBot).toBe(false)
    expect(allowed.isHuman).toBe(true)
  })

  test("5. missing or invalid x-vercel-oidc-token is refused with 401", async () => {
    const runtime = createRuntime({ validTokens: ["expected-token"] })
    await expect(
      checkBotId({
        baseUrl: BASE,
        path: "/api/checkout",
        fetch: runtimeFetch(runtime),
      }),
    ).rejects.toThrow(BotIdError)

    try {
      await checkBotId({
        baseUrl: BASE,
        vercelOidcToken: "wrong-token",
        path: "/api/checkout",
        fetch: runtimeFetch(runtime),
      })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(BotIdError)
      expect((error as BotIdError).status).toBe(401)
      expect((error as BotIdError).code).toBe("unauthorized")
    }
  })

  test("6 & 7. GET /v1/challenge completes cleanly and attaches client headers; direct POST without them can be classified as bot", async () => {
    const runtime = createRuntime({ requireChallengeHeaders: true })
    const fetcher = runtimeFetch(runtime)

    // Behavior 6: load & execute /v1/challenge, capture headers sent on protected request
    const challenge = await runChallengeScript(BASE, fetcher)
    expect(challenge.completed).toBe(true)
    const sentHeaders = await challenge.capturedHeadersFromFetch()
    expect(sentHeaders["x-is-human"]).toBe("1")
    expect(sentHeaders["x-kpsdk-ct"]).toBe(challenge.token)

    // Protected request WITH challenge headers -> human
    const humanResult = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: TOKEN,
      path: "/api/protected",
      headers: sentHeaders,
      fetch: fetcher,
    })
    expect(humanResult.isHuman).toBe(true)
    expect(humanResult.isBot).toBe(false)

    // Behavior 7: direct POST WITHOUT client challenge headers -> bot
    const botResult = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: TOKEN,
      path: "/api/protected",
      headers: { "user-agent": "curl/8.5.0" },
      fetch: fetcher,
    })
    expect(botResult.isBot).toBe(true)
    expect(botResult.isHuman).toBe(false)
    expect(botResult.classificationReason).toBe("missing_challenge_headers")
  })

  test("8. failure, rate-limit, and connection-drop presets surface errors to the SDK", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetch(runtime)

    runtime.applyPreset("server_error", undefined, { count: 1 })
    await expect(
      checkBotId({ baseUrl: BASE, vercelOidcToken: TOKEN, fetch: fetcher }),
    ).rejects.toMatchObject({ status: 500, code: "internal_error" })

    // Next call succeeds after count: 1 is exhausted
    const ok = await checkBotId({ baseUrl: BASE, vercelOidcToken: TOKEN, fetch: fetcher })
    expect(ok.isHuman).toBe(true)

    runtime.applyPreset("unavailable", undefined, { count: 1 })
    await expect(
      checkBotId({ baseUrl: BASE, vercelOidcToken: TOKEN, fetch: fetcher }),
    ).rejects.toMatchObject({ status: 503, code: "service_unavailable" })

    runtime.applyPreset("rate_limited", undefined, { count: 1 })
    await expect(
      checkBotId({ baseUrl: BASE, vercelOidcToken: TOKEN, fetch: fetcher }),
    ).rejects.toMatchObject({ status: 429, code: "rate_limited" })

    runtime.applyPreset("connection_drop", undefined, { count: 1 })
    await expect(
      checkBotId({ baseUrl: BASE, vercelOidcToken: TOKEN, fetch: fetcher }),
    ).rejects.toBeInstanceOf(TypeError)
  })
})

describe("Vercel BotID proxy routes, admin controls, namespaces, and HTTP server", () => {
  test("GET, POST, and OPTIONS /v1/proxy/* handle nested paths", async () => {
    const runtime = createRuntime()
    const getJs = await runtime.fetch(new Request(`${BASE}/v1/proxy/a/b/challenge.js`))
    expect(getJs.status).toBe(200)
    expect(getJs.headers.get("content-type")).toContain("javascript")

    const getJson = await runtime.fetch(new Request(`${BASE}/v1/proxy/c/d/token`))
    expect(getJson.status).toBe(200)
    expect(await getJson.json()).toMatchObject({ ok: true, path: "c/d/token" })

    const post = await runtime.fetch(
      new Request(`${BASE}/v1/proxy/tl/submit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ step: 1 }),
      }),
    )
    expect(post.status).toBe(200)
    expect(await post.json()).toMatchObject({ ok: true, path: "tl/submit" })

    const preflight = await runtime.fetch(
      new Request(`${BASE}/v1/proxy/tl/submit`, { method: "OPTIONS" }),
    )
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*")
  })

  test("scoped rules by user-agent, header, and count, plus check log read/clear", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetch(runtime)

    // Rule scoped by userAgentContains and count: 1
    const r1 = await (
      await runtime.fetch(
        new Request(`${BASE}/__admin/rules`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            userAgentContains: "HeadlessChrome",
            count: 1,
            verdict: "bot",
            classificationReason: "headless_browser",
          }),
        }),
      )
    ).json()

    // First call matches and consumes count
    const first = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: TOKEN,
      path: "/api/a",
      headers: { "user-agent": "Mozilla/5.0 HeadlessChrome/120" },
      fetch: fetcher,
    })
    expect(first.isBot).toBe(true)
    expect(first.classificationReason).toBe("headless_browser")

    // Second call falls back to default (human) because count was exhausted
    const second = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: TOKEN,
      path: "/api/a",
      headers: { "user-agent": "Mozilla/5.0 HeadlessChrome/120" },
      fetch: fetcher,
    })
    expect(second.isHuman).toBe(true)

    // Read check log
    const checksRes = await (await runtime.fetch(new Request(`${BASE}/__admin/checks`))).json()
    expect(checksRes.data).toHaveLength(2)
    expect(checksRes.data[0].matchedRuleId).toBe(r1.id)
    expect(checksRes.data[1].matchedRuleId).toBeUndefined()

    // Clear check log & rules
    const clearedChecks = await (
      await runtime.fetch(new Request(`${BASE}/__admin/checks`, { method: "DELETE" }))
    ).json()
    expect(clearedChecks.cleared).toBe(2)

    const delRule = await runtime.fetch(
      new Request(`${BASE}/__admin/rules/${r1.id}`, { method: "DELETE" }),
    )
    expect(delRule.status).toBe(200)
  })

  test("namespace isolation via header, /__admin/ns/ prefix, and credential mapping", async () => {
    const runtime = createRuntime()

    // Configure namespace A to return bot
    await runtime.fetch(
      new Request(`${BASE}/__admin/verdict`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-emulates-namespace": "ns-bot",
        },
        body: JSON.stringify({ verdict: "bot" }),
      }),
    )

    // Map credential tok-bot -> ns-bot
    await runtime.fetch(
      new Request(`${BASE}/__admin/credentials`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credentials: { "tok-bot": "ns-bot" } }),
      }),
    )

    // Check via credential mapping -> bot
    const viaCred = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: "tok-bot",
      fetch: runtimeFetch(runtime),
    })
    expect(viaCred.isBot).toBe(true)

    // Check via /__admin/ns/ns-bot prefix -> bot
    const viaPrefix = await checkBotId({
      baseUrl: `${BASE}/__admin/ns/ns-bot`,
      vercelOidcToken: TOKEN,
      fetch: runtimeFetch(runtime),
    })
    expect(viaPrefix.isBot).toBe(true)

    // Default namespace remains human
    const viaDefault = await checkBotId({
      baseUrl: BASE,
      vercelOidcToken: TOKEN,
      fetch: runtimeFetch(runtime),
    })
    expect(viaDefault.isHuman).toBe(true)

    // Health and journal body-free check
    const health = await runtime.fetch(new Request(`${BASE}/__admin/health`))
    expect(health.status).toBe(200)
    const journal = (await (
      await runtime.fetch(new Request(`${BASE}/__admin/requests`))
    ).json()) as { data?: Array<Record<string, unknown>> }
    for (const entry of journal.data ?? []) {
      expect(entry.body).toBeUndefined()
    }
  })

  test("served over HTTP via createServer()", async () => {
    const server = await createServer()
    try {
      const challengeRes = await fetch(`${server.url}/v1/challenge`)
      expect(challengeRes.status).toBe(200)
      expect(await challengeRes.text()).toContain("__botidChallenge")

      const verdict = await checkBotId({
        baseUrl: server.url,
        vercelOidcToken: TOKEN,
        path: "/api/submit",
      })
      expect(verdict.isHuman).toBe(true)
    } finally {
      await server.close()
    }
  })
})
