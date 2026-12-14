import { afterEach, beforeEach, expect, test } from "bun:test"
import { type Vital, VitalClient } from "@tryvital/vital-node"
import { createServer, type JunctionServer } from "./src/server.js"

const a = "11111111-1111-4111-8111-111111111111"
const b = "22222222-2222-4222-8222-222222222222"
const c = "33333333-3333-4333-8333-333333333333"
const d = "44444444-4444-4444-8444-444444444444"
let server: JunctionServer
let client: VitalClient
let userId: string
let kit: string

const post = async (path: string, body: object) => {
  const response = await fetch(`${server.url}/__admin/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`)
  await response.text()
}

const advance = () => post("clock", { advance: 86_400_000 })
const transition = (to: string) => post(`orders/${a}/transition`, { to })

beforeEach(async () => {
  server = await createServer()
  client = new VitalClient({ apiKey: "fixture", environment: server.url })
  await post("clock", { set: "2026-03-01T12:00:00Z", freeze: true })
  userId = (await client.user.create({ clientUserId: "alpha" })).userId
  const other = await client.user.create({ clientUserId: "beta" })
  const testkit = (await client.labTests.get()).find((t) => t.method === "testkit")
  if (!testkit) throw new Error("Missing testkit fixture")
  kit = testkit.id
  const seed = (id: string, user: string, patient: string, recipient: string) =>
    post("orders", {
      order_id: id,
      user_id: user,
      lab_test_id: kit,
      patient_details: {
        first_name: patient,
        last_name: "Example",
        dob: id === a ? "1995-05-06" : "1985-07-08",
      },
      patient_address: { receiver_name: recipient },
    })
  await seed(a, userId, "Zoe", "Robin Demo")
  await advance()
  await seed(b, userId, "Alex", "Jamie Demo")
  await seed(c, other.userId, "Alex", "Jamie Demo")
  await advance()
  await transition("shipped")
})

afterEach(async () => {
  await server.close()
})

const check = async (
  filters: Vital.LabTestsGetOrdersRequest,
  ids: string[],
  total = ids.length,
) => {
  const result = await client.labTests.getOrders({ userId, ...filters })
  expect(result.total).toBe(total)
  expect(result.orders.map((order) => order.id)).toEqual(ids)
  if (filters.page) expect(result.page).toBe(filters.page)
  if (filters.size) expect(result.size).toBe(filters.size)
}

test("order IDs intersect user scope and deduplicate before pagination", async () => {
  await check({}, [a, b])
  await check({ orderIds: b }, [b])
  await check({ orderIds: [b], size: 1 }, [b])
  await check({ orderIds: [c] }, [])
  await check({ orderIds: [d] }, [])
  await check({ orderIds: [b, d, b, c], page: 2, size: 1 }, [], 1)
  await check({ orderIds: [b, a, b, c], page: 2, size: 1 }, [b], 2)
  const unscoped = await client.labTests.getOrders({ orderIds: [b] })
  expect(unscoped.total).toBe(1)
  expect(unscoped.orders.map((order) => order.id)).toEqual([b])
})

test("status filters reflect only the latest event", async () => {
  await check({ status: "transit_customer", size: 1 }, [a])
  await check({ status: ["lost", "cancelled"] }, [])
  await check({ status: ["ordered", "transit_customer"], size: 1, page: 2 }, [b], 2)
  await transition("delivered")
  await check({ status: "transit_customer" }, [])
  await check({ status: "with_customer" }, [a])
})

test("creation and update windows intersect independently across syncs", async () => {
  const created = new Date("2026-03-02T00:00:00Z")
  const updated = new Date("2026-03-03T00:00:00Z")
  await check({ startDate: created }, [b])
  await check({ endDate: created }, [a])
  await check({ updatedStartDate: updated }, [a])
  await check({ updatedEndDate: updated }, [b])
  await check({ startDate: created, updatedStartDate: updated }, [])
  await check({ endDate: created, updatedStartDate: updated, size: 1, page: 2 }, [], 1)
  const watermark = new Date("2026-03-04T00:00:00Z")
  await check({ updatedStartDate: watermark }, [])
  await advance()
  await transition("delivered")
  await check({ updatedStartDate: watermark }, [a])
})

const get = (query: string) =>
  fetch(`${server.url}/v3/orders?user_id=${userId}&${query}`, {
    headers: { "x-vital-api-key": "fixture" },
  })

test("HTTP date-only bounds and offset timestamps use the documented time of day", async () => {
  for (const query of [
    "end_date=2026-03-01",
    "end_date=2026-03-02T00:00:00Z",
    "end_date=2026-03-02T05:30:00%2B05:30",
    "updated_start_date=2026-03-03",
  ]) {
    const response = await get(query)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ total: 1, orders: [{ id: a }] })
  }
  expect(await (await get("updated_end_date=2026-03-03")).json()).toMatchObject({
    total: 1,
    orders: [{ id: b }],
  })
})

test("explicit sorts precede paging and leave default update ordering intact", async () => {
  for (const orderDirection of ["asc", "desc"] as const) {
    const sorted = { orderKey: "created_at", orderDirection, size: 1 } as const
    await check({ ...sorted, page: 1 }, [orderDirection === "asc" ? a : b], 2)
    await check({ ...sorted, page: 2 }, [orderDirection === "asc" ? b : a], 2)
  }
  await check({ orderKey: "patient_name", orderDirection: "asc" }, [b, a])
  await check({ orderKey: "last_status", orderDirection: "asc" }, [b, a])
  await check({}, [a, b])
})

test("equal creation timestamps keep stable page boundaries", async () => {
  const sorted: Vital.LabTestsGetOrdersRequest = {
    orderKey: "created_at",
    orderDirection: "desc",
    orderIds: [b, c],
  }
  const { orders } = await client.labTests.getOrders(sorted)
  const ids = orders.map((order) => order.id)
  expect([...ids].sort()).toEqual([b, c])
  for (const page of [1, 2, 1]) {
    const result = await client.labTests.getOrders({ ...sorted, page, size: 1 })
    expect(result.total).toBe(2)
    expect(result.orders.map((order) => order.id)).toEqual(ids.slice(page - 1, page))
  }
})

test("search spans order and user IDs, patient and recipient names while dedicated filters stay distinct", async () => {
  await check({ searchInput: a }, [a])
  await check({ searchInput: userId }, [a, b])
  await check({ searchInput: "does-not-exist" }, [])
  await check({ searchInput: "Alex Example", size: 1 }, [b])
  await check({ searchInput: "Robin Demo" }, [a])
  await check({ searchInput: "1995-05-06" }, [a])
  await check({ patientName: "Alex Example", size: 1 }, [b])
  await check({ shippingRecipientName: "Jamie Demo" }, [b])
  await check({ shippingRecipientName: "Alex Example" }, [])
  await check({ patientName: "Robin Demo" }, [])
  await check({ shippingRecipientName: "Jamie Demo", patientName: "Zoe Example" }, [])
})

test("method filters combine with user scope and status without repeating matches", async () => {
  await check({ orderType: "testkit" }, [a, b])
  await check({ orderType: "walk_in_test" }, [])
  await check({ orderType: ["walk_in_test", "at_home_phlebotomy"] }, [])
  await post("orders", {
    order_id: d,
    user_id: userId,
    lab_test_id: kit,
    collection_method: "walk_in_test",
  })
  await check({ orderType: ["walk_in_test", "walk_in_test"], size: 1 }, [d])
  await check({ orderType: ["walk_in_test", "testkit"], status: "transit_customer" }, [a])
  await check({ orderType: "testkit", status: "ordered" }, [b])
})

test("invalid query values return HTTP validation errors even alongside valid values", async () => {
  for (const query of [
    `order_ids=${a}&order_ids=bad`,
    "status=ordered&status=invalid",
    "order_type=testkit&order_type=invalid",
    "order_key=invalid",
    "order_direction=sideways",
    "start_date=invalid",
    "end_date=2026-02-30",
    "updated_start_date=invalid",
    "updated_end_date=invalid",
    "size=101",
    "page=0",
  ]) {
    const response = await get(query)
    expect([query, response.status]).toEqual([query, 422])
    expect(await response.json()).toHaveProperty("detail")
  }
  await check({}, [a, b])
})
