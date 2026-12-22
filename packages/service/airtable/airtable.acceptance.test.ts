import { expect, test } from "bun:test"
import { AirtableAPI, createRuntime } from "./src/index.js"
import { createServer } from "./src/server.js"
import { client } from "./test/consumer.js"

const base = "http://airtable.test"
test("authorized metadata matches created field and persisted record", async () => {
  const api = new AirtableAPI({ now: () => Date.UTC(2026, 0, 1) }),
    c = client((r) => api.fetch(r), base)
  expect(await (await c.request("/v0/meta/whoami")).json()).toMatchObject({
    id: "usrSynthetic",
    email: "synthetic@example.invalid",
  })
  expect(await (await c.request("/v0/meta/bases")).json()).toMatchObject({
    bases: [{ id: "appMockBase" }],
  })
  const response = await c.request("/v0/meta/bases/appMockBase/tables/tblMockTable/fields", {
    name: "Score",
    type: "number",
    options: { precision: 0 },
  })
  expect(response.status).toBe(200)
  const field = (await response.json()) as { id: string }
  const write = await c.request("/v0/appMockBase/tblMockTable", {
    records: [{ fields: { Name: "Synthetic entry", [field.id]: 7 } }],
  })
  expect(write.status).toBe(200)
  const body = (await write.json()) as { records: { id: string; fields: unknown }[] }
  expect(body.records[0]?.fields).toEqual({ Name: "Synthetic entry", Score: 7 })
  expect(api.records.list()).toHaveLength(1)
  const schema = (await (await c.request("/v0/meta/bases/appMockBase/tables")).json()) as {
    tables: { fields: { id: string }[] }[]
  }
  expect(schema.tables[0]?.fields.map((f) => f.id)).toContain(field.id)
})
test("inaccessible bases and expired access fail without writing", async () => {
  let now = Date.UTC(2026, 0, 1)
  const api = new AirtableAPI({ now: () => now }),
    c = client((r) => api.fetch(r), base)
  expect(
    (await c.request("/v0/missing/tblMockTable", { records: [{ fields: { Name: "Rejected" } }] }))
      .status,
  ).toBe(403)
  const token = (await (
    await c.exchange({ grant_type: "refresh_token", refresh_token: "mock_airtable_refresh" })
  ).json()) as { access_token: string }
  expect((await c.request("/v0/meta/whoami")).status).toBe(401)
  now += 3600000
  expect(
    (await client((r) => api.fetch(r), base, token.access_token).request("/v0/meta/whoami")).status,
  ).toBe(401)
  expect(api.records.list()).toEqual([])
})
test("invalid values reject whole batch; fields use names or ids and omit empty cells", async () => {
  const api = new AirtableAPI(),
    c = client((r) => api.fetch(r), base)
  const path = "/v0/appMockBase/tblMockTable"
  expect(
    (await c.request(path, { records: [{ fields: { Name: "Valid" } }, { fields: { Name: 42 } }] }))
      .status,
  ).toBe(422)
  expect(api.records.list()).toHaveLength(0)
  expect((await c.request(path, { records: [{ fields: { Unknown: "value" } }] })).status).toBe(422)
  expect(api.records.list()).toHaveLength(0)
  const one = (await (
    await c.request(path, { fields: { fldMockName: "Value" }, returnFieldsByFieldId: true })
  ).json()) as { fields: unknown }
  expect(one.fields).toEqual({ fldMockName: "Value" })
  const empty = (await (await c.request(path, { fields: { Name: "" } })).json()) as {
    fields: unknown
  }
  expect(empty.fields).toEqual({})
})
test("OAuth S256 is mandatory, wrong verifier consumes code and refresh rotates", async () => {
  const verifier = "a".repeat(43),
    digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    )
  const challenge = btoa(String.fromCharCode(...digest))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "")
  const code = {
    code: "mock_code",
    clientId: "mock_client",
    userId: "usrSynthetic",
    scopes: ["schema.bases:read"],
    baseIds: ["appMockBase"],
    redirectUri: "https://example.invalid/callback",
    challenge,
    expiresAt: 4102444800000,
  }
  const api = new AirtableAPI({ codes: [code, { ...code, code: "mock_good_code" }] }),
    c = client((r) => api.fetch(r), base)
  const payload = {
    grant_type: "authorization_code",
    code: code.code,
    redirect_uri: code.redirectUri,
    code_verifier: "wrong",
  }
  expect((await c.exchange(payload)).status).toBe(400)
  expect((await c.exchange({ ...payload, code_verifier: verifier })).status).toBe(400)
  const responses = await Promise.all([
    c.exchange({ ...payload, code: "mock_good_code", code_verifier: verifier }),
    c.exchange({ ...payload, code: "mock_good_code", code_verifier: verifier }),
  ])
  expect(responses.map((r) => r.status).sort()).toEqual([200, 400])
  const success = responses.find((r) => r.status === 200)
  if (!success) throw new Error("Expected token")
  const token = (await success.json()) as {
    access_token: string
    refresh_token: string
    token_type: string
  }
  expect(token.token_type).toBe("Bearer ")
  expect(
    (await c.exchange({ grant_type: "refresh_token", refresh_token: token.refresh_token })).status,
  ).toBe(200)
  expect(
    (await c.exchange({ grant_type: "refresh_token", refresh_token: token.refresh_token })).status,
  ).toBe(400)
})
test("duplicate OAuth form parameters reject before rotating grants", async () => {
  const api = new AirtableAPI()
  const response = await api.fetch(
    new Request(`${base}/oauth2/v1/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${btoa("mock_client:mock_client_secret")}`,
      },
      body: "grant_type=refresh_token&refresh_token=mock_airtable_refresh&grant_type=refresh_token",
    }),
  )
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({ error: "invalid_request" })
  expect(api.grants.has("mock_airtable_token")).toBe(true)
  expect(api.grants.list()).toHaveLength(1)
  expect(
    (
      await client((r) => api.fetch(r), base).exchange({
        grant_type: "refresh_token",
        refresh_token: "mock_airtable_refresh",
      })
    ).status,
  ).toBe(200)
})
test("namespace reset and journal preserve isolated synthetic state", async () => {
  const runtime = createRuntime(),
    a = client((r) => runtime.fetch(r), `${base}/__admin/ns/a`),
    b = client((r) => runtime.fetch(r), `${base}/__admin/ns/b`)
  await a.request("/v0/appMockBase/tblMockTable", { fields: { Name: "Synthetic private value" } })
  await b.request("/v0/appMockBase/tblMockTable", { fields: { Name: "Other synthetic value" } })
  await runtime.fetch(new Request(`${base}/__admin/ns/a/__admin/reset`, { method: "POST" }))
  const state = async (ns: string) =>
    await (
      await runtime.fetch(new Request(`${base}/__admin/ns/${ns}/__admin/state/records`))
    ).json()
  expect(JSON.stringify(await state("a"))).not.toContain("Synthetic private value")
  expect(JSON.stringify(await state("b"))).toContain("Other synthetic value")
  await b.exchange({ grant_type: "refresh_token", refresh_token: "mock_airtable_refresh" })
  const log = await (
    await runtime.fetch(new Request(`${base}/__admin/ns/b/__admin/requests`))
  ).text()
  expect(log).not.toContain("Other synthetic value")
  expect(log).not.toContain("mock_client_secret")
  expect(log).not.toContain("mock_airtable_refresh")
})
test("served HTTP propagates quota, invalid schema and other presets", async () => {
  const server = await createServer(),
    c = client(fetch, server.url)
  try {
    expect((await c.request("/v0/meta/bases")).status).toBe(200)
    for (const [preset, status] of [
      ["unauthorized", 401],
      ["rate_limited", 429],
      ["server_error", 500],
      ["invalid_schema", 422],
    ] as const) {
      await fetch(`${server.url}/__admin/faults`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ preset, count: 1 }),
      })
      expect((await c.request("/v0/meta/bases")).status).toBe(status)
    }
    await fetch(`${server.url}/__admin/faults`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ preset: "connection_drop", count: 1 }),
    })
    await expect(
      client((r) => server.runtime.fetch(r), server.url).request("/v0/meta/bases"),
    ).rejects.toThrow()
  } finally {
    await server.close()
  }
})

const recordsPath = "/v0/appMockBase/tblMockTable"

test("created records can be read by ID and listed using a URL-encoded table name", async () => {
  const api = new AirtableAPI()
  const seeded = api.tables.get("tblMockTable")
  if (!seeded) throw new Error("Expected the default table")
  api.tables.update(seeded.id, { ...seeded, name: "Form results" })
  const c = client((r) => api.fetch(r), base)
  const response = await c.request(recordsPath, { fields: { fldMockName: "Example" } })
  expect(response.status).toBe(200)
  const record = await response.json()
  expect(typeof record.id).toBe("string")
  expect(typeof record.createdTime).toBe("string")
  expect(record.fields).toEqual({ Name: "Example" })
  for (const table of [recordsPath, "/v0/appMockBase/Form%20results"]) {
    expect(await (await c.request(`${table}/${record.id}`)).json()).toEqual(record)
    expect(await (await c.request(table)).json()).toEqual({ records: [record] })
  }
})

test("PATCH merges only supplied fields and rejects invalid patches atomically", async () => {
  const api = new AirtableAPI()
  const c = client((r) => api.fetch(r), base)
  await c.request("/v0/meta/bases/appMockBase/tables/tblMockTable/fields", {
    name: "Notes",
    type: "multilineText",
  })
  const original = await (
    await c.request(recordsPath, { fields: { Name: "Before", Notes: "Keep" } })
  ).json()
  const path = `${recordsPath}/${original.id}`
  const updated = { ...original, fields: { Name: "After", Notes: "Keep" } }
  expect(
    await (await c.request(path, { fields: { fldMockName: "After" } }, "PATCH")).json(),
  ).toEqual(updated)
  expect(
    (await c.request(path, { fields: { Name: "Discard", Missing: "" } }, "PATCH")).status,
  ).toBe(422)
  expect(await (await c.request(path)).json()).toEqual(updated)
  expect(await (await c.request(path, { fields: { Notes: "" } }, "PATCH")).json()).toEqual({
    ...updated,
    fields: { Name: "After" },
  })
})

test("list supports formula filtering and rejects invalid or unsupported formulas", async () => {
  const api = new AirtableAPI()
  const c = client((r) => api.fetch(r), base)
  const created = await (await c.request(recordsPath, { fields: { Name: "Example" } })).json()
  const other = await (await c.request(recordsPath, { fields: { Name: "Other" } })).json()
  const firstPage = await (await c.request(`${recordsPath}?pageSize=1`)).json()
  expect(firstPage).toEqual({ records: [created], offset: created.id })
  expect(
    await (await c.request(`${recordsPath}?pageSize=1&offset=${firstPage.offset}`)).json(),
  ).toEqual({ records: [other] })
  const list = (formula: string) =>
    c.request(`${recordsPath}?${new URLSearchParams({ filterByFormula: formula })}`)
  expect(await (await list('{Name} = "Example"')).json()).toEqual({ records: [created] })
  expect(await (await list("TRUE()")).json()).toEqual({ records: [created, other] })
  const unsupported = await list("DATETIME_DIFF(TODAY(), {Name}, 'days')")
  expect(unsupported.status).toBe(422)
  expect(await unsupported.json()).toMatchObject({
    error: {
      type: "INVALID_FILTER_BY_FORMULA",
      message: expect.stringContaining("Unsupported formula function"),
    },
  })
})

test("GET and PATCH of an unknown record return 404 without creating anything", async () => {
  const api = new AirtableAPI()
  const c = client((r) => api.fetch(r), base)
  const path = `${recordsPath}/recMissing`
  expect((await c.request(path)).status).toBe(404)
  expect((await c.request(path, { fields: { Name: "No insert" } }, "PATCH")).status).toBe(404)
  expect(api.records.list()).toEqual([])
})

test("attachment uploads by field ID and name append and expose the exact bytes in their namespace", async () => {
  const runtime = createRuntime()
  const root = `${base}/__admin/ns/attachments`
  const c = client((r) => runtime.fetch(r), root)
  const record = await (await c.request(recordsPath, { fields: { Name: "Example" } })).json()
  const upload = (field: string, filename: string, file: string) =>
    c.request(`/v0/appMockBase/${record.id}/${field}/uploadAttachment`, {
      filename,
      contentType: "text/plain",
      file,
    })
  const first = await upload("fldMockAttachments", "first.txt", "YQ==")
  expect(first.status).toBe(200)
  const initial = await first.json()
  expect(initial).toMatchObject({
    id: record.id,
    createdTime: record.createdTime,
    fields: {
      fldMockAttachments: [
        {
          id: expect.any(String),
          filename: "first.txt",
          type: "text/plain",
          size: 1,
          url: expect.any(String),
        },
      ],
    },
  })
  const second = await upload("Attachments", "second.txt", "AP8=")
  expect(second.status).toBe(200)
  const appended = (await second.json()).fields.fldMockAttachments
  expect(appended).toHaveLength(2)
  expect(appended[0]).toEqual(initial.fields.fldMockAttachments[0])
  for (const [attachment, bytes] of [
    [appended[0], [97]],
    [appended[1], [0, 255]],
  ] as const) {
    const download = await runtime.fetch(new Request(attachment.url))
    expect(download.status).toBe(200)
    expect([...new Uint8Array(await download.arrayBuffer())]).toEqual([...bytes])
  }
  expect(await (await c.request(`${recordsPath}/${record.id}`)).json()).toMatchObject({
    fields: { Name: "Example", Attachments: appended },
  })
  await runtime.fetch(new Request(`${root}/__admin/reset`, { method: "POST" }))
  expect((await runtime.fetch(new Request(appended[0].url))).status).toBe(404)
})

test("attachment uploads reject missing records, wrong field types, and malformed bytes", async () => {
  const api = new AirtableAPI()
  const c = client((r) => api.fetch(r), base)
  const record = await (await c.request(recordsPath, { fields: { Name: "Example" } })).json()
  const valid = { filename: "sample.txt", contentType: "text/plain", file: "YQ==" }
  for (const [id, field, payload, status, error] of [
    ["recMissing", "Attachments", valid, 404, "NOT_FOUND"],
    [record.id, "Name", valid, 422, "INVALID_VALUE_FOR_COLUMN"],
    [record.id, "Attachments", { ...valid, file: "%invalid%" }, 422, "INVALID_REQUEST_UNKNOWN"],
  ] as const) {
    const response = await c.request(`/v0/appMockBase/${id}/${field}/uploadAttachment`, payload)
    expect(response.status).toBe(status)
    expect(await response.json()).toMatchObject({
      error: { type: error, message: expect.any(String) },
    })
  }
  expect(await (await c.request(`${recordsPath}/${record.id}`)).json()).toEqual(record)
})

test("linked record arrays preserve order and invalid links reject the entire batch", async () => {
  const api = new AirtableAPI({
    tables: [
      {
        id: "tblParent",
        baseId: "appMockBase",
        name: "Parents",
        primaryFieldId: "fldParentName",
        fields: [{ id: "fldParentName", name: "Name", type: "singleLineText" }],
        views: [],
      },
      {
        id: "tblChild",
        baseId: "appMockBase",
        name: "Children",
        primaryFieldId: "fldChildName",
        fields: [
          { id: "fldChildName", name: "Name", type: "singleLineText" },
          {
            id: "fldLink",
            name: "Parent",
            type: "multipleRecordLinks",
            options: { linkedTableId: "tblParent" },
          },
        ],
        views: [],
      },
    ],
  })
  const c = client((r) => api.fetch(r), base)
  const parent = "/v0/appMockBase/tblParent"
  const child = "/v0/appMockBase/tblChild"
  const one = await (await c.request(parent, { fields: { Name: "One" } })).json()
  const two = await (await c.request(parent, { fields: { Name: "Two" } })).json()
  const response = await c.request(child, { fields: { Name: "Single", Parent: [one.id] } })
  expect(response.status).toBe(200)
  const single = await response.json()
  expect(single.fields.Parent).toEqual([one.id])
  const multiple = await (
    await c.request(child, { fields: { Name: "Multiple", fldLink: [two.id, one.id] } })
  ).json()
  expect(multiple.fields.Parent).toEqual([two.id, one.id])
  expect(await (await c.request(`${child}/${multiple.id}`)).json()).toEqual(multiple)
  for (const invalid of [one.id, [123], ["recMissing"], [single.id]]) {
    const failure = await c.request(child, {
      records: [{ fields: { Parent: [one.id] } }, { fields: { Parent: invalid } }],
    })
    expect(failure.status).toBe(422)
    expect(await failure.json()).toMatchObject({ error: { type: "INVALID_VALUE_FOR_COLUMN" } })
  }
  expect(api.records.list()).toHaveLength(4)
})

test("typecast coerces values and auto-creates select choices on create, update, and upsert (#1329)", async () => {
  const airtable = createRuntime({
    tables: [
      {
        id: "tbl1",
        baseId: "appMockBase",
        name: "T",
        primaryFieldId: "fld1",
        views: [],
        fields: [
          { id: "fld1", name: "Name", type: "singleLineText" },
          {
            id: "fld2",
            name: "Stage",
            type: "singleSelect",
            options: { choices: [{ name: "A" }] },
          },
          { id: "fld3", name: "Score", type: "number", options: { precision: 0 } },
          {
            id: "fld4",
            name: "Tags",
            type: "multipleSelects",
            options: { choices: [{ name: "Existing" }] },
          },
          { id: "fld5", name: "Done", type: "checkbox" },
          { id: "fld6", name: "Rate", type: "percent", options: { precision: 2 } },
          { id: "fld7", name: "Amount", type: "currency", options: { precision: 2 } },
        ],
      },
    ],
  })
  const c = client((r) => airtable.fetch(r), base)
  const path = "/v0/appMockBase/tbl1"

  // Without typecast, new select choice and numeric string are rejected.
  expect((await c.request(path, { fields: { Name: "n", Stage: "New" } })).status).toBe(422)
  expect((await c.request(path, { fields: { Name: "n", Score: "12" } })).status).toBe(422)

  // Atomic rollback: if batch fails, new select choice must not be added to schema.
  expect(
    (
      await c.request(path, {
        records: [
          { fields: { Name: "ok", Stage: "RolledBack" } },
          { fields: { Name: "bad", Score: "not-a-number" } },
        ],
        typecast: true,
      })
    ).status,
  ).toBe(422)
  const schemaBefore = (await (await c.request("/v0/meta/bases/appMockBase/tables")).json()) as {
    tables: { fields: { name: string; options?: { choices?: { name: string }[] } }[] }[]
  }
  const stageBefore = schemaBefore.tables[0]?.fields.find((f) => f.name === "Stage")
  expect(stageBefore?.options?.choices?.map((ch) => ch.name)).toEqual(["A"])

  // Create with typecast: true adds missing select choices and coerces strings.
  const createdStageRes = await c.request(path, {
    fields: {
      Name: "n",
      Stage: "New",
      Tags: "Existing, Fresh",
      Done: "true",
      Rate: "25%",
      Amount: "$1,250.50",
    },
    typecast: true,
  })
  expect(createdStageRes.status).toBe(200)
  const createdStage = await createdStageRes.json()
  expect(createdStage.fields).toEqual({
    Name: "n",
    Stage: "New",
    Tags: ["Existing", "Fresh"],
    Done: true,
    Rate: 0.25,
    Amount: 1250.5,
  })

  const createdScoreRes = await c.request(path, {
    fields: { Name: "m", Score: "12" },
    typecast: true,
  })
  expect(createdScoreRes.status).toBe(200)
  const createdScore = await createdScoreRes.json()
  expect(createdScore.fields).toEqual({ Name: "m", Score: 12 })

  // Newly created choices are persisted in schema and work without typecast afterwards.
  const schemaAfter = (await (await c.request("/v0/meta/bases/appMockBase/tables")).json()) as {
    tables: { fields: { name: string; options?: { choices?: { name: string }[] } }[] }[]
  }
  const stageAfter = schemaAfter.tables[0]?.fields.find((f) => f.name === "Stage")
  expect(stageAfter?.options?.choices?.map((ch) => ch.name)).toEqual(["A", "New"])
  expect((await c.request(path, { fields: { Name: "strict", Stage: "New" } })).status).toBe(200)

  // Single-record PATCH with typecast: true.
  const patchedRes = await c.request(
    `${path}/${createdScore.id}`,
    { fields: { Stage: "PatchedChoice", Score: "42", Done: "1" }, typecast: true },
    "PATCH",
  )
  expect(patchedRes.status).toBe(200)
  expect((await patchedRes.json()).fields).toEqual({
    Name: "m",
    Stage: "PatchedChoice",
    Score: 42,
    Done: true,
  })

  // Batch PATCH (performUpsert) with typecast: true updates existing and creates new.
  const upsertRes = await c.request(
    path,
    {
      performUpsert: { fieldsToMergeOn: ["Name"] },
      typecast: true,
      records: [
        { fields: { Name: "m", Score: "99", Stage: "UpsertedChoice" } },
        { fields: { Name: "brand-new", Score: "7", Stage: "CreatedChoice" } },
      ],
    },
    "PATCH",
  )
  expect(upsertRes.status).toBe(200)
  const upserted = await upsertRes.json()
  expect(upserted.updatedRecords).toEqual([createdScore.id])
  expect(upserted.createdRecords).toHaveLength(1)
  expect(upserted.records[0].fields).toEqual({
    Name: "m",
    Stage: "UpsertedChoice",
    Score: 99,
    Done: true,
  })
  expect(upserted.records[1].fields).toEqual({
    Name: "brand-new",
    Stage: "CreatedChoice",
    Score: 7,
  })
})

test("filterByFormula evaluates boolean logic, comparisons, string/numeric functions, BLANK(), and RECORD_ID() (#1330)", async () => {
  const airtable = createRuntime({
    tables: [
      {
        id: "tbl1",
        baseId: "appMockBase",
        name: "T",
        primaryFieldId: "fld1",
        views: [],
        fields: [
          { id: "fld1", name: "Name", type: "singleLineText" },
          { id: "fld2", name: "Score", type: "number", options: { precision: 0 } },
          { id: "fld3", name: "Done", type: "checkbox" },
        ],
      },
    ],
  })
  const c = client((r) => airtable.fetch(r), base)
  const path = "/v0/appMockBase/tbl1"
  const r1 = await (await c.request(path, { fields: { Name: "n", Score: 10, Done: true } })).json()
  const r2 = await (await c.request(path, { fields: { Name: "N", Score: 20 } })).json()
  const r3 = await (await c.request(path, { fields: { Name: "x", Score: 5 } })).json()
  const r4 = await (await c.request(path, { fields: { Name: "Hello World", Score: 15 } })).json()
  const r5 = await (await c.request(path, { fields: { Score: 0 } })).json()

  const filter = async (formula: string) => {
    const res = await c.request(`${path}?${new URLSearchParams({ filterByFormula: formula })}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { records: { id: string }[] }
    return body.records.map((r) => r.id)
  }

  // Exact reproduction formulas from #1330
  expect(await filter('{Name} = "n"')).toEqual([r1.id])
  expect(await filter('AND({Name}="n",{Name}!="x")')).toEqual([r1.id])
  expect(await filter('LOWER({Name})="n"')).toEqual([r1.id, r2.id])
  expect(await filter('NOT({Name}="x")')).toEqual([r1.id, r2.id, r4.id, r5.id])
  expect(await filter('{Name}!="x"')).toEqual([r1.id, r2.id, r4.id, r5.id])

  // OR, UPPER, single-quoted strings, numbers, comparisons
  expect(await filter("OR({Name} = 'n', {Name} = 'x')")).toEqual([r1.id, r3.id])
  expect(await filter("UPPER({Name}) = 'N'")).toEqual([r1.id, r2.id])
  expect(await filter("{Score} > 10")).toEqual([r2.id, r4.id])
  expect(await filter("{Score} >= 10")).toEqual([r1.id, r2.id, r4.id])
  expect(await filter("AND({Score} > 0, {Score} < 15)")).toEqual([r1.id, r3.id])
  expect(await filter("{Score} <= 5")).toEqual([r3.id, r5.id])

  // FIND (case-sensitive) vs SEARCH (case-insensitive)
  expect(await filter('FIND("World", {Name}) > 0')).toEqual([r4.id])
  expect(await filter('FIND("world", {Name}) > 0')).toEqual([])
  expect(await filter('SEARCH("world", {Name})')).toEqual([r4.id])

  // BLANK(), RECORD_ID(), checkbox truthiness
  expect(await filter("{Name} = BLANK()")).toEqual([r5.id])
  expect(await filter("{Name} != BLANK()")).toEqual([r1.id, r2.id, r3.id, r4.id])
  expect(await filter(`RECORD_ID() = '${r2.id}'`)).toEqual([r2.id])
  expect(await filter("{Done}")).toEqual([r1.id])
  expect(await filter("NOT({Done})")).toEqual([r2.id, r3.id, r4.id, r5.id])

  // Invalid syntax / unknown fields / unsupported functions return 422
  for (const bad of ['{Missing} = "a"', "{Name} = ", "UNKNOWN_FN({Name})"]) {
    const res = await c.request(`${path}?${new URLSearchParams({ filterByFormula: bad })}`)
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ error: { type: "INVALID_FILTER_BY_FORMULA" } })
  }
})
