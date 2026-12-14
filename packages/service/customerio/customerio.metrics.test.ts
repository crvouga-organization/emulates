import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const seconds = (iso: string) => Date.parse(iso) / 1000
const day = 86400
const start = seconds("2025-03-08T00:00:00Z")
const workspace = async () => {
  const runtime = createRuntime({ clock: { now: () => (start + 3 * day) * 1000 } })
  const seed = (metrics: unknown[]) =>
    runtime.fetch(
      new Request("http://mock.test/__admin/content", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          campaigns: [{ id: 17 }],
          newsletters: [{ id: 17 }, { id: 23 }],
          metrics,
        }),
      }),
    )
  const response = await seed([
    { campaign_id: 17, timestamp: start + 3 * day, type: "push", counts: { sent: 9 } },
    {
      campaign_id: 17,
      timestamp: start + day + 4 * 3600,
      type: "email",
      counts: { sent: 3, opened: 2 },
    },
    { campaign_id: 17, timestamp: start + day + 5 * 3600, type: "push", counts: { sent: 4 } },
    { campaign_id: 17, timestamp: start + 2 * day + 4 * 3600, type: "email", counts: { sent: 5 } },
    {
      campaign_id: 17,
      timestamp: start,
      journey: { started: 8, activated: 5, never_activated: 3 },
    },
    {
      campaign_id: 17,
      timestamp: start + 2 * day,
      journey: {
        started: 3,
        activated: 3,
        messaged: 3,
        converted: 1,
        finished: 2,
        exited_early: 1,
      },
    },
    { newsletter_id: 17, timestamp: start + day, type: "email", counts: { sent: 99 } },
    { newsletter_id: 23, timestamp: start + day, type: "email", counts: { sent: 2 } },
    { newsletter_id: 23, timestamp: start + day, type: "push", counts: { sent: 6 } },
    { newsletter_id: 23, timestamp: start + 3 * day, type: "email", counts: { sent: 7 } },
  ])
  expect(response.status).toBe(200)
  const read = async (path: string, status = 200) => {
    const result = await runtime.fetch(
      new Request(`http://mock.test/v1/${path}`, { headers: { authorization: "Bearer fixture" } }),
    )
    expect(result.status).toBe(status)
    return result.json()
  }
  return { read, seed }
}

test("campaign metrics use local midnight across DST and include only the chosen channel and parent", async () => {
  const { read } = await workspace()
  const path = `campaigns/17/metrics?version=2&res=days&start=${start + 5 * 3600}&end=${start + 3 * day + 4 * 3600}&tz=America%2FNew_York`
  expect(await read(path)).toMatchObject({
    start: "2025-03-08 00:00:00 -0500 EST",
    end: "2025-03-11 00:00:00 -0400 EDT",
    res: "days",
    metric: { series: { sent: [3, 4, 14], opened: [2, 0, 0] } },
  })
  expect(await read(`${path}&type=email`)).toMatchObject({
    metric: { series: { sent: [3, 0, 5] } },
  })
  expect(
    await read(`campaigns/17/metrics?version=2&res=daily&start=${start}&end=${start + 3 * day}`),
  ).toMatchObject({
    res: "daily",
    metric: { series: { sent: [0, 7, 5] } },
  })
})

test("newsletter period and steps use the mock clock and clamp one step to two", async () => {
  const { read } = await workspace()
  expect(await read("newsletters/23/metrics?period=days&steps=3&type=email")).toMatchObject({
    metric: { type: "email", series: { sent: [2, 0, 7] } },
  })
  expect(await read("newsletters/23/metrics?period=days&steps=3")).toMatchObject({
    metric: { series: { sent: [8, 0, 7] } },
  })
  expect(await read("newsletters/23/metrics?period=hours&steps=1")).toMatchObject({
    metric: { series: { sent: [0, 7] } },
  })
  await read("newsletters/23/metrics?period=invalid", 400)
  await read("newsletters/24/metrics", 404)
})

test("journey cohorts include quiet days and can start without a message", async () => {
  const { read } = await workspace()
  const path = `campaigns/17/journey_metrics?start=${start}&end=${start + 3 * day}`
  expect(await read(`${path}&resolution=days`)).toEqual({
    journey_metric: {
      started: [8, 0, 3],
      activated: [5, 0, 3],
      never_activated: [3, 0, 0],
      messaged: [0, 0, 3],
      converted: [0, 0, 1],
      finished: [0, 0, 2],
      exited_early: [0, 0, 1],
    },
  })
  expect(await read(`${path}&resolution=months`)).toMatchObject({
    journey_metric: { started: [11], messaged: [3] },
  })
  await read(path, 400)
  await read("campaigns/17/journey_metrics", 400)
  await read("campaigns/99/journey_metrics", 404)
})

test("invalid campaign windows and malformed metrics fixtures fail explicitly", async () => {
  const { read, seed } = await workspace()
  for (const query of [
    "",
    "start=10&end=9",
    "start=0&end=400000000",
    "start=0&end=60&tz=unknown",
  ]) {
    await read(`campaigns/17/metrics?version=2&res=days&${query}`, 400)
  }
  expect(
    (await seed([{ campaign_id: 17, timestamp: start, type: "email", counts: { sent: -1 } }]))
      .status,
  ).toBe(400)
})
