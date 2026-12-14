export const FLEETS_API = "https://fleet.mockingbird.codes/v1/fleets"

export type HostedFleet = {
  id: string
  adminToken: string
  retentionDays?: number
  urls: Record<string, string>
}

export const STRIPE_EXAMPLE = `import Stripe from "stripe"

const base = process.env.STRIPE_BASE_URL
if (!base) throw new Error("Set STRIPE_BASE_URL to your fleet's Stripe URL")

const stripe = new Stripe("sk_test_mockingbird", {
  httpClient: Stripe.createFetchHttpClient((url, init) => {
    const { pathname, search } = new URL(url)
    return fetch(base + pathname + search, init)
  }),
})

const customer = await stripe.customers.create({ email: "test@example.com" })
const saved = await stripe.customers.retrieve(customer.id)
console.log(saved.email)`

export const CI_EXAMPLE = `import Stripe from "stripe"

const api = "${FLEETS_API}"
const created = await fetch(api, { method: "POST" })
if (!created.ok) throw new Error("Fleet creation failed")
const { id, adminToken, urls } = await created.json()
const admin = { authorization: "Bearer " + adminToken }

try {
  const scope = { "x-mockingbird-namespace": "worker-1" }
  const stripe = new Stripe("sk_test_mockingbird", {
    httpClient: Stripe.createFetchHttpClient((url, init) => {
      const { pathname, search } = new URL(url)
      const headers = new Headers(init.headers)
      headers.set("x-mockingbird-namespace", scope["x-mockingbird-namespace"])
      return fetch(urls.stripe + pathname + search, { ...init, headers })
    }),
  })
  await stripe.customers.create({ email: "test@example.com" })
  const reset = await fetch(api + "/" + id + "/reset", {
    method: "POST",
    headers: { ...admin, ...scope },
  })
  if (!reset.ok) throw new Error("Reset failed")
  if ((await stripe.customers.list()).data.length) throw new Error("Expected empty namespace")
} finally {
  const deleted = await fetch(api + "/" + id, { method: "DELETE", headers: admin })
  if (!deleted.ok) throw new Error("Fleet cleanup failed")
}`
