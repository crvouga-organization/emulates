import { describe, expect, test } from "bun:test"
import { createRuntime, WEBHOOK_PATH } from "./src/index.js"

const API = "http://firstpromoter.mock"
const AUTH_HEADERS = {
  authorization: "Bearer fp_key",
  "account-id": "acc_acme",
  "content-type": "application/json",
}

type CookieJar = Map<string, string>

/**
 * Lightweight browser page harness that executes the real JS served by `GET /fpr.js`
 * against a cookie jar, `window.location`, `document`, and `fetch` routed to `runtime.fetch`.
 */
const openPage = async (
  runtime: ReturnType<typeof createRuntime>,
  options: {
    url: string
    cookies?: CookieJar
    referrer?: string
    scriptUrl?: string
    beforeLoad?: (win: Record<string, unknown>) => void
  },
) => {
  const cookies: CookieJar = options.cookies ?? new Map()
  const scriptUrl = options.scriptUrl ?? `${API}/fpr.js`
  const pageUrl = new URL(options.url)
  const sentRequests: { method: string; url: string; body: string }[] = []
  const beacons: { url: string; body: string }[] = []

  const pending: Promise<unknown>[] = []
  const trackedFetch = (input: string | URL | Request, init?: RequestInit) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const body = typeof init?.body === "string" ? init.body : ""
    sentRequests.push({ method: init?.method ?? "GET", url: reqUrl, body })
    const promise = runtime.fetch(new Request(reqUrl, init))
    pending.push(promise)
    return promise
  }

  const document = {
    referrer: options.referrer ?? "",
    currentScript: { src: scriptUrl },
    links: [] as { href: string }[],
    get cookie() {
      return [...cookies.entries()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ")
    },
    set cookie(raw: string) {
      const pair = raw.split(";")[0]?.trim() ?? ""
      const eq = pair.indexOf("=")
      if (eq <= 0) return
      const name = pair.slice(0, eq).trim()
      const value = decodeURIComponent(pair.slice(eq + 1))
      cookies.set(name, value)
    },
  }

  const history = {
    replaceState: (_state: unknown, _title: string, nextUrl: string) => {
      const resolved = new URL(nextUrl, pageUrl.origin)
      pageUrl.pathname = resolved.pathname
      pageUrl.search = resolved.search
      pageUrl.hash = resolved.hash
    },
  }

  const navigator = {
    sendBeacon: (url: string, data?: URLSearchParams | string) => {
      const body = data instanceof URLSearchParams ? data.toString() : String(data ?? "")
      beacons.push({ url, body })
      pending.push(
        runtime.fetch(
          new Request(url, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body,
          }),
        ),
      )
      return true
    },
  }

  const win: Record<string, unknown> = {
    location: {
      get href() {
        return pageUrl.href
      },
      get hostname() {
        return pageUrl.hostname
      },
      get pathname() {
        return pageUrl.pathname
      },
      get search() {
        return pageUrl.search
      },
    },
    document,
    history,
    navigator,
    fetch: trackedFetch,
  }

  options.beforeLoad?.(win)

  const scriptRes = await runtime.fetch(new Request(scriptUrl))
  expect(scriptRes.status).toBe(200)
  expect(scriptRes.headers.get("content-type")).toContain("application/javascript")
  expect(scriptRes.headers.get("access-control-allow-origin")).toBe("*")
  const source = await scriptRes.text()

  const run = new Function(
    "window",
    "document",
    "navigator",
    "history",
    "fetch",
    "URL",
    "URLSearchParams",
    "btoa",
    "atob",
    "crypto",
    source,
  )
  run(
    win,
    document,
    navigator,
    history,
    trackedFetch,
    URL,
    URLSearchParams,
    btoa,
    atob,
    globalThis.crypto,
  )

  const flush = async () => {
    for (let i = 0; i < 10; i++) {
      const batch = pending.splice(0)
      if (batch.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        if (pending.length === 0) break
        continue
      }
      await Promise.all(batch)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }

  await flush()

  return {
    window: win,
    fpr: win.fpr as (...args: unknown[]) => unknown,
    cookies,
    sentRequests,
    beacons,
    flush,
  }
}

/** Install the official FirstPromoter inline queue stub on `win`. */
const installStub = (win: Record<string, unknown>) => {
  const stub = Object.assign(
    (...args: unknown[]) => {
      stub.q = stub.q ?? []
      stub.q[args[0] === "set" ? "unshift" : "push"](args)
    },
    { q: [] as unknown[][] },
  )
  win.fpr = stub
  return stub
}

const setup = () => {
  const deliveries: { headers: Headers; body: unknown }[] = []
  const runtime = createRuntime({
    webhooks: {
      url: `http://backend.local${WEBHOOK_PATH}`,
      secret: "hook:pass",
      fetch: async (request) => {
        deliveries.push({ headers: request.headers, body: await request.json() })
        return Response.json({ ok: true }, { status: 200 })
      },
    },
  })
  const admin = async <T>(path: string, body?: unknown, method = body ? "POST" : "GET") =>
    (await (
      await runtime.fetch(
        new Request(`${API}/__admin${path}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      )
    ).json()) as T
  return { runtime, admin, deliveries }
}

describe("FirstPromoter fpr.js browser tracking (#1313)", () => {
  test("1. ?fpr=alex records one click and sets _fprom_tid and _fprom_ref cookies", async () => {
    const { runtime, admin } = setup()
    const promoter = await admin<{ id: number }>("/promoters", {
      email: "alex@example.com",
      ref_token: "alex",
    })

    const page = await openPage(runtime, {
      url: "https://acme.example/signup?fpr=alex",
      referrer: "https://blog.partner.test/review",
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click")
      },
    })

    const tid = page.cookies.get("_fprom_tid")
    expect(tid).toBeTruthy()
    expect(page.cookies.get("_fprom_ref")).toBe("alex")

    const { clicks } = await admin<{
      clicks: {
        tid: string
        promoter_id: number
        ref_token: string
        url?: string
        source?: string
        cid?: string
      }[]
    }>("/clicks")
    expect(clicks).toHaveLength(1)
    expect(clicks[0]).toMatchObject({
      tid,
      promoter_id: promoter.id,
      ref_token: "alex",
      url: "https://acme.example/signup?fpr=alex",
      source: "blog.partner.test",
      cid: "acme_cid",
    })

    const fetched = (await (
      await runtime.fetch(
        new Request(`${API}/v2/company/promoters/${promoter.id}`, { headers: AUTH_HEADERS }),
      )
    ).json()) as { stats: { clicks_count: number } }
    expect(fetched.stats.clicks_count).toBe(1)
  })

  test("2. calls queued before fpr.js loads run once, in order, after it loads", async () => {
    const { runtime, admin } = setup()
    await admin("/promoters", { email: "alex@example.com", ref_token: "alex" })

    const order: string[] = []
    let stubRef: { q: unknown[][] } | undefined

    const page = await openPage(runtime, {
      url: "https://acme.example/landing?fpr=alex",
      beforeLoad: (win) => {
        const stub = installStub(win)
        stubRef = stub
        stub("init", { cid: "cid_1" }, () => order.push("init"))
        stub("set", { custom_note: "first" })
        stub("click", undefined, () => order.push("click"))
        stub("referral", { email: "queued@example.com" }, () => order.push("referral"))
      },
    })

    expect(order).toEqual(["init", "click", "referral"])
    expect(stubRef?.q).toHaveLength(0)
    expect(page.window.fpr).not.toBe(stubRef)

    const { clicks } = await admin<{ clicks: unknown[] }>("/clicks")
    const { referrals } = await admin<{ referrals: { email: string; tid: string }[] }>("/referrals")
    expect(clicks).toHaveLength(1)
    expect(referrals).toHaveLength(1)
    expect(referrals[0]?.email).toBe("queued@example.com")
    expect(referrals[0]?.tid).toBe(page.cookies.get("_fprom_tid"))
  })

  test("3. backend POST /v2/track/signup with browser _fprom_tid attributes referral to promoter", async () => {
    const { runtime, admin, deliveries } = setup()
    const promoter = await admin<{ id: number }>("/promoters", {
      email: "alex@example.com",
      ref_token: "alex",
    })

    const page = await openPage(runtime, {
      url: "https://acme.example/?fpr=alex",
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click")
      },
    })

    const tid = page.cookies.get("_fprom_tid") as string
    const signupRes = await runtime.fetch(
      new Request(`${API}/v2/track/signup`, {
        method: "POST",
        headers: AUTH_HEADERS,
        body: JSON.stringify({ email: "buyer@example.com", tid }),
      }),
    )
    expect(signupRes.status).toBe(200)
    const referral = (await signupRes.json()) as {
      email: string
      promoter_campaign: { promoter_id: number; ref_token: string }
    }
    expect(referral.email).toBe("buyer@example.com")
    expect(referral.promoter_campaign.promoter_id).toBe(promoter.id)
    expect(referral.promoter_campaign.ref_token).toBe("alex")

    await runtime.webhooks.idle()
    expect(deliveries).toHaveLength(1)
  })

  test("4. returning visitor without ?fpr keeps existing cookies and assigns no new promoter", async () => {
    const { runtime, admin } = setup()
    await admin("/promoters", { email: "alex@example.com", ref_token: "alex" })

    const first = await openPage(runtime, {
      url: "https://acme.example/?fpr=alex",
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click")
      },
    })
    const originalTid = first.cookies.get("_fprom_tid")
    expect(originalTid).toBeTruthy()
    expect(first.cookies.get("_fprom_ref")).toBe("alex")

    const second = await openPage(runtime, {
      url: "https://acme.example/pricing",
      cookies: first.cookies,
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click")
      },
    })

    expect(second.cookies.get("_fprom_tid")).toBe(originalTid)
    expect(second.cookies.get("_fprom_ref")).toBe("alex")
    expect(second.sentRequests).toHaveLength(0)

    const { clicks } = await admin<{ clicks: unknown[] }>("/clicks")
    expect(clicks).toHaveLength(1)

    // Returning with the same ?fpr=alex also keeps cookies and sends only the /rc beacon.
    const third = await openPage(runtime, {
      url: "https://acme.example/?fpr=alex",
      cookies: second.cookies,
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click")
      },
    })
    expect(third.cookies.get("_fprom_tid")).toBe(originalTid)
    expect(third.cookies.get("_fprom_ref")).toBe("alex")
    expect(third.sentRequests).toHaveLength(0)
    expect(third.beacons).toHaveLength(1)
    expect((await admin<{ clicks: unknown[] }>("/clicks")).clicks).toHaveLength(1)
  })

  test("5. unknown code records no click and sets no referral cookies", async () => {
    const { runtime, admin } = setup()
    await admin("/promoters", { email: "alex@example.com", ref_token: "alex" })

    const page = await openPage(runtime, {
      url: "https://acme.example/?fpr=unknown_code",
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click")
      },
    })

    expect(page.cookies.get("_fprom_tid")).toBeUndefined()
    expect(page.cookies.get("_fprom_ref")).toBeUndefined()
    expect((await admin<{ clicks: unknown[] }>("/clicks")).clicks).toHaveLength(0)

    // An unknown code on a returning visitor must not clobber existing valid cookies.
    const valid = await openPage(runtime, {
      url: "https://acme.example/?fpr=alex",
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click")
      },
    })
    const validTid = valid.cookies.get("_fprom_tid")

    const revisit = await openPage(runtime, {
      url: "https://acme.example/?fpr=nobody",
      cookies: valid.cookies,
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click")
      },
    })
    expect(revisit.cookies.get("_fprom_tid")).toBe(validTid)
    expect(revisit.cookies.get("_fprom_ref")).toBe("alex")
    expect((await admin<{ clicks: unknown[] }>("/clicks")).clicks).toHaveLength(1)
  })

  test("6. fpr('click', { ref_id: 'alex' }) works without the URL parameter", async () => {
    const { runtime, admin } = setup()
    const promoter = await admin<{ id: number }>("/promoters", {
      email: "alex@example.com",
      ref_token: "alex",
    })

    const page = await openPage(runtime, {
      url: "https://acme.example/no-query-param",
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click", { ref_id: "alex" })
      },
    })

    expect(page.cookies.get("_fprom_tid")).toBeTruthy()
    expect(page.cookies.get("_fprom_ref")).toBe("alex")
    const { clicks } = await admin<{ clicks: { promoter_id: number; ref_token: string }[] }>(
      "/clicks",
    )
    expect(clicks).toHaveLength(1)
    expect(clicks[0]).toMatchObject({ promoter_id: promoter.id, ref_token: "alex" })
  })

  test("7. fpr('referral', { email }) creates the referral from the browser", async () => {
    const { runtime, admin, deliveries } = setup()
    const promoter = await admin<{ id: number }>("/promoters", {
      email: "alex@example.com",
      ref_token: "alex",
    })

    // First visit: click sets cookies.
    const landing = await openPage(runtime, {
      url: "https://acme.example/?fpr=alex",
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click")
      },
    })

    // Later signup page: cookies carried over, browser calls fpr("referral", { email }).
    let referralResponse: Record<string, unknown> | undefined
    const signupPage = await openPage(runtime, {
      url: "https://acme.example/welcome",
      cookies: landing.cookies,
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
      },
    })
    signupPage.fpr(
      "referral",
      { email: "browser-lead@example.com", uid: "usr_99" },
      (res: Record<string, unknown>) => {
        referralResponse = res
      },
    )
    await signupPage.flush()

    expect(referralResponse).toMatchObject({
      email: "browser-lead@example.com",
      uid: "usr_99",
      ref_id: "alex",
      tid: landing.cookies.get("_fprom_tid"),
    })

    const { referrals } = await admin<{
      referrals: { email: string; uid: string; promoter_id: number; tid: string }[]
    }>("/referrals")
    expect(referrals).toHaveLength(1)
    expect(referrals[0]).toMatchObject({
      email: "browser-lead@example.com",
      uid: "usr_99",
      promoter_id: promoter.id,
      tid: landing.cookies.get("_fprom_tid"),
    })

    await runtime.webhooks.idle()
    expect(deliveries).toHaveLength(1)

    // Duplicate email from browser does not create a second referral.
    signupPage.fpr("referral", { email: "browser-lead@example.com" })
    await signupPage.flush()
    expect((await admin<{ referrals: unknown[] }>("/referrals")).referrals).toHaveLength(1)
  })

  test("namespace prefix in script src routes /tr to the same namespace", async () => {
    const { runtime } = setup()
    const nsAdmin = async <T>(ns: string, path: string, body?: unknown) =>
      (await (
        await runtime.fetch(
          new Request(`${API}/__admin/ns/${ns}/__admin${path}`, {
            method: body ? "POST" : "GET",
            headers: { "content-type": "application/json" },
            ...(body ? { body: JSON.stringify(body) } : {}),
          }),
        )
      ).json()) as T

    await nsAdmin("tenant_a", "/promoters", { email: "alex@a.test", ref_token: "alex" })

    const page = await openPage(runtime, {
      url: "https://a.test/?fpr=alex",
      scriptUrl: `${API}/__admin/ns/tenant_a/fpr.js`,
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "cid_a" })
        fpr("click")
      },
    })

    expect(page.cookies.get("_fprom_ref")).toBe("alex")
    expect(page.sentRequests[0]?.url).toBe(`${API}/__admin/ns/tenant_a/tr`)
    expect((await nsAdmin<{ clicks: unknown[] }>("tenant_a", "/clicks")).clicks).toHaveLength(1)
    expect((await nsAdmin<{ clicks: unknown[] }>("tenant_b", "/clicks")).clicks).toHaveLength(0)
  })

  test("details endpoint, unsupported sale event, and invalid event handling", async () => {
    const { runtime, admin } = setup()
    await admin("/promoters", { email: "alex@example.com", ref_token: "alex" })

    const page = await openPage(runtime, {
      url: "https://acme.example/?via=alex",
      beforeLoad: (win) => {
        const fpr = installStub(win)
        fpr("init", { cid: "acme_cid" })
        fpr("click")
      },
    })

    let details: Record<string, unknown> | undefined
    page.fpr("details", (d: Record<string, unknown>) => {
      details = d
    })
    await page.flush()
    expect(details).toMatchObject({ ref_id: "alex", coupon: "ACME50" })
    expect(page.cookies.get("_fprom_details")).toBeTruthy()

    const saleRes = await runtime.fetch(
      new Request(`${API}/tr`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "event=sale&email=a@b.com&amount=1000",
      }),
    )
    expect(saleRes.status).toBe(501)

    const badRes = await runtime.fetch(
      new Request(`${API}/tr`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "event=bogus",
      }),
    )
    expect(badRes.status).toBe(400)
  })
})
