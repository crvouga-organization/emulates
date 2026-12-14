import { expect, test } from "bun:test"
import { createClock } from "@crvouga/mockingbird-service"
import { createRuntime } from "./src/index.js"

const base = "/api/v1/workspaces/demo/"
const project = "11111111-1111-4111-8111-111111111111"
const asset = "22222222-2222-4222-8222-222222222222"
function setup() {
  const clock = createClock(() => 1700000000000)
  clock.freeze()
  const runtime = createRuntime({
    clock,
    installations: [
      {
        clientId: "demo",
        clientSecret: "synthetic",
        installationId: "first",
        workspace: "demo",
        expiresIn: 30,
      },
      { clientId: "demo", clientSecret: "synthetic", installationId: "second", workspace: "other" },
      {
        clientId: "demo",
        clientSecret: "synthetic",
        installationId: "disabled",
        workspace: "demo",
        disabled: true,
      },
    ],
  })
  function call(
    path: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    ns = "default",
  ) {
    return runtime.fetch(
      new Request(new URL(path, "https://plane.mock"), {
        method,
        headers: {
          "x-api-key": "fixture",
          "x-mockingbird-namespace": ns,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  }
  async function read(path: string, body?: unknown, method?: string) {
    const r = await call(path, body, method)
    const data = await r.json()
    expect(r.ok, JSON.stringify(data)).toBe(true)
    return data
  }
  const seed = (body: unknown) => read("/__admin/plane/wiki/demo", body)
  return { runtime, call, read, seed }
}
const pages = [
  { id: "root", name: "Root", description_html: "<p>Hello</p>", collection_id: "first" },
  { id: "child", name: "Child", parent_id: "root", collection_id: "first", access: 1 },
  {
    id: "archived",
    name: "Archived",
    collection_id: "second",
    archived_at: "2020-01-01T00:00:00Z",
  },
  { id: "project", project_id: project, name: "Project notes" },
]
const collections = [
  { id: "first", name: "One", wrapped: false },
  { id: "second", name: "Two", wrapped: false },
]
test("wiki cursors, partial sync checkout, independent edits and transient failures", async () => {
  const { runtime, seed, read, call } = setup()
  await seed({ pages, collections })
  const path = `${base}pages/`
  const list = await read(`${path}?per_page=2`)
  expect(list.results).toHaveLength(2)
  expect(list.next_page_results).toBe(true)
  const cp = runtime.checkpoint()
  await read("/__admin/faults", { operationId: "ListWorkspacePages", status: 429, count: 1 })
  const next = `${path}?per_page=2&cursor=${encodeURIComponent(list.next_cursor)}`
  expect((await call(next)).status).toBe(429)
  const all = [...list.results, ...(await read(next)).results]
  expect(all).toHaveLength(3)
  expect(all).toContainEqual(
    expect.objectContaining({
      id: "child",
      access: 1,
      parent_id: "root",
      collection_id: "first",
      deleted_at: null,
    }),
  )
  expect((await read(`${base}projects/${project}/pages/`)).results).toMatchObject([
    { id: "project" },
  ])
  expect((await read(`${base}projects/empty/pages/`)).results).toEqual([])
  const resource = `${base}projects/${project}/pages/project/`
  await read(resource, { description_html: "updated" }, "PATCH")
  expect(await read(resource)).toMatchObject({ name: "Project notes", description_html: "updated" })
  await read(resource, { name: "Edited" }, "PUT")
  expect((await read(resource)).name).toBe("Edited")
  expect((await call(`${path}project/`)).status).toBe(404)
  expect((await call(`${path}archived/`, { description_html: "updated" }, "PATCH")).status).toBe(
    400,
  )
  const before = await read(`${path}child/`)
  const patch = { description_html: "<p>Local change</p>" }
  await read(`${path}child/`, patch, "PATCH")
  const changed = await read(`${path}child/`)
  expect(changed).toMatchObject({ ...patch, parent_id: "root", collection_id: "first", access: 1 })
  expect(Date.parse(changed.updated_at)).toBeGreaterThan(Date.parse(before.updated_at))
  expect((await read(path)).results).toContainEqual(
    expect.objectContaining({ id: "child", updated_at: changed.updated_at }),
  )
  runtime.clock.advance(5000)
  await seed({ pages: [{ id: "child", description_html: "remote", updated_by: "writer" }] })
  expect(await read(`${path}child/`)).toMatchObject({
    description_html: "remote",
    updated_by: "writer",
    parent_id: "root",
  })
  await read("/__admin/faults", { operationId: "GetWorkspacePage", status: 403, count: 1 })
  expect((await call(`${path}child/`)).status).toBe(403)
  runtime.checkout(cp.id)
  expect(await read(`${path}child/`)).toEqual(before)
  expect((await (await call(path, undefined, "GET", "other")).json()).results).toEqual([])
  await read("/__admin/reset", {})
  expect((await read(path)).results).toEqual([])
})

test("collection roots, optional wrapped rows, moves and independent access failures", async () => {
  const { seed, read, call } = setup()
  await seed({ collections, pages })
  expect(await read(`${base}collections/`)).toHaveLength(2)
  const path = `${base}collections/first/pages/`
  expect((await read(path)).results).toMatchObject([{ id: "root" }])
  await seed({ collections: [{ id: "first", name: "One", wrapped: true }] })
  expect((await read(path)).results).toMatchObject([
    { page: { id: "root" }, collection_id: "first" },
  ])
  await read("/__admin/faults", { operationId: "ListCollectionPages", status: 403, count: 1 })
  expect((await call(path)).status).toBe(403)
  const index = (await read(`${base}pages/`)).results
  expect(index.filter((p: { collection_id: string }) => p.collection_id === "first")).toHaveLength(
    2,
  )
  await seed({ pages: [{ id: "root", collection_id: "second" }] })
  expect((await read(path)).results).toEqual([])
  const moved = await read(`${base}collections/second/pages/?per_page=1`)
  expect(moved.next_page_results).toBe(true)
  const next = await read(
    `${base}collections/second/pages/?per_page=1&cursor=${encodeURIComponent(moved.next_cursor)}`,
  )
  expect([...moved.results, ...next.results]).toContainEqual(
    expect.objectContaining({ id: "root", collection_id: "second" }),
  )
})

test("workspace inline assets issue expiring HTTPS links for exact fixture bytes", async () => {
  const { runtime, seed, read, call } = setup()
  const html = `<img data-asset-id="${asset}">`
  const bytes =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  const image = { id: asset, name: "icon.png", content_type: "image/png", base64: bytes, ttl_s: 2 }
  await seed({ assets: [image], pages: [{ id: "one", name: "One", description_html: html }] })
  expect((await read(`${base}pages/one/`)).description_html).toContain(asset)
  const path = `${base}assets/${asset}/`
  const { asset_name, asset_url } = await read(path)
  expect(asset_name).toBe("icon.png")
  expect(new URL(asset_url).protocol).toBe("https:")
  const get = (url: string) => runtime.fetch(new Request(url))
  const response = await get(asset_url)
  expect(response.headers.get("content-type")).toBe("image/png")
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(
    Uint8Array.from(atob(bytes), (x) => x.charCodeAt(0)),
  )
  runtime.clock.advance(2001)
  expect((await get(asset_url)).status).toBe(403)
  expect((await get((await read(path)).asset_url)).status).toBe(200)
  expect((await call(path.replace("demo", "other"))).status).toBe(404)
  expect((await call(path.replace(asset, "missing"))).status).toBe(404)
  await seed({ assets: [{ ...image, redirect: "https://cdn.example.invalid/redirect" }] })
  expect((await get((await read(path)).asset_url)).status).toBe(302)
  await seed({ assets: [{ ...image, base64: btoa("not an image") }] })
  expect(await (await get((await read(path)).asset_url)).text()).toBe("not an image")
})

test("named namespaces retain independent inline downloads without authentication headers", async () => {
  const { runtime, call } = setup()
  for (const ns of ["one", "two"]) {
    const data = { id: asset, name: "demo.png", content_type: "image/png", base64: btoa(ns) }
    const seeded = await call("/__admin/plane/wiki/demo", { assets: [data] }, "POST", ns)
    expect(seeded.status).toBe(200)
  }
  for (const ns of ["one", "two"]) {
    const lookup = await call(`${base}assets/${asset}/`, undefined, "GET", ns)
    const { asset_url } = await lookup.json()
    const download = await runtime.fetch(new Request(asset_url))
    expect(await download.text()).toBe(ns)
    const tampered = new URL(asset_url)
    tampered.searchParams.set("signature", "invalid")
    expect((await runtime.fetch(new Request(tampered))).status).toBe(403)
  }
})

test("installation exchanges authenticate only their workspace and expire independently", async () => {
  const { runtime, read, call } = setup()
  function exchange(id = "first", secret = "synthetic") {
    return runtime.fetch(
      new Request("https://plane.mock/auth/o/token/", {
        method: "POST",
        headers: { authorization: `Basic ${btoa(`demo:${secret}`)}` },
        body: new URLSearchParams({ grant_type: "client_credentials", app_installation_id: id }),
      }),
    )
  }
  const path = `${base}projects/${project}/work-items/`
  const bearer = (token: string) =>
    runtime.fetch(
      new Request(`https://plane.mock${path}`, { headers: { authorization: `Bearer ${token}` } }),
    )
  const first = await (await exchange()).json()
  expect(first.expires_in).toBe(30)
  expect((await bearer(first.access_token)).status).toBe(200)
  expect((await bearer(first.access_token)).status).toBe(200)
  expect(runtime.journal.list({ operationId: "InstallationToken" })).toHaveLength(1)
  expect((await bearer((await (await exchange("second")).json()).access_token)).status).toBe(403)
  expect((await call(path)).status).toBe(200)
  runtime.clock.advance(31000)
  expect((await bearer(first.access_token)).status).toBe(401)
  expect((await exchange("first", "bad")).status).toBe(401)
  expect((await exchange("disabled")).status).toBe(403)
  await read("/__admin/faults", { operationId: "InstallationToken", status: 503, count: 1 })
  expect((await exchange()).status).toBe(503)
  const refreshed = await (await exchange()).json()
  expect(refreshed.access_token).not.toBe(first.access_token)
  expect((await bearer(refreshed.access_token)).status).toBe(200)
  expect(JSON.stringify(runtime.journal.list())).not.toContain(first.access_token)
  expect(JSON.stringify(runtime.journal.list())).not.toContain(btoa("demo:synthetic"))
})
