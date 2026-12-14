import { expect, test } from "bun:test"
import { createClock } from "@crvouga/mockingbird-service"
import { createRuntime, type HermesRuntime, type HermesRuntimeOptions } from "./src/index.js"
import { createServer } from "./src/server.js"

const runtime = (fixtures: HermesRuntimeOptions["fixtures"] = { profile: "v0.22.5" }) => {
  const clock = createClock(() => 1_700_000_000_000)
  clock.freeze()
  return createRuntime({ clock, fixtures })
}
function client(api: HermesRuntime, actor = "", ns = "default") {
  const call = (
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    key = "",
  ) =>
    api.fetch(
      new Request(`http://hermes.mock${path}`, {
        method,
        headers: {
          authorization: `Bearer ${actor}`,
          "content-type": "application/json",
          "idempotency-key": key,
          "x-mockingbird-namespace": ns,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const read = async (path: string, body?: unknown, method?: string) => {
    const r = await call(path, body, method)
    const data = await r.json()
    expect(r.ok, JSON.stringify(data)).toBe(true)
    return data
  }
  const create = async (session_id = "demo") =>
    (await read("/v1/runs", { input: "synthetic", session_id })).run_id as string
  const observe = (id: string, fields: unknown) =>
    read(`/__admin/hermes/runs/${id}/observe`, fields)
  return { call, read, create, observe }
}
const approval = {
  kind: "approval",
  prompt_id: "p1",
  description: "demo",
  choices: ["once", "deny"],
  timeout_s: 5,
}
const prompt = {
  kind: "clarify",
  prompt_id: "p2",
  question: "color?",
  choices: ["red", "blue"],
  multi_select: false,
  timeout_s: 3,
}

test("legacy approval is consumed once without running tools", async () => {
  const { create, observe, read, call } = client(runtime({ profile: "v2026.8.31" }))
  const id = await create()
  const path = `/v1/runs/${id}`
  await observe(id, {
    status: "waiting_for_approval",
    approval: { request_id: "p1", command: "synthetic" },
  })
  expect((await read(path)).approval.request_id).toBe("p1")
  const denial = { request_id: "p1", choice: "deny" }
  await read(`${path}/approval`, denial)
  expect((await read(path)).approval).toBeUndefined()
  expect((await call(`${path}/approval`, denial)).status).toBe(409)
})

test("only one concurrent answer wins, old generations and expired prompts stay inert", async () => {
  const r = runtime()
  const { create, observe, call, read } = client(r)
  const id = await create()
  const path = `/v1/runs/${id}`
  const wait = { status: "waiting_for_approval", pending_controls: [approval] }
  await observe(id, wait)
  expect(await read(path)).toMatchObject({
    execution_generation: 1,
    pending_controls: [{ ...approval, execution_generation: 1 }],
  })
  const answer = { request_id: "p1", choice: "deny", execution_generation: 1 }
  const post = (body: unknown) => call(`${path}/approval`, body)
  expect(await (await post({ ...answer, extra: 1 })).json()).toMatchObject({
    error: { code: "invalid_params" },
  })
  expect((await Promise.all([post(answer), post(answer)])).map((x) => x.status).sort()).toEqual([
    200, 409,
  ])
  await observe(id, { ...wait, execution_generation: 2 })
  expect((await post(answer)).status).toBe(409)
  expect((await read(path)).pending_controls).toHaveLength(1)
  r.namespaceClock("default").advance(5000)
  expect(await read(path)).toMatchObject({ status: "running", pending_controls: [] })
  expect((await post({ ...answer, execution_generation: 2 })).status).toBe(409)
})

test("clarify rejects stale and invalid answers, keeps unrelated approvals, survives lost reply", async () => {
  const r = runtime()
  const { create, observe, read, call } = client(r)
  const id = await create()
  const path = `/v1/runs/${id}`
  const ask = (prompt_id: string) =>
    observe(id, {
      status: "waiting_for_approval",
      pending_controls: [approval, { ...prompt, prompt_id }],
    })
  await ask("old")
  await ask("live")
  const reply = (request_id: string, answer: string) =>
    call(`${path}/clarify`, { request_id, execution_generation: 1, answer })
  expect((await reply("old", "blue")).status).toBe(409)
  expect((await reply("live", "green")).status).toBe(400)
  await read("/__admin/faults", { preset: "hermes_clarify_accepted_drop" })
  await expect(reply("live", "red")).rejects.toBeInstanceOf(TypeError)
  expect((await reply("live", "blue")).status).toBe(409)
  expect((await read(path)).pending_controls).toMatchObject([{ kind: "approval" }])
  const other = await create("other")
  const askText = (prompt_id: string) =>
    observe(other, { status: "running", pending_controls: [{ ...prompt, prompt_id, choices: [] }] })
  await askText("text")
  await read(`/v1/runs/${other}/clarify`, {
    request_id: "text",
    execution_generation: 1,
    answer: "a free answer",
  })
  await askText("timeout")
  r.namespaceClock("default").advance(3000)
  expect(
    (
      await call(`/v1/runs/${other}/clarify`, {
        request_id: "timeout",
        execution_generation: 1,
        answer: "too late",
      })
    ).status,
  ).toBe(409)
})

test("steering is delivered only at a tool boundary", async () => {
  expect(
    (await client(runtime({ profile: "v2026.8.31" })).read("/v1/capabilities")).features.run_steer,
  ).toBe(false)
  const { create, observe, read, call } = client(runtime({ profile: "v2026.9.24" }))
  expect((await read("/v1/capabilities")).features.run_steer).toBe(true)
  for (const consumed of [true, false]) {
    const id = await create()
    const path = `/v1/runs/${id}`
    const steer = () => call(`${path}/steer`, { input: "demo" })
    for (const status of ["queued", "waiting_for_approval", "stopping"]) {
      await observe(id, { status })
      const refusal = await steer()
      expect(refusal.status).toBe(409)
      expect(await refusal.json()).toMatchObject({ error: { code: "run_not_accepting_steer" } })
    }
    await observe(id, { status: "running" })
    expect(await (await steer()).json()).toMatchObject({ accepted: true })
    if (consumed) await observe(id, { status: "running", last_event: "tool.started" })
    await observe(id, { status: "completed" })
    expect((await read(path)).pending_steer).toBe(consumed ? undefined : "demo")
  }
})

test("a stranded admission blocks only its session until exact resolution, including after checkout", async () => {
  const r = runtime()
  const { create, observe, read, call } = client(r)
  const id = await create()
  const path = `/v1/runs/${id}`
  await observe(id, { status: "running" })
  const { admission_id, execution_generation } = await read(path)
  await read("/__admin/hermes/restart", { run_id: id })
  const cp = r.checkpoint()
  const submit = () => call("/v1/runs", { input: "new", session_id: "demo" })
  expect((await submit()).status).toBe(409)
  await create("other")
  const resolve = (a = admission_id, g = execution_generation) =>
    call(`${path}/resolve-unknown`, { admission_id: a, execution_generation: g })
  expect((await resolve("bad")).status).toBe(409)
  expect((await resolve(admission_id, 5)).status).toBe(409)
  expect((await resolve()).status).toBe(200)
  expect((await read(path)).status).toBe("cancelled")
  const replacement = await create()
  await resolve()
  expect((await read(`/v1/runs/${replacement}`)).status).toBe("queued")
  r.checkout(cp.id)
  expect(await read(path)).toMatchObject({
    admission_id,
    execution_generation,
    status: "unknown",
    session_id: "demo",
    run_id: id,
  })
  expect((await submit()).status).toBe(409)
})

test("synthetic SSE emits split UTF8, tool failures, virtual keepalives and a terminal observation", async () => {
  const r = runtime()
  const { create, read, call, observe } = client(r)
  const id = await create()
  await observe(id, { status: "running" })
  const response = await call(`/v1/runs/${id}/events`)
  expect(response.headers.get("content-type")).toContain("text/event-stream")
  const reader = response.body?.getReader()
  if (!reader) throw new Error("Missing stream")
  r.namespaceClock("default").advance(10000)
  const decoder = new TextDecoder()
  expect(decoder.decode((await reader.read()).value)).toBe(": keepalive\n\n")
  await read(`/__admin/hermes/runs/${id}/events`, {
    events: [
      { event: "tool.started" },
      { event: "tool.completed", error: true, preview: "blocked" },
      { event: "message.delta", delta: "💬" },
    ],
    chunk_bytes: 1,
  })
  await observe(id, { status: "completed", output: "💬" })
  let text = ""
  let pieces = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    pieces++
    text += decoder.decode(chunk.value, { stream: true })
  }
  expect(pieces).toBeGreaterThan(100)
  const frames = text
    .split("\n\n")
    .filter((x) => x.startsWith("data: "))
    .map((x) => JSON.parse(x.slice(6)))
  expect(frames.map((x) => x.event)).toEqual([
    "tool.started",
    "tool.completed",
    "message.delta",
    "run.completed",
  ])
  expect(frames.every((x) => x.run_id === id)).toBe(true)
  expect(frames[1]).toMatchObject({ error: true, preview: "blocked" })
  expect(frames[2].delta).toBe("💬")
  expect(text.endsWith(": stream closed\n\n")).toBe(true)
})
test("SSE disconnect and reader cancellation leave polling intact", async () => {
  for (const drop of [true, false]) {
    const { create, read, call, observe } = client(runtime())
    const id = await create()
    const path = `/v1/runs/${id}`
    await read(`/__admin/hermes/runs/${id}/events`, {
      events: [{ event: "message.delta", delta: "part" }],
      drop,
    })
    const reader = (await call(`${path}/events`)).body?.getReader()
    if (!reader) throw new Error("Missing stream")
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("part")
    if (drop) expect((await reader.read()).done).toBe(true)
    else await reader.cancel()
    await observe(id, { status: "completed", output: "partial" })
    expect((await read(path)).output).toBe("partial")
  }
})
const identities = {
  "fixture-alpha": { profile: "a", identity: "one" },
  "fixture-beta": { profile: "b", identity: "two" },
}
test("strict fixture labels isolate concurrent requests and never enter diagnostics or snapshots", async () => {
  const logs: unknown[] = []
  const r = createRuntime({
    fixtures: { identities, authFailure: 403 },
    onLog: (x) => logs.push(x),
  })
  const a = client(r, "fixture-alpha")
  const b = client(r, "fixture-beta")
  const submit = (who: ReturnType<typeof client>, input: string) =>
    who.call("/v1/runs", { input }, "POST", "same")
  for (const key of ["", "bad"]) expect((await submit(client(r, key), "demo")).status).toBe(403)
  expect(r.instance().runs.records.count()).toBe(0)
  const [first, second] = await Promise.all([submit(a, "a"), submit(b, "b")])
  expect([first.status, second.status]).toEqual([202, 202])
  const path = `/v1/runs/${(await first.json()).run_id}`
  expect((await submit(a, "b")).status).toBe(409)
  for (const response of [await b.call(path), await b.call(`${path}/stop`, {})]) {
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: "run_not_found" } })
  }
  expect((await a.read(path)).status).toBe("queued")
  await a.read("/__admin/hermes/revoke", identities["fixture-alpha"])
  expect((await a.call(path)).status).toBe(403)
  expect((await submit(b, "b")).status).toBe(202)
  expect(JSON.stringify([logs, r.journal.list(), r.checkpoint()])).not.toContain("fixture-")
  expect((await client(runtime({ identities })).call(path)).status).toBe(401)
})

test("capacity is atomic over Fetch and HTTP, replay precedes saturation, stopping holds a slot", async () => {
  for (const http of [false, true]) {
    const fixtures = { capacity: 2, profile: "v0.22.5" as const }
    const server = http ? await createServer({ fixtures }) : undefined
    try {
      const r = server?.runtime ?? runtime(fixtures)
      const { call, observe, read } = client(r)
      const submit = (key: string) =>
        server
          ? fetch(`${server.url}/v1/runs`, {
              method: "POST",
              headers: { "idempotency-key": key, "content-type": "application/json" },
              body: JSON.stringify({ input: key }),
            })
          : call("/v1/runs", { input: key }, "POST", key)
      const keys = ["a", "b", "c"]
      const responses = await Promise.all(keys.map(submit))
      expect(responses.map((x) => x.status).sort()).toEqual([202, 202, 429])
      const full = responses.findIndex((x) => x.status === 429)
      const accepted = responses.findIndex((x) => x.status === 202)
      expect(responses[full]?.headers.get("Retry-After")).toBe("1")
      expect(await responses[full]?.json()).toMatchObject({
        error: { type: "rate_limit_error", code: "rate_limit_exceeded" },
      })
      const admission = responses[accepted]
      if (!admission) throw new Error("Missing accepted response")
      const id = (await admission.json()).run_id
      const admittedKey = keys[accepted]
      const throttledKey = keys[full]
      if (!admittedKey || !throttledKey) throw new Error("Missing admission result")
      expect((await (await submit(admittedKey)).json()).replayed).toBe(true)
      await read(`/__admin/hermes/runs/${id}/events`, { events: [{ event: "tool.started" }] })
      r.namespaceClock("default").advance(301000)
      expect((await call(`/v1/runs/${id}/events`)).status).toBe(404)
      const checkpoint = r.checkpoint()
      await read(`/v1/runs/${id}/stop`, {})
      expect((await submit(throttledKey)).status).toBe(429)
      await observe(id, { status: "cancelled" })
      expect((await submit(throttledKey)).status).toBe(202)
      r.checkout(checkpoint.id)
      expect((await submit("fresh")).status).toBe(429)
      await observe(id, { status: "completed" })
      expect((await submit("fresh")).status).toBe(202)
      await client(r, "", "other").create()
      await read("/__admin/reset", {})
      expect((await submit("reset")).status).toBe(202)
    } finally {
      await server?.close()
    }
  }
  const { create } = client(runtime({ capacity: 0 }))
  await Promise.all(Array.from({ length: 12 }, () => create()))
})

test("explicit session fixtures survive run expiry, paginate stable ties and separate ownership", async () => {
  const r = runtime({ profile: "v0.22.5", identities })
  const { create, observe, read, call } = client(r, "fixture-alpha")
  const id = await create()
  const data = [
    { id: "m1", timestamp: 10, role: "user", content: "hello" },
    {
      id: "m2",
      timestamp: 10,
      role: "assistant",
      display_kind: "partial",
      tool_calls: [],
      content: "an",
    },
    { id: "m3", timestamp: 10, role: "assistant", content: "answer" },
  ]
  const seed = (name: string, messages: unknown[]) =>
    read(`/__admin/hermes/sessions/${name}`, {
      ...identities["fixture-alpha"],
      model: "fixture-model",
      messages,
    })
  await seed("demo", data)
  await seed("partial", data.slice(0, 2))
  await observe(id, {
    status: "completed",
    output: "answer",
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  })
  r.namespaceClock("default").advance(3700000)
  expect((await call(`/v1/runs/${id}`)).status).toBe(404)
  const path = "/api/sessions/demo"
  expect(await read(path)).toMatchObject({
    object: "hermes.session",
    session: { model: "fixture-model" },
  })
  expect(await read(`${path}/messages?order=latest&limit=2&offset=0`)).toMatchObject({
    data: data.slice(1),
    has_more: true,
  })
  expect(await read(`${path}/messages?order=latest&limit=2&offset=2`)).toMatchObject({
    data: data.slice(0, 1),
    has_more: false,
  })
  expect((await read("/api/sessions/partial/messages")).data).toEqual(data.slice(0, 2))
  expect(await (await call("/api/sessions/absent")).json()).toMatchObject({
    error: { code: "session_not_found" },
  })
  expect((await client(r, "fixture-beta").call(path)).status).toBe(403)
})

test("paused jobs, dropped creation, patch, scripted tick, manual delivery outage and deletion", async () => {
  const r = runtime()
  const { read, call } = client(r)
  await read("/__admin/faults", { preset: "hermes_job_accepted_drop" })
  const job = {
    name: "daily",
    prompt: "synthetic prompt",
    deliver: "local",
    schedule: "every 1m",
    paused: true,
    paused_reason: "later",
  }
  await expect(call("/api/jobs", job)).rejects.toBeInstanceOf(TypeError)
  expect((await read("/api/jobs")).jobs).toEqual([])
  const jobs = (await read("/api/jobs?include_disabled=true")).jobs
  expect(jobs).toHaveLength(1)
  const id = jobs[0].id
  const path = `/api/jobs/${id}`
  const outcome = (body: unknown) => read(`/__admin/hermes/jobs/${id}/outcomes`, body)
  const other = client(r, "", "other")
  await other.read("/api/jobs", { ...job, paused: false })
  r.clock.advance(61000)
  expect((await read(path)).job.last_run_at).toBeNull()
  expect((await other.read("/api/jobs")).jobs[0].last_status).toBe("ok")
  expect((await read(path, { name: "changed" }, "PATCH")).job).toMatchObject({
    name: "changed",
    deliver: "local",
    paused_reason: "later",
  })
  await outcome({ status: "error", error: "executor" })
  await outcome({ status: "ok", delivery_error: "offline" })
  expect((await read(`${path}/resume`, {})).job.next_run_at).toBeTruthy()
  r.namespaceClock("default").advance(61000)
  expect((await read(path)).job).toMatchObject({
    last_status: "error",
    last_error: "executor",
    failure_streak: 1,
    last_delivery_error: null,
  })
  expect((await read(`${path}/run`, {})).job).toMatchObject({
    last_status: "ok",
    last_error: null,
    failure_streak: 0,
    last_delivery_error: "offline",
  })
  await read(`${path}/pause`, {})
  expect((await read("/api/jobs")).jobs).toHaveLength(0)
  await read(`${path}/resume`, {})
  await read(path, undefined, "DELETE")
  r.namespaceClock("default").advance(61000)
  expect((await call(path)).status).toBe(404)
  expect(JSON.stringify(r.journal.list())).not.toContain("synthetic prompt")
})
test("extended receipts preserve partial results, fallback model, cache and cost per turn", async () => {
  const r = runtime()
  const { call, read, observe } = client(r)
  const counts = { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
  const routing = { provider: "fixture", model: "served", requested: { model: "requested" } }
  const cases = [
    {
      status: "completed",
      output: "half",
      partial: true,
      runtime: routing,
      usage: {
        ...counts,
        cache_read_tokens: 0,
        cache_write_tokens: 2,
        model: "served",
        cost_status: "included",
        actual_cost_usd: 0,
      },
    },
    {
      status: "completed",
      output: "half",
      usage: {
        ...counts,
        cost_status: "known",
        cost_source: "fixture",
        actual_cost_usd: 0.01,
        estimated_cost_usd: 0.011,
      },
    },
    {
      status: "failed",
      error: "cut off",
      output: "half",
      turn_exit_reason: "limit",
      partial: true,
      usage: { ...counts, cost_status: "unknown" },
    },
    { status: "failed", error: "failure" },
    { status: "failed", error: "cut off", output: "half" },
  ]
  for (const [i, fields] of cases.entries()) {
    const submit = () => call("/v1/runs", { input: "synthetic" }, "POST", String(i))
    const id = (await (await submit()).json()).run_id
    const path = `/v1/runs/${id}`
    for (const n of [-1, 1.5])
      expect(
        (
          await call(`/__admin/hermes/runs/${id}/observe`, {
            status: "completed",
            usage: { ...counts, cache_read_tokens: n },
          })
        ).status,
      ).toBe(400)
    await (await call(`${path}/events`)).body?.cancel()
    const first = await observe(id, fields)
    expect(first).toMatchObject(fields)
    if (!("partial" in fields)) expect(first.partial).toBeUndefined()
    if (!("output" in fields)) expect(first.output).toBeUndefined()
    const checkpoint = r.checkpoint()
    expect(await read(path)).toEqual(first)
    expect((await (await submit()).json()).replayed).toBe(true)
    r.checkout(checkpoint.id)
    expect(await read(path)).toEqual(first)
  }
  const legacy = client(runtime({ profile: "v2026.8.31" }))
  const id = await legacy.create()
  expect((await legacy.call(`/__admin/hermes/runs/${id}/observe`, cases[0])).status).toBe(400)
})

test("session deletion distinguishes races, pre-mutation failures, and lost acknowledgements", async () => {
  const r = runtime({ profile: "v0.22.5", identities })
  const { call, read, observe, create } = client(r, "fixture-alpha")
  const other = client(r, "fixture-alpha", "other")
  const id = await create()
  await observe(id, { status: "completed", output: "done" })
  const path = "/api/sessions/demo"
  const fixture = {
    ...identities["fixture-alpha"],
    model: "synthetic",
    messages: [{ id: 1, timestamp: 1, role: "assistant", content: "done" }],
  }
  const seed = () => read("/__admin/hermes/sessions/demo", fixture)
  await seed()
  await other.read("/__admin/hermes/sessions/demo", fixture)
  const remove = () => call(path, undefined, "DELETE")
  expect((await client(r, "fixture-beta").call(path, undefined, "DELETE")).status).toBe(403)
  expect(await (await call("/api/sessions/demo/other", undefined, "DELETE")).json()).toEqual({
    message: "page not found",
  })
  await read("/__admin/faults", { operationId: "SessionDelete", count: 1, status: 503 })
  expect((await remove()).status).toBe(503)
  expect((await read(`${path}/messages`)).data).toEqual(fixture.messages)
  expect(await read(path, undefined, "DELETE")).toEqual({
    object: "hermes.session.deleted",
    id: "demo",
    deleted: true,
  })
  for (const resource of [path, `${path}/messages`])
    expect(await (await call(resource)).json()).toMatchObject({
      error: { code: "session_not_found" },
    })
  await seed()
  await read("/__admin/faults", { preset: "hermes_session_already_gone" })
  expect(await read(path, undefined, "DELETE")).toEqual({
    object: "hermes.session.deleted",
    id: "demo",
    deleted: false,
  })
  expect((await call(path)).status).toBe(404)
  await seed()
  await read("/__admin/faults", { preset: "hermes_session_deleted_drop" })
  await expect(remove()).rejects.toBeInstanceOf(TypeError)
  const retry = await remove()
  expect(retry.status).toBe(404)
  expect(await retry.json()).toMatchObject({ error: { code: "session_not_found" } })
  expect((await other.read(`${path}/messages`)).data).toEqual(fixture.messages)
})

test("cron history filters before paging, keeps ties deterministic and survives pause and run expiry", async () => {
  const r = runtime()
  const { read, call, create, observe } = client(r)
  const job = (name: string) => read("/api/jobs", { name, schedule: "every 1h" })
  const first = (await job("first")).job.id
  const second = (await job("second")).job.id
  const sessions = [
    { id: `cron_${first}_100`, job_id: first, started_at: 100, title: "old" },
    { id: "opaque", job_id: second, started_at: 200, title: "recent" },
    { id: "compacted", job_id: first, started_at: 200, title: "compacted", compacted: true },
    { id: "interactive", started_at: 300, title: "latest", source: "api" },
  ]
  const run = await create("opaque")
  await observe(run, { status: "completed", output: "recent" })
  for (const { id, ...metadata } of sessions) {
    await read(`/__admin/hermes/sessions/${id}`, {
      model: "fixture",
      source: "cron",
      ...metadata,
      messages: [
        { id: 1, timestamp: metadata.started_at, role: "assistant", content: metadata.title },
      ],
    })
  }
  const path = "/api/sessions?source=cron&limit=2"
  const latest = `${path}&include_compacted=true`
  const [old, recent, compacted] = sessions
  expect(await read(path)).toMatchObject({ object: "list", data: [recent, old], has_more: false })
  expect(await read(latest)).toMatchObject({ data: [recent, compacted], has_more: true })
  expect((await read(`${latest}&offset=2`)).data).toMatchObject([old])
  expect((await read("/api/sessions?limit=1")).data).toMatchObject([{ id: "interactive" }])
  expect((await read("/api/sessions?source=missing")).data).toEqual([])
  await read(`/api/jobs/${second}/pause`, {})
  r.namespaceClock("default").advance(3700000)
  expect((await call(`/v1/runs/${run}`)).status).toBe(404)
  expect((await read(latest)).data).toMatchObject([recent, compacted])
  expect((await read("/api/sessions/opaque/messages")).data).toMatchObject([{ content: "recent" }])
  expect((await client(r, "", "other").read(latest)).data).toEqual([])
  await read("/__admin/faults", { operationId: "SessionList", status: 503, count: 1 })
  expect((await call(path)).status).toBe(503)
})
