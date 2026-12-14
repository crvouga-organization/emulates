import { expect, test } from "bun:test"
import { GoogleCalendarAPI, issueAccessToken } from "./src/index.js"

const base = {
  summary: "old",
  description: "clear me",
  attendees: [{ email: "one@example.com" }],
  start: { dateTime: "2026-12-01T14:00:00Z", timeZone: "UTC" },
  end: { dateTime: "2026-12-01T15:00:00Z", timeZone: "UTC" },
}
const setup = () => {
  let now = Date.UTC(2026, 11, 1)
  const token = issueAccessToken("person@example.com", now / 1000)
  const pushes: string[] = []
  const api = new GoogleCalendarAPI({
    now: () => now,
    onPush: (p) => pushes.push(p.state),
    settings: { meet: { delayMs: 100, failRequestIds: ["fail"] } },
  })
  const call = async (method: string, path = "", data?: unknown, tag?: string, status = 200) => {
    const r = await api.fetch(
      new Request(`http://mock.local/calendar/v3/calendars/primary/events${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(tag ? { "If-Match": tag } : {}),
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      }),
    )
    expect(r.status).toBe(status)
    return JSON.parse(await r.text())
  }
  return {
    call,
    pushes,
    advance: () => {
      now += 100
    },
  }
}

test("If-Match and PATCH validate before publishing a change to sync and watch", async () => {
  const { call, pushes } = setup()
  const first = await call("POST", "", base)
  const path = `/${first.id}`
  const winner = await call("PUT", path, { ...base, summary: "winner" }, first.etag)
  expect(winner.etag).not.toBe(first.etag)
  const sync = `?syncToken=${(await call("GET")).nextSyncToken}`
  await call("POST", "/watch", { type: "web_hook", id: "abc", address: "https://example.invalid" })
  await call("PUT", path, base, first.etag, 412)
  await call("DELETE", path, undefined, first.etag, 412)
  await call("PUT", path, base, '"bogus"', 412)
  await call("PATCH", path, { summary: "stale" }, first.etag, 412)
  await call("PATCH", path, { end: { dateTime: "2026-01-01T00:00:00Z" } }, winner.etag, 400)
  await call("PATCH", "/missing", { summary: "gone" }, undefined, 404)
  expect(await call("GET", path)).toEqual(winner)
  expect((await call("GET", sync)).items).toEqual([])
  expect(pushes).toEqual(["sync"])
  const edited = await call("PATCH", path, { summary: "new", description: null }, winner.etag)
  expect(edited).toMatchObject({
    start: base.start,
    end: base.end,
    attendees: base.attendees,
    summary: "new",
  })
  expect(edited.description).toBeUndefined()
  expect(edited.etag).not.toBe(winner.etag)
  expect(await call("GET", path)).toEqual(edited)
  expect((await call("GET", sync)).items).toEqual([edited])
  expect(pushes).toEqual(["sync", "exists"])
  const attendees = [{ email: "two@example.com" }]
  expect((await call("PATCH", path, { attendees })).attendees).toEqual(attendees)
  expect((await call("PUT", path, base)).summary).toBe("old")
})

test("bounded expansion precedes overlap filtering, ordering and pagination", async () => {
  const { call } = setup()
  const parent = await call("POST", "", { ...base, recurrence: ["RRULE:FREQ=DAILY;COUNT=3"] })
  expect((await call("GET")).items).toEqual([parent])
  const window =
    "?singleEvents=true&orderBy=startTime&timeMin=2026-12-02T00:00:00Z&timeMax=2026-12-04T00:00:00Z&maxResults=1"
  const first = await call("GET", window)
  const last = await call("GET", `${window}&pageToken=${first.nextPageToken}`)
  expect(last.nextPageToken).toBeUndefined()
  expect(first.items[0].id).not.toBe(last.items[0].id)
  for (const [i, row] of [...first.items, ...last.items].entries()) {
    expect(row.recurringEventId).toBe(parent.id)
    expect(row.originalStartTime).toEqual(row.start)
    expect(row.start.dateTime).toBe(`2026-12-0${i + 2}T14:00:00.000Z`)
  }
})

test("EXDATE and spring DST keep the remaining 09:00 New York instances", async () => {
  const { call } = setup()
  const timeZone = "America/New_York"
  await call("POST", "", {
    start: { timeZone, dateTime: "2026-03-07T09:00:00-05:00" },
    end: { timeZone, dateTime: "2026-03-07T10:00:00-05:00" },
    recurrence: ["RRULE:FREQ=DAILY;COUNT=3", "EXDATE;TZID=America/New_York:20260308T090000"],
  })
  const result = await call("GET", "?singleEvents=true")
  expect(result.items.map((i: { start: unknown }) => i.start)).toEqual([
    { timeZone, dateTime: "2026-03-07T14:00:00.000Z" },
    { timeZone, dateTime: "2026-03-09T13:00:00.000Z" },
  ])
})

test("Meet failures keep the event and a fresh request succeeds exactly once", async () => {
  const { call, advance } = setup()
  const request = (requestId: string) => ({
    conferenceData: {
      createRequest: { requestId, conferenceSolutionKey: { type: "hangoutsMeet" } },
    },
  })
  const query = "?conferenceDataVersion=1"
  const item = await call("POST", query, { ...base, ...request("fail") })
  const path = `/${item.id}`
  expect(item.conferenceData.createRequest.status.statusCode).toBe("pending")
  advance()
  const failed = await call("GET", path)
  expect(failed.conferenceData.createRequest.status.statusCode).toBe("failure")
  expect(failed.hangoutLink).toBeUndefined()
  await call("PATCH", path + query, request("next"))
  advance()
  const ok = await call("GET", path)
  expect(ok.conferenceData.createRequest.status.statusCode).toBe("success")
  expect(ok.hangoutLink).toStartWith("https://meet.invalid/")
  expect(ok.conferenceData.entryPoints[0].uri).toBe(ok.hangoutLink)
  expect((await call("PATCH", path + query, request("next"))).conferenceData).toEqual(
    ok.conferenceData,
  )
  expect((await call("PATCH", path, { summary: "unchanged conference" })).hangoutLink).toBe(
    ok.hangoutLink,
  )
  expect((await call("GET")).items).toHaveLength(1)
  expect((await call("POST", query, base)).conferenceData).toBeUndefined()
})

test("zoned wall times use winter and summer offsets, exclusive bounds and instant ordering", async () => {
  const { call } = setup()
  const local = (month: string, hour: string) => ({
    dateTime: `2026-${month}-01T${hour}:00:00`,
    timeZone: "America/New_York",
  })
  for (const month of ["12", "07"]) {
    await call("POST", "", { summary: "local", start: local(month, "14"), end: local(month, "15") })
  }
  const list = async (month: string, from: string, to: string) => {
    const range = `?timeMin=2026-${month}-01T${from}:00Z&timeMax=2026-${month}-01T${to}:00Z&singleEvents=true&orderBy=startTime`
    return (await call("GET", range)).items.map((e: { summary: string }) => e.summary)
  }
  for (const hour of ["14", "19", "22"]) {
    expect(await list("12", `${hour}:15`, `${hour}:30`)).toEqual(hour === "19" ? ["local"] : [])
  }
  expect(await list("07", "18:00", "19:00")).toEqual(["local"])
  expect(await list("07", "17:00", "18:00")).toEqual([])
  expect(await list("07", "19:00", "20:00")).toEqual([])
  await call("POST", "", {
    summary: "utc",
    start: { dateTime: "2026-12-01T18:30:00Z" },
    end: { dateTime: "2026-12-01T19:15:00Z" },
  })
  expect(await list("12", "18:00", "21:00")).toEqual(["utc", "local"])
  await call(
    "POST",
    "",
    { start: local("12", "14"), end: { dateTime: "2026-12-01T18:30:00Z" } },
    undefined,
    400,
  )
})

test("q searches invitees and organizers once per event before pagination", async () => {
  const { call } = setup()
  const attendees = [
    { email: "guest@example.com", displayName: "Morgan Guest" },
    { email: "guest2@example.com" },
  ]
  const first = await call("POST", "", { ...base, attendees })
  const second = await call("POST", "", { ...base, attendees })
  await call("POST", "", {
    ...base,
    attendees,
    start: { date: "2026-12-02" },
    end: { date: "2026-12-03" },
  })
  const query = "?timeMax=2026-12-02T00:00:00Z&q="
  for (const q of ["guest@example.com", "mORGAN", "old", "person@example.com"]) {
    expect((await call("GET", query + encodeURIComponent(q))).items).toEqual([first, second])
  }
  expect((await call("GET", `${query}absent`)).items).toEqual([])
  const page = `${query}guest&maxResults=1`
  const a = await call("GET", page)
  expect(a.items).toEqual([first])
  const b = await call("GET", `${page}&pageToken=${a.nextPageToken}`)
  expect(b.items).toEqual([second])
  expect(b.nextPageToken).toBeUndefined()
})

test("list rejects reversed and equal instants even with different offsets", async () => {
  const { call } = setup()
  const range = (timeMin: string, timeMax: string) =>
    `?${new URLSearchParams({ timeMin, timeMax })}`
  for (const timeMin of [
    "2026-12-03T00:00:00Z",
    "2026-12-01T00:00:00Z",
    "2026-12-01T02:00:00+02:00",
  ]) {
    const result = await call(
      "GET",
      range(timeMin, "2026-12-01T00:00:00Z"),
      undefined,
      undefined,
      400,
    )
    expect(result.error).toMatchObject({ code: 400, errors: [{ reason: "timeRangeEmpty" }] })
  }
  expect(
    (await call("GET", range("2026-12-01T02:00:00+03:00", "2026-12-01T00:00:00Z"))).items,
  ).toEqual([])
})

test("private and shared tags filter before pagination and cannot combine with syncToken", async () => {
  const { call } = setup()
  await call("POST", "", base)
  const a = await call("POST", "", {
    ...base,
    extendedProperties: { private: { tag: "A" }, shared: { group: "1" } },
  })
  const c = await call("POST", "", {
    ...base,
    extendedProperties: { private: { tag: "C" }, shared: { group: "2" } },
  })
  const shared = await call("POST", "", { ...base, extendedProperties: { shared: { tag: "A" } } })
  expect((await call("GET", "?privateExtendedProperty=tag%3DA")).items).toEqual([a])
  expect((await call("GET", "?privateExtendedProperty=tag%3DB")).items).toEqual([])
  expect((await call("GET", "?sharedExtendedProperty=tag%3DA")).items).toEqual([shared])
  const query = "?privateExtendedProperty=tag%3DA&privateExtendedProperty=tag%3DC&maxResults=1"
  const page = await call("GET", query)
  expect(page.items).toEqual([a])
  expect((await call("GET", `${query}&pageToken=${page.nextPageToken}`)).items).toEqual([c])
  expect((await call("GET", `${query}&sharedExtendedProperty=group%3D2`)).items).toEqual([c])
  const token = (await call("GET")).nextSyncToken
  for (const scope of ["private", "shared"]) {
    await call(
      "GET",
      `?syncToken=${token}&${scope}ExtendedProperty=tag%3DA`,
      undefined,
      undefined,
      400,
    )
  }
})

test("invalid dates, zones and attendees produce no rows, notifications or sync changes", async () => {
  const { call, pushes } = setup()
  const original = await call("POST", "", { ...base, attendees: [{ email: "guest@example.com" }] })
  const token = (await call("GET")).nextSyncToken
  await call("POST", "/watch", {
    type: "web_hook",
    id: "guard",
    address: "https://example.invalid",
  })
  const local = { dateTime: "2026-12-01T14:00:00" }
  for (const changes of [
    { start: { date: "2026-12-01" } },
    { start: { ...base.start, timeZone: "Bogus/Bad" } },
    { start: local, end: { dateTime: "2026-12-01T15:00:00" } },
    { start: { ...base.start, date: "2026-12-01" } },
    { attendees: [{ email: "invalid" }] },
    { attendees: [{ email: "guest@example.com" }, { email: "missing@" }] },
    { attendees: [{ displayName: "Missing email" }] },
  ]) {
    for (const method of ["POST", "PUT", "PATCH"]) {
      const result = await call(
        method,
        method === "POST" ? "" : `/${original.id}`,
        { ...base, ...changes },
        undefined,
        400,
      )
      expect(result.error).toMatchObject({ code: 400, errors: [{ reason: "invalid" }] })
    }
  }
  expect((await call("GET")).items).toEqual([original])
  expect((await call("GET", `?syncToken=${token}`)).items).toEqual([])
  expect(pushes).toEqual(["sync"])
  expect(
    (await call("POST", "", { start: { date: "2026-12-01" }, end: { date: "2026-12-02" } })).status,
  ).toBe("confirmed")
})

test("guest permission defaults and explicit false values are independent per event", async () => {
  const { call } = setup()
  const permissions = {
    guestsCanModify: true,
    guestsCanInviteOthers: false,
    guestsCanSeeOtherGuests: false,
  }
  const defaults = {
    guestsCanModify: false,
    guestsCanInviteOthers: true,
    guestsCanSeeOtherGuests: true,
  }
  const first = await call("POST", "", { ...base, ...permissions })
  const second = await call("POST", "", base)
  expect(first).toMatchObject(permissions)
  expect(second).toMatchObject(defaults)
  expect(await call("GET", `/${first.id}`)).toMatchObject(permissions)
  expect((await call("GET")).items).toEqual([first, second])
  expect(await call("PUT", `/${first.id}`, { ...base, ...defaults })).toMatchObject(defaults)
  expect(await call("GET", `/${first.id}`)).toMatchObject(defaults)
  expect(await call("GET", `/${second.id}`)).toEqual(second)
})
