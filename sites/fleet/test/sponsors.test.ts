import { expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { usageCap } from "../pressure.js"
import { payouts, reconcile } from "../sponsors.js"
import { publicSupport, report } from "../src/report.js"
import { authentic } from "../src/webhook.js"

test("signed sponsorship changes invalidate, never adjust cash", async () => {
  const secret = crypto.randomUUID()
  const check = (action: string, login = "fixture", tamper = false) => {
    const body = JSON.stringify({
      action,
      sponsorship: { sponsorable: { login }, sponsor: { login: "hidden" } },
    })
    const signature = createHmac("sha256", secret).update(body).digest("hex")
    return authentic(
      new Request("https://example.invalid", {
        method: "POST",
        body: tamper ? `${body} ` : body,
        headers: { "x-hub-signature-256": `sha256=${signature}`, "x-github-event": "sponsorship" },
      }),
      "fixture",
      secret,
    )
  }
  for (const action of [
    "created",
    "edited",
    "pending_tier_change",
    "tier_changed",
    "pending_cancellation",
    "cancelled",
    "created",
  ])
    expect(await check(action)).toBe(true)
  expect(await check("created", "elsewhere")).toBe(false)
  expect(await check("created", "fixture", true)).toBe(false)
})
test("reconcile only attributable tiers across complete, current GitHub pages", async () => {
  const now = Date.UTC(2026, 10, 2)
  const env = {
    SPONSORS_LOGIN: "fixture",
    SPONSORS_READ_TOKEN: crypto.randomUUID(),
    SPONSORS_TIERS: "project",
  }
  const item = {
    id: "a",
    isActive: true,
    isOneTimePayment: false,
    createdAt: new Date(now).toISOString(),
    privacyLevel: "PUBLIC",
    sponsorEntity: { login: "ada" },
    tier: { id: "project", monthlyPriceInCents: 500 },
  }
  const mock = (remaining = 100, age = 0) =>
    (async (_url: unknown, init: RequestInit) => {
      const after = JSON.parse(String(init.body)).variables.after
      const nodes = after
        ? [
            {
              ...item,
              id: "b",
              isOneTimePayment: true,
              sponsorEntity: { login: "grace" },
              tier: { id: "project", monthlyPriceInCents: 100 },
            },
            { ...item, id: "c", isActive: false },
            { ...item, id: "d", tier: { id: "elsewhere" } },
            {
              ...item,
              id: "e",
              privacyLevel: "PRIVATE",
              sponsorEntity: { login: "secret-name" },
              tier: { id: "project", monthlyPriceInCents: 100 },
            },
          ]
        : [item]
      return Response.json(
        {
          data: {
            rateLimit: { remaining },
            repositoryOwner: {
              login: "fixture",
              sponsorshipsAsMaintainer: {
                nodes,
                totalCount: 5,
                pageInfo: { hasNextPage: !after, endCursor: "more" },
              },
            },
          },
        },
        { headers: { date: new Date(now - age).toUTCString() } },
      )
    }) as typeof fetch
  const synced = await reconcile(env, mock(), now)
  expect(synced).toEqual({
    at: now,
    monthly: 600,
    count: 2,
    gifts: 100,
    login: "fixture",
    sponsors: [
      { login: "ada", monthly: 500 },
      { login: "grace", monthly: 100, gift: true },
    ],
  })
  expect(JSON.stringify(synced)).not.toContain("secret-name")
  expect(await reconcile({}, mock(), now)).toBeUndefined()
  await expect(reconcile(env, mock(0), now)).rejects.toThrow()
  await expect(reconcile(env, mock(100, 86400000), now)).rejects.toThrow()
})
test("ledger replay, refunds, reserve, ceiling and pledge separation", () => {
  const now = Date.now()
  const line = { id: "a", kind: "recurring", cents: 500 }
  const ledger = (records: unknown[]) => payouts(JSON.stringify({ asOf: now, records }), now)
  expect(() => ledger([line, { ...line, cents: 100 }])).toThrow()
  const verified = ledger([
    line,
    line,
    { id: "refund", kind: "recurring", cents: -100 },
    { id: "gift", kind: "gift", cents: 500 },
  ])
  const input = {
    updated: now,
    verified,
    base: 900,
    fixed: 900,
    metered: 0,
    ceiling: 2500,
    lag: 0,
    product: 0,
    goal: 30000,
    support: { login: "fixture", at: now, count: 12, monthly: 10000, gifts: 9000 },
  }
  expect(report(input, now)).toMatchObject({ budget: 1200, toReserve: 600 })
  expect(
    report(
      {
        ...input,
        support: {
          ...input.support,
          sponsors: [
            { login: "octocat", monthly: 500, email: "hidden@example.com" },
            { login: "ghost", monthly: 100, gift: true },
          ],
        },
      },
      now,
    ).support?.sponsors,
  ).toEqual([
    { login: "octocat", monthly: 500 },
    { login: "ghost", monthly: 100, gift: true },
  ])
  expect(() =>
    report(
      { ...input, support: { ...input.support, sponsors: [{ login: "a@b.c", monthly: 1 }] } },
      now,
    ),
  ).toThrow()
  expect(usageCap("25")).toBe(25)
  expect(usageCap("clear")).toBeNull()
  expect(usageCap(undefined)).toBeUndefined()
  expect(() => usageCap("15")).toThrow()
  expect(report({ ...input, verified: { ...verified, reserve: 30000 } }, now)).toMatchObject({
    budget: 1300,
    toReserve: 500,
  })
})

test("only fresh, reconciled support for the current recipient is public", () => {
  const at = Date.UTC(2026, 3, 29)
  const support = { login: "fixture", at, count: 1, gifts: 0, monthly: 500 }
  const snapshot = { sampled: at + 1000, support }
  expect(publicSupport(snapshot, "Fixture")).toEqual(support)
  expect(publicSupport(snapshot)).toBeUndefined()
  expect(publicSupport(snapshot, "other")).toBeUndefined()
  expect(publicSupport({ ...snapshot, dirty: at }, "fixture")).toBeUndefined()
  expect(publicSupport({ ...snapshot, dirty: at - 1 }, "fixture")).toBeUndefined()
  expect(publicSupport({ ...snapshot, dirty: at - 60001 }, "fixture")).toEqual(support)
  expect(publicSupport({ ...snapshot, sampled: at + 27 * 3600000 }, "fixture")).toBeUndefined()
  const rollover = Date.UTC(2026, 4, 1)
  expect(
    publicSupport({ sampled: rollover, support: { ...support, at: rollover - 1 } }, "fixture"),
  ).toBeUndefined()
})
