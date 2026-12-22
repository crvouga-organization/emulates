import { describe, expect, test } from "bun:test"
import { createRuntime, DEFAULT_MARKETING_DOCS, PAYLOAD_CMS_PRESETS } from "./src/index.js"
import { createServer } from "./src/server.js"
import { createDefault, type Fetch, PayloadCmsConsumer } from "./test/consumer.js"

const API = "http://payload.mock"

const harness = () => {
  const runtime = createRuntime()
  const fetchImpl: Fetch = (input, init) => runtime.fetch(new Request(input, init))
  const admin = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
    runtime.fetch(
      new Request(`${API}/__admin${path}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const get = async (path: string) => {
    const response = await runtime.fetch(new Request(`${API}${path}`))
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }
  return { runtime, fetchImpl, admin, get, consumer: new PayloadCmsConsumer(API, fetchImpl) }
}

describe("S25 Payload CMS acceptance: our referral-content client against the mock", () => {
  test("the consumer's exact query answers Payload's paginated envelope with the active referral card", async () => {
    const { consumer, get } = harness()
    const page = await get(
      "/api/marketing?where[type][equals]=referral&where[isActive][equals]=true&limit=1",
    )
    expect(page.status).toBe(200)
    expect(page.body).toMatchObject({
      totalDocs: 1,
      limit: 1,
      totalPages: 1,
      page: 1,
      pagingCounter: 1,
      hasPrevPage: false,
      hasNextPage: false,
      prevPage: null,
      nextPage: null,
    })
    const active = DEFAULT_MARKETING_DOCS[1]
    expect(await consumer.getReferralContent()).toEqual({
      card: {
        title: active?.cardTitle as string,
        subtitle: active?.cardSubtitle as string,
        description: active?.cardDescription as string,
      },
      cta: { title: active?.ctaTitle as string, actionText: active?.ctaActionText as string },
      share: { message: active?.shareMessage as string },
      message: active?.shareMessage as string,
    })
    expect(consumer.warnings).toEqual([])
  })

  test("admin-seeded docs drive the card; missing fields merge with the defaults", async () => {
    const { consumer, admin, runtime } = harness()
    runtime.clock.set(Date.parse("2026-09-01T00:00:00.000Z"))
    const created = await admin("/collections/marketing/docs", {
      name: "Fall referral",
      type: "referral",
      isActive: true,
      cardTitle: "Fall Rewards",
      shareMessage: "Fall share",
    })
    expect(created.status).toBe(201)
    expect(((await created.json()) as { id: number }).id).toBe(4)
    const content = await consumer.getReferralContent()
    // Newest first (-createdAt), so the new card wins over the June one.
    expect(content.card.title).toBe("Fall Rewards")
    expect(content.card.subtitle).toBe(createDefault().card.subtitle)
    expect(content.cta).toEqual(createDefault().cta)
    expect(content.share.message).toBe("Fall share")
    expect(content.message).toBe("Fall share")
    await admin("/collections/marketing/docs/4", { isActive: false }, "PATCH")
    expect((await consumer.getReferralContent()).card.title).toBe("Give $150, Get Rewarded")
    await admin("/collections/marketing/docs/2", undefined, "DELETE")
    expect(await consumer.getReferralContent()).toEqual(createDefault())
    expect(consumer.warnings.at(-1)).toBe(
      "No active referral content found in CMS. Falling back to default content.",
    )
  })

  test("the where subset: operators, and/or, sort, paging, and Payload's 400 for an unknown path", async () => {
    const { get, admin } = harness()
    await admin(
      "/collections/marketing",
      {
        docs: Array.from({ length: 12 }, (_, i) => ({
          id: i + 1,
          name: `Doc ${i + 1}`,
          type: i % 3 === 0 ? "banner" : "referral",
          isActive: i % 2 === 0,
          createdAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
          updatedAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        })),
      },
      "PUT",
    )
    const ids = (body: Record<string, unknown>) => (body.docs as { id: number }[]).map((d) => d.id)
    expect(ids((await get("/api/marketing?limit=3&sort=id")).body)).toEqual([1, 2, 3])
    const second = (await get("/api/marketing?limit=5&page=2&sort=id")).body
    expect(ids(second)).toEqual([6, 7, 8, 9, 10])
    expect(second).toMatchObject({
      totalDocs: 12,
      totalPages: 3,
      pagingCounter: 6,
      prevPage: 1,
      nextPage: 3,
    })
    expect(ids((await get("/api/marketing?where[id][in]=2,4,6&sort=id")).body)).toEqual([2, 4, 6])
    expect(ids((await get("/api/marketing?where[id][greater_than]=10&sort=-id")).body)).toEqual([
      12, 11,
    ])
    expect(
      ids((await get("/api/marketing?where[type][not_equals]=referral&sort=id")).body),
    ).toEqual([1, 4, 7, 10])
    expect(ids((await get("/api/marketing?where[name][like]=doc 1&sort=id&limit=0")).body)).toEqual(
      [1, 10, 11, 12],
    )
    expect(
      ids(
        (await get("/api/marketing?where[or][0][id][equals]=1&where[or][1][id][equals]=12&sort=id"))
          .body,
      ),
    ).toEqual([1, 12])
    expect(
      ids(
        (
          await get(
            "/api/marketing?where[and][0][type][equals]=banner&where[and][1][isActive][equals]=true&sort=id",
          )
        ).body,
      ),
    ).toEqual([1, 7])
    const bad = await get("/api/marketing?where[nope][equals]=1")
    expect(bad).toEqual({
      status: 400,
      body: { errors: [{ message: "The following path cannot be queried: nope" }] },
    })
    expect((await get("/api/marketing/99")).status).toBe(404)
    expect((await get("/api/marketing/7")).body).toMatchObject({ id: 7, type: "banner" })
  })

  test("any other seeded collection is served under /api/<slug> too", async () => {
    const { get, admin } = harness()
    await admin("/collections/posts", { docs: [{ id: 1, title: "Hello", slug: "hello" }] }, "PUT")
    expect((await get("/api/posts?where[slug][equals]=hello")).body).toMatchObject({ totalDocs: 1 })
    expect((await get("/api/posts/1")).body).toMatchObject({ title: "Hello" })
    expect((await get("/api/unknown")).status).toBe(404)
  })

  test("every failure preset makes our client fall back to the default content", async () => {
    for (const preset of [
      "server_error",
      "forbidden",
      "collection_not_found",
      "no_active_docs",
      "malformed_json",
      "unavailable",
      "connection_drop",
    ]) {
      const { runtime, consumer } = harness()
      runtime.applyPreset(preset, "default", { count: 1 })
      expect(await consumer.getReferralContent()).toEqual(createDefault())
      expect(consumer.warnings.length + consumer.errors.length).toBeGreaterThan(0)
      // One-shot: the next read reaches the CMS again.
      expect((await consumer.getReferralContent()).card.title).toBe("Give $150, Get Rewarded")
    }
    expect(Object.keys(PAYLOAD_CMS_PRESETS)).toEqual(
      expect.arrayContaining(["server_error", "no_active_docs", "malformed_json", "slow"]),
    )
  })

  test("with no PAYLOAD_CMS_API_URL the client never calls out", async () => {
    const calls: string[] = []
    const consumer = new PayloadCmsConsumer("", async (input) => {
      calls.push(input)
      return new Response("{}")
    })
    expect(await consumer.getReferralContent()).toEqual(createDefault())
    expect(calls).toEqual([])
  })

  test("namespaces by /__admin/ns/ prefix on the base URL and by header isolate workers", async () => {
    const { runtime, fetchImpl, admin } = harness()
    await admin("/collections/marketing/docs/2?namespace=w1", { cardTitle: "Worker one" }, "PATCH")
    expect(
      (await new PayloadCmsConsumer(`${API}/__admin/ns/w1`, fetchImpl).getReferralContent()).card
        .title,
    ).toBe("Worker one")
    expect((await new PayloadCmsConsumer(API, fetchImpl).getReferralContent()).card.title).toBe(
      "Give $150, Get Rewarded",
    )
    const viaHeader = await runtime.fetch(
      new Request(`${API}/api/marketing/2`, { headers: { "x-emulates-namespace": "w1" } }),
    )
    expect(viaHeader.headers.get("x-emulates")).toMatch(/^payload-cms@.*; ns=w1$/)
    expect(((await viaHeader.json()) as { cardTitle: string }).cardTitle).toBe("Worker one")
    const journal = await (
      await runtime.fetch(new Request(`${API}/__admin/requests?namespace=w1`))
    ).json()
    expect(JSON.stringify(journal)).toContain("FindDocuments")
  })
})

describe("served over HTTP", () => {
  test("our client works against the node server with plain fetch", async () => {
    const server = await createServer()
    try {
      const consumer = new PayloadCmsConsumer(server.url, (input, init) => fetch(input, init))
      expect((await consumer.getReferralContent()).card.title).toBe("Give $150, Get Rewarded")
      const health = await fetch(`${server.url}/__admin/health`)
      expect(health.headers.get("x-emulates")).toMatch(/^payload-cms@/)
    } finally {
      await server.close()
    }
  })
})

describe("relationship population with depth (#1340)", () => {
  const ts = "2026-06-01T00:00:00.000Z"
  const doc = (id: number, fields: Record<string, unknown>) => ({
    id,
    createdAt: ts,
    updatedAt: ts,
    ...fields,
  })

  const createRelationalHarness = (options?: { defaultDepth?: number }) => {
    const runtime = createRuntime({
      ...(options?.defaultDepth !== undefined ? { defaultDepth: options.defaultDepth } : {}),
      collections: {
        media: [
          doc(100, { filename: "logo.png", mimeType: "image/png" }),
          doc(101, { filename: "hero.jpg", mimeType: "image/jpeg" }),
        ],
        companies: [doc(20, { name: "Acme Corp", logo: 100 })],
        authors: [
          doc(10, { name: "Ada Lovelace", company: 20, avatar: 101 }),
          doc(11, { name: "Grace Hopper", company: null }),
        ],
        tags: [doc(30, { label: "typescript" }), doc(31, { label: "cms" })],
        pages: [doc(40, { slug: "about", title: "About Us" })],
        posts: [
          doc(1, {
            title: "Hello Payload",
            author: 10,
            heroImage: 101,
            tags: [30, 31],
            featured: { relationTo: "pages", value: 40 },
            related: [
              { relationTo: "pages", value: 40 },
              { relationTo: "authors", value: 11 },
            ],
            meta: { image: 100 },
            blocks: [
              { blockType: "callout", author: 10 },
              { blockType: "callout", author: 11 },
            ],
          }),
        ],
      },
      relationships: {
        companies: { logo: "media" },
        authors: { company: "companies", avatar: "media" },
        posts: {
          author: "authors",
          heroImage: "media",
          tags: { relationTo: "tags", hasMany: true },
          featured: { relationTo: ["pages", "authors"] },
          related: { relationTo: ["pages", "authors"], hasMany: true },
          "meta.image": "media",
          "blocks.author": "authors",
        },
      },
    })
    const get = async (path: string) => {
      const response = await runtime.fetch(new Request(`${API}${path}`))
      return { status: response.status, body: (await response.json()) as Record<string, unknown> }
    }
    const admin = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
      runtime.fetch(
        new Request(`${API}/__admin${path}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      )
    return { runtime, get, admin }
  }

  test("single relationship, upload, hasMany, polymorphic, and nested fields respect depth=0, 1, 2, 3 and default depth=2", async () => {
    const { get } = createRelationalHarness()

    // depth=0: ids only (and polymorphic keeps { relationTo, value: id })
    const d0 = (await get("/api/posts/1?depth=0")).body
    expect(d0.author).toBe(10)
    expect(d0.heroImage).toBe(101)
    expect(d0.tags).toEqual([30, 31])
    expect(d0.featured).toEqual({ relationTo: "pages", value: 40 })
    expect(d0.related).toEqual([
      { relationTo: "pages", value: 40 },
      { relationTo: "authors", value: 11 },
    ])
    expect(d0.meta).toEqual({ image: 100 })
    expect(d0.blocks).toEqual([
      { blockType: "callout", author: 10 },
      { blockType: "callout", author: 11 },
    ])

    // depth=1: first level populated, second level stays ids
    const d1 = (await get("/api/posts/1?depth=1")).body
    expect(d1.author).toMatchObject({ id: 10, name: "Ada Lovelace", company: 20, avatar: 101 })
    expect(d1.heroImage).toMatchObject({ id: 101, filename: "hero.jpg" })
    expect(d1.tags).toEqual([
      expect.objectContaining({ id: 30, label: "typescript" }),
      expect.objectContaining({ id: 31, label: "cms" }),
    ])
    expect(d1.featured).toEqual({
      relationTo: "pages",
      value: expect.objectContaining({ id: 40, slug: "about" }),
    })
    expect(d1.related).toEqual([
      { relationTo: "pages", value: expect.objectContaining({ id: 40, title: "About Us" }) },
      { relationTo: "authors", value: expect.objectContaining({ id: 11, name: "Grace Hopper" }) },
    ])
    expect(d1.meta).toEqual({ image: expect.objectContaining({ id: 100, filename: "logo.png" }) })
    expect(d1.blocks).toEqual([
      { blockType: "callout", author: expect.objectContaining({ id: 10, company: 20 }) },
      { blockType: "callout", author: expect.objectContaining({ id: 11, company: null }) },
    ])

    // omitted depth defaults to 2: author -> company populated, company.logo stays id 100
    const dDefault = (await get("/api/posts/1")).body
    expect(dDefault.author).toMatchObject({
      id: 10,
      name: "Ada Lovelace",
      company: { id: 20, name: "Acme Corp", logo: 100 },
      avatar: { id: 101, filename: "hero.jpg" },
    })

    // depth=3: author -> company -> logo all populated
    const d3 = (await get("/api/posts/1?depth=3")).body
    expect(d3.author).toMatchObject({
      id: 10,
      company: {
        id: 20,
        name: "Acme Corp",
        logo: { id: 100, filename: "logo.png" },
      },
    })

    // List endpoint also populates and supports where filters on raw relationship ids
    const list1 = (await get("/api/posts?where[author][equals]=10&depth=1")).body
    expect(list1.totalDocs).toBe(1)
    expect((list1.docs as Record<string, unknown>[])[0]?.author).toMatchObject({
      id: 10,
      company: 20,
    })

    // Stored state was never mutated: re-reading with depth=0 still yields raw ids
    const d0Again = (await get("/api/posts/1?depth=0")).body
    expect(d0Again.author).toBe(10)
    expect(d0Again.tags).toEqual([30, 31])
  })

  test("configured defaultDepth applies when depth is omitted and can be overridden per request or via admin config", async () => {
    const { get, admin } = createRelationalHarness({ defaultDepth: 0 })

    // Default is now 0
    expect((await get("/api/posts/1")).body.author).toBe(10)
    // Explicit depth=1 overrides defaultDepth
    expect((await get("/api/posts/1?depth=1")).body.author).toMatchObject({
      id: 10,
      company: 20,
    })

    // Update defaultDepth via admin config
    const cfgRes = await admin("/config", { defaultDepth: 1 }, "PUT")
    expect(cfgRes.status).toBe(200)
    expect((await cfgRes.json()) as Record<string, unknown>).toMatchObject({ defaultDepth: 1 })
    expect((await get("/api/posts/1")).body.author).toMatchObject({ id: 10, company: 20 })

    // Negative depth clamps to 0; non-numeric falls back to defaultDepth
    expect((await get("/api/posts/1?depth=-2")).body.author).toBe(10)
    expect((await get("/api/posts/1?depth=abc")).body.author).toMatchObject({
      id: 10,
      company: 20,
    })
  })

  test("missing or deleted related documents match Payload behavior", async () => {
    const { get, admin } = createRelationalHarness()
    // Delete author 10, tag 31, and page 40
    await admin("/collections/authors/docs/10", undefined, "DELETE")
    await admin("/collections/tags/docs/31", undefined, "DELETE")
    await admin("/collections/pages/docs/40", undefined, "DELETE")

    // At depth=0, raw ids are still returned
    const d0 = (await get("/api/posts/1?depth=0")).body
    expect(d0.author).toBe(10)
    expect(d0.tags).toEqual([30, 31])
    expect(d0.featured).toEqual({ relationTo: "pages", value: 40 })
    expect(d0.related).toEqual([
      { relationTo: "pages", value: 40 },
      { relationTo: "authors", value: 11 },
    ])

    // At depth=1, single missing -> null, hasMany missing -> filtered out
    const d1 = (await get("/api/posts/1?depth=1")).body
    expect(d1.author).toBeNull()
    expect(d1.tags).toEqual([expect.objectContaining({ id: 30, label: "typescript" })])
    expect(d1.featured).toBeNull()
    expect(d1.related).toEqual([
      { relationTo: "authors", value: expect.objectContaining({ id: 11, name: "Grace Hopper" }) },
    ])
  })

  test("cycles (mutual and self-referential) stop cleanly at the requested depth", async () => {
    const runtime = createRuntime({
      collections: {
        nodes: [doc(1, { name: "A", next: 2, self: 1 }), doc(2, { name: "B", next: 1, self: 2 })],
      },
      relationships: {
        nodes: { next: "nodes", self: "nodes" },
      },
    })
    const get = async (path: string) =>
      (await (await runtime.fetch(new Request(`${API}${path}`))).json()) as Record<string, unknown>

    // depth=0
    expect(await get("/api/nodes/1?depth=0")).toMatchObject({ id: 1, next: 2, self: 1 })

    // depth=1: A -> B (next: 1), A -> A (self: 1)
    expect(await get("/api/nodes/1?depth=1")).toMatchObject({
      id: 1,
      next: { id: 2, next: 1, self: 2 },
      self: { id: 1, next: 2, self: 1 },
    })

    // depth=2: A -> B -> A (next: 2)
    expect(await get("/api/nodes/1?depth=2")).toMatchObject({
      id: 1,
      next: {
        id: 2,
        next: { id: 1, next: 2, self: 1 },
      },
    })

    // depth=3: A -> B -> A -> B (next: 1)
    expect(await get("/api/nodes/1?depth=3")).toMatchObject({
      id: 1,
      next: {
        id: 2,
        next: {
          id: 1,
          next: { id: 2, next: 1, self: 2 },
        },
      },
    })
  })

  test("Lexical rich text internal links, relationships, and uploads populate according to depth", async () => {
    const runtime = createRuntime({
      collections: {
        media: [doc(5, { filename: "diagram.svg" })],
        authors: [doc(10, { name: "Ada" })],
        posts: [
          doc(2, { title: "Linked Post", slug: "linked-post", author: 10 }),
          doc(1, {
            title: "Main Post",
            content: {
              root: {
                type: "root",
                children: [
                  {
                    type: "paragraph",
                    children: [
                      {
                        type: "link",
                        fields: {
                          linkType: "internal",
                          doc: { relationTo: "posts", value: 2 },
                        },
                        children: [{ type: "text", text: "Read linked" }],
                      },
                      {
                        type: "link",
                        fields: {
                          linkType: "custom",
                          url: "https://payloadcms.com",
                        },
                        children: [{ type: "text", text: "External" }],
                      },
                      {
                        type: "link",
                        fields: {
                          linkType: "internal",
                          doc: { relationTo: "posts", value: 999 },
                        },
                        children: [{ type: "text", text: "Broken link" }],
                      },
                    ],
                  },
                  {
                    type: "upload",
                    relationTo: "media",
                    value: 5,
                    version: 3,
                  },
                  {
                    type: "relationship",
                    relationTo: "authors",
                    value: 10,
                    version: 2,
                  },
                ],
              },
            },
          }),
        ],
      },
      relationships: {
        posts: { author: "authors" },
      },
    })

    const getNodes = async (depth: number) => {
      const res = await runtime.fetch(new Request(`${API}/api/posts/1?depth=${depth}`))
      const body = (await res.json()) as {
        content: { root: { children: Record<string, unknown>[] } }
      }
      return body.content.root.children
    }

    // depth=0: ids only inside Lexical nodes
    const nodes0 = await getNodes(0)
    const links0 = (nodes0[0] as { children: { fields: Record<string, unknown> }[] }).children
    expect(links0[0]?.fields.doc).toEqual({ relationTo: "posts", value: 2 })
    expect(links0[1]?.fields).toEqual({ linkType: "custom", url: "https://payloadcms.com" })
    expect(links0[2]?.fields.doc).toEqual({ relationTo: "posts", value: 999 })
    expect((nodes0[1] as { value: unknown }).value).toBe(5)
    expect((nodes0[2] as { value: unknown }).value).toBe(10)

    // depth=1: linked post populated (with author still id 10), missing link keeps id 999, upload & relationship populated
    const nodes1 = await getNodes(1)
    const links1 = (nodes1[0] as { children: { fields: Record<string, unknown> }[] }).children
    expect(links1[0]?.fields.doc).toEqual({
      relationTo: "posts",
      value: expect.objectContaining({ id: 2, slug: "linked-post", author: 10 }),
    })
    expect(links1[1]?.fields).toEqual({ linkType: "custom", url: "https://payloadcms.com" })
    expect(links1[2]?.fields.doc).toEqual({ relationTo: "posts", value: 999 })
    expect((nodes1[1] as { value: unknown }).value).toMatchObject({
      id: 5,
      filename: "diagram.svg",
    })
    expect((nodes1[2] as { value: unknown }).value).toMatchObject({ id: 10, name: "Ada" })

    // depth=2: linked post's author is also populated
    const nodes2 = await getNodes(2)
    const links2 = (nodes2[0] as { children: { fields: Record<string, unknown> }[] }).children
    expect(links2[0]?.fields.doc).toEqual({
      relationTo: "posts",
      value: expect.objectContaining({
        id: 2,
        author: expect.objectContaining({ id: 10, name: "Ada" }),
      }),
    })
  })

  test("field-level maxDepth caps population depth and PUT /__admin/collections/:slug accepts relationships", async () => {
    const { runtime, get, admin } = harness()
    await admin(
      "/collections/authors",
      {
        docs: [doc(10, { name: "Ada", mentor: 11 }), doc(11, { name: "Charles" })],
        relationships: { mentor: "authors" },
      },
      "PUT",
    )
    await admin(
      "/collections/articles",
      {
        docs: [doc(1, { title: "Deep", author: 10 })],
        relationships: { author: { relationTo: "authors", maxDepth: 1 } },
      },
      "PUT",
    )

    // Even at depth=3, author.maxDepth=1 stops after populating author (mentor remains id 11)
    const res = (await get("/api/articles/1?depth=3")).body
    expect(res.author).toMatchObject({ id: 10, name: "Ada", mentor: 11 })

    // Marketing collection (OpenAPI route) also honors depth on list & by-id
    await admin(
      "/collections/marketing",
      {
        docs: [
          doc(1, {
            name: "Card",
            type: "referral",
            isActive: true,
            cardTitle: "Ref",
            author: 10,
          }),
        ],
        relationships: { author: "authors" },
      },
      "PUT",
    )
    expect((await get("/api/marketing/1?depth=1")).body.author).toMatchObject({
      id: 10,
      name: "Ada",
      mentor: 11,
    })
    expect((await get("/api/marketing/1?depth=0")).body.author).toBe(10)
    const listMarketing = (await get("/api/marketing?depth=2")).body
    expect((listMarketing.docs as Record<string, unknown>[])[0]?.author).toMatchObject({
      id: 10,
      mentor: { id: 11, name: "Charles" },
    })
    // Ensure runtime is still healthy
    expect((await runtime.fetch(new Request(`${API}/__admin/health`))).status).toBe(200)
  })
})
