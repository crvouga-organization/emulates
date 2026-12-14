import { expect, test } from "bun:test"
import { sealArchive } from "./src/fleet-archive.js"
import { FleetObservations, replayFleetTrace } from "./src/fleet-observations.js"

const empty = {
  activeRequests: 0,
  activeConnections: 0,
  blockedCommands: 0,
  pendingJobs: 0,
  pendingWebhooks: 0,
  unmatchedRequests: 0,
}
const archive = () =>
  sealArchive({
    format: "mockingbird.fleet/v1",
    sourceId: "synthetic-source",
    createdAt: new Date(0).toISOString(),
    namespaces: {
      alpha: {
        clock: { now: 0, frozen: true },
        services: { fixture: { protocol: "http", version: 1, state: { records: [] } } },
      },
    },
  })

test("run assertions use only post-baseline namespace evidence and narrowly bounded allowances (#416)", () => {
  const observed = new FleetObservations("synthetic")
  observed.record({
    namespace: "alpha",
    service: "fixture",
    kind: "http",
    status: 404,
    unmatched: true,
    pathFingerprint: "earlier",
  })
  const baseline = observed.baseline("alpha", ["fixture"])
  observed.record({ namespace: "beta", service: "fixture", kind: "http", status: 500 })
  expect(observed.assertClean(baseline.id, "alpha", { fixture: empty }).clean).toBe(true)
  observed.record({
    namespace: "alpha",
    service: "fixture",
    kind: "http",
    status: 404,
    unmatched: true,
    pathFingerprint: "synthetic-path",
  })
  const failed = observed.assertClean(baseline.id, "alpha", { fixture: empty })
  expect(failed.clean).toBe(false)
  expect(failed.failures[0]).toMatchObject({ kind: "unmatched", journalReference: 3 })
  const allowances = [
    {
      kind: "unmatched" as const,
      service: "fixture",
      pathFingerprint: "synthetic-path",
      status: 404,
      maxCount: 1,
    },
  ]
  expect(observed.assertClean(baseline.id, "alpha", { fixture: empty }, { allowances }).clean).toBe(
    true,
  )
  expect(() =>
    observed.assertClean(
      baseline.id,
      "alpha",
      { fixture: empty },
      { allowances: [{ kind: "rejected", service: "fixture", maxCount: 100 }] },
    ),
  ).toThrow("exact operation")
  expect(
    observed.assertClean(
      baseline.id,
      "alpha",
      { fixture: { ...empty, pendingJobs: 1 } },
      { allowances },
    ).clean,
  ).toBe(false)
  expect(
    observed.assertClean(
      baseline.id,
      "alpha",
      { fixture: { ...empty, pendingJobs: 1 } },
      { allowances, allowCheckpointablePending: true },
    ).clean,
  ).toBe(true)
  observed.record({
    namespace: "alpha",
    service: "fixture",
    kind: "webhook",
    deliveryState: "failed",
  })
  expect(observed.assertClean(baseline.id, "alpha", { fixture: empty }, { allowances }).clean).toBe(
    false,
  )
})

test("trace capture redacts credentials, bounds recording, and refuses source-fleet replay (#422)", async () => {
  const observed = new FleetObservations("synthetic-source", {
    events: 10,
    traceEvents: 1,
    traceBytes: 10000,
  })
  observed.startTrace("alpha", archive(), true)
  const request = new Request("http://synthetic/thing?token=synthetic-query", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "synthetic-header" },
    body: JSON.stringify({ secret: "synthetic-body", data: "retained" }),
  })
  const token = observed.beginHTTP("alpha", "fixture", request)
  await observed.finishHTTP(token, Response.json({ ok: true }))
  const artifact = observed.trace("alpha")
  expect(JSON.stringify(artifact)).not.toContain("synthetic-query")
  expect(JSON.stringify(artifact)).not.toContain("synthetic-header")
  expect(JSON.stringify(artifact)).not.toContain("synthetic-body")
  expect(artifact.limitations).toContain("sensitive JSON body fields redacted")
  observed.control("alpha", "clock", { advance: 1 })
  expect(observed.trace("alpha").truncated).toBe(true)
  await expect(
    replayFleetTrace(artifact, { manifest: { id: "synthetic-source" } } as never),
  ).rejects.toThrow("separate")
})

function destination(url: string) {
  return {
    manifest: {
      id: "other",
      services: { fixture: { protocol: "http", url, adminUrl: `${url}/__admin` } },
    },
    connections: { services: {} },
    client: { importArchive: async () => {} },
  } as never
}

test("stream capture follows reads, keeps no text, replays a cancelled prefix and status poll", async () => {
  const obs = new FleetObservations("source")
  obs.startTrace("alpha", archive(), false, [], { streams: true, chunks: true })
  let now = 0,
    reads = 0
  const headers = { "content-type": "text/event-stream" }
  const prefix = ": heartbeat\r\n\r\ndata: one\n\ndata: two\n\nevent: tool\ndata: private\n\n"
  const token = obs.beginHTTP("alpha", "fixture", new Request("http://fixture/events"))
  const wrapped = await obs.finishHTTP(
    token,
    new Response(
      new ReadableStream(
        {
          pull(c) {
            reads++
            c.enqueue(new TextEncoder().encode(prefix))
          },
        },
        { highWaterMark: 0 },
      ),
      { headers },
    ),
    () => now,
  )
  expect(reads).toBe(0)
  if (!wrapped?.body) throw new Error("expected wrapped stream")
  const reader = wrapped.body.getReader()
  now = 100
  await reader.read()
  await reader.cancel()
  expect(reads).toBe(1)
  await obs.finishHTTP(
    obs.beginHTTP("alpha", "fixture", new Request("http://fixture/poll")),
    Response.json({ done: true }),
  )
  const trace = obs.trace("alpha", true)
  expect(trace.events[0]?.stream?.events).toHaveLength(4)
  expect(trace.events[0]?.stream?.chunks).toEqual([prefix.length])
  expect(trace.events[0]?.stream?.events[0]).toMatchObject({ at: 100, keepalive: true })
  expect(JSON.stringify(trace)).not.toContain("private")
  let script = prefix
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return req.url.endsWith("/poll")
        ? Response.json({ done: true })
        : new Response(`${script}data: stop\n\n`, { headers })
    },
  })
  try {
    const target = destination(server.url.origin)
    expect(await replayFleetTrace(trace, target)).toMatchObject({ matched: true, complete: true })
    script = prefix.replace("two", "new")
    expect((await replayFleetTrace(trace, target)).outcomes[0]).toMatchObject({
      matched: false,
      firstDivergence: 2,
    })
    script = ""
    expect(await replayFleetTrace(trace, target)).toMatchObject({ matched: false, complete: false })
  } finally {
    server.stop(true)
  }
})

test("open, truncated, failed and clean streams remain distinct and stopping preserves reads", async () => {
  for (const mode of ["open", "truncated", "error", "eof"] as const) {
    const obs = new FleetObservations("source")
    obs.startTrace("alpha", archive(), false, [], { streams: true, streamBytes: 12 })
    const token = obs.beginHTTP("alpha", "fixture", new Request("http://fixture/events"))
    const response = await obs.finishHTTP(
      token,
      new Response(
        new ReadableStream({
          start(c) {
            if (mode === "error") c.error(new Error("broken"))
            else {
              c.enqueue(new Uint8Array(mode === "truncated" ? 13 : 10))
              if (mode !== "open") c.close()
            }
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    )
    if (!response?.body) throw new Error("expected wrapped stream")
    if (mode !== "open") await response.arrayBuffer().catch(() => {})
    const trace = obs.trace("alpha", true)
    expect(trace.events[0]?.stream?.end).toBe(mode)
    if (mode === "open") {
      expect(trace.limitations.length).toBeGreaterThan(0)
      const reader = response.body.getReader()
      expect((await reader.read()).value?.length).toBe(10)
      await reader.cancel()
    }
  }
})

for (const kind of ["admission", "edit"])
  test(`barrier replay verifies overlapping ${kind} effects and bounds stalled responses`, async () => {
    const obs = new FleetObservations("source")
    obs.startTrace("alpha", archive(), true, [], { barriers: true })
    const begin = () =>
      obs.beginHTTP(
        "alpha",
        "fixture",
        new Request(`http://fixture/${kind}`, {
          method: "POST",
          headers: { "content-type": "application/json", "if-match": '"v1"' },
          body: JSON.stringify({ id: "same" }),
        }),
      )
    const a = begin(),
      b = begin()
    const result = (winner: boolean) =>
      Response.json({ winner }, { status: winner ? 201 : kind === "edit" ? 412 : 200 })
    await obs.finishHTTP(b, result(false))
    await obs.finishHTTP(a, result(true))
    const trace = obs.trace("alpha", true)
    expect(trace.events.map((e) => [e.begin, e.finish])).toEqual([
      [1, 4],
      [2, 3],
    ])
    const keys = new Set<string>()
    let stall = false
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const { id } = await req.json()
        if (req.headers.get("if-match") !== '"v1"') return new Response(null, { status: 400 })
        const winner = !keys.has(id)
        keys.add(id)
        if (winner || stall) await Bun.sleep(stall ? 100 : 10)
        return result(winner)
      },
    })
    try {
      const target = destination(server.url.origin)
      const report = await replayFleetTrace(trace, target, { verifyState: () => keys.size === 1 })
      expect(report.matched).toBe(true)
      expect(report.outcomes.map((o) => o.sequence)).toEqual([2, 1])
      stall = true
      await expect(replayFleetTrace(trace, target, { timeoutMs: 20 })).rejects.toThrow("barrier")
    } finally {
      server.stop(true)
    }
  })
