import { expect, test } from "bun:test"
import { VitalClient } from "@tryvital/vital-node"
import { createServer } from "./src/server.js"
import type { Shipment } from "./src/state.js"

const kit = "10000000-0000-4000-8000-000000000002"
const walkIn = "10000000-0000-4000-8000-000000000001"
const id = "30000000-0000-4000-8000-000000000001"
type Order = {
  id: string
  details: { data: { shipment: Shipment | null; updated_at: string } }
  updated_at: string
}

const requests =
  (url: string) =>
  async <T = unknown>(path: string, body?: unknown, status = 200) => {
    const response = await fetch(url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", "x-vital-api-key": "fixture" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    expect(response.status).toBe(status)
    return (await response.json()) as T
  }

test("testkit tracking appears in steps on the namespace clock and survives snapshot replay", async () => {
  const updates: unknown[] = []
  const server = await createServer({
    corpus: "none",
    onWebhook(event) {
      if (event.event_type === "labtest.order.updated") updates.push(event.data.details)
    },
  })
  try {
    const request = requests(server.url)
    await request("/__admin/clock", { set: "2026-01-01T00:00:00Z", freeze: true })
    const { user_id } = await request<{ user_id: string }>(
      "/__admin/users",
      { client_user_id: "shipment" },
      201,
    )
    const outbound = {
      id,
      outbound_courier: "usps",
      outbound_tracking_number: "OUT",
      outbound_tracking_url: "https://example.com/OUT",
    }
    const inbound = {
      inbound_courier: "ups",
      inbound_tracking_number: "IN",
      inbound_tracking_url: "https://example.com/IN",
    }
    const order = await request<Order>(
      "/__admin/orders",
      {
        user_id,
        lab_test_id: kit,
        shipment_updates: [
          { after_ms: 1000, shipment: outbound },
          { after_ms: 2000, shipment: inbound },
        ],
      },
      201,
    )
    const detail = () => request<Order>(`/v3/order/${order.id}`)
    const list = async () => (await request<{ orders: Order[] }>("/v3/orders?size=1")).orders[0]
    expect(order.details.data.shipment).toBeNull()
    await request("/__admin/clock", { advance: 999 })
    expect((await detail()).details.data.shipment).toBeNull()
    expect(updates).toEqual([])
    await request("/__admin/clock", { advance: 1 })
    const first = await list()
    expect(first?.details.data.shipment).toEqual({
      ...outbound,
      inbound_courier: null,
      inbound_tracking_url: null,
      inbound_tracking_number: null,
      notes: null,
    })
    expect(first?.updated_at).toBe("2026-01-01T00:00:01.000Z")
    expect(first).toEqual(await detail())
    expect(updates).toEqual([first?.details])
    const snapshot = await request<{ id: string }>("/__admin/snapshots", {}, 201)
    await request("/__admin/clock", { advance: 1000 })
    const second = await detail()
    expect(second.details.data.shipment).toEqual({ ...outbound, ...inbound, notes: null })
    expect(await list()).toEqual(second)
    const sdk = new VitalClient({ apiKey: "fixture", environment: server.url })
    const sdkOrder = await sdk.labTests.getOrder(order.id)
    expect(sdkOrder.details.data).toMatchObject({
      shipment: {
        id,
        outboundTrackingNumber: "OUT",
        outboundTrackingUrl: outbound.outbound_tracking_url,
        outboundCourier: "usps",
        inboundTrackingNumber: "IN",
        inboundTrackingUrl: inbound.inbound_tracking_url,
        inboundCourier: "ups",
      },
    })
    expect(updates).toEqual([first?.details, second.details])
    await request(`/__admin/snapshots/${snapshot.id}/restore`, {})
    await request("/__admin/clock", { set: "2026-01-01T00:00:01Z", freeze: true })
    expect(first).toEqual(await detail())
    await request("/__admin/clock", { advance: 1000 })
    expect(await list()).toEqual(second)
    expect(updates).toEqual([first?.details, second.details, second.details])
  } finally {
    await server.close()
  }
})

test("testkit fixtures allow independent fields and reject invalid schedules before inserting", async () => {
  const server = await createServer({ corpus: "none" })
  try {
    const request = requests(server.url)
    const { user_id } = await request<{ user_id: string }>(
      "/__admin/users",
      { client_user_id: "partial" },
      201,
    )
    const seed = { user_id, lab_test_id: kit }
    for (const invalid of [
      { shipment: { id: "invalid" } },
      { shipment: { outbound_courier: 123 } },
      { shipment: { typo: "value" } },
      { shipment: { id }, lab_test_id: walkIn },
      { shipment_updates: [{ after_ms: -1, shipment: {} }] },
      {
        shipment_updates: [
          { after_ms: 1, shipment: { id } },
          { after_ms: 1, shipment: {} },
        ],
      },
      { shipment: { id }, shipment_updates: [{ after_ms: 1, shipment: { id: kit } }] },
    ])
      await request("/__admin/orders", { ...seed, ...invalid }, 400)
    expect((await request<{ total: number }>("/v3/orders")).total).toBe(0)
    const order = await request<Order>(
      "/__admin/orders",
      { ...seed, shipment: { inbound_tracking_number: "RETURN" } },
      201,
    )
    expect(order.details.data.shipment).toEqual({
      id: expect.any(String),
      inbound_tracking_number: "RETURN",
      inbound_courier: null,
      inbound_tracking_url: null,
      outbound_tracking_number: null,
      outbound_courier: null,
      outbound_tracking_url: null,
      notes: null,
    })
    await request(`/__admin/orders/${order.id}/transition`, { to: "shipped" })
    expect((await request<Order>(`/v3/order/${order.id}`)).details.data.shipment).toEqual(
      order.details.data.shipment,
    )
  } finally {
    await server.close()
  }
})
