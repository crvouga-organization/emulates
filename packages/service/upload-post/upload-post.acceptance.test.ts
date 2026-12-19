import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type UploadPostServer } from "./src/server.js"
import { fields, first, form, platforms, publish, submit } from "./test/consumer.js"

const clock = { now: () => first - 3600000 }
const clip = join(import.meta.dir, "test/clip.mp4")
let server: UploadPostServer
afterEach(async () => {
  await server?.close()
})
test("resume a Phoenix day after submission four is rate limited and its retry loses confirmation", async () => {
  server = await createServer({ clock })
  const { port, runtime } = server
  const jobs = runtime.instance().jobs
  const dir = mkdtempSync(join(tmpdir(), "daily-"))
  try {
    const files = Array.from({ length: 10 }, (_, i) => join(dir, `${i}.mp4`))
    // Vary the trailing MP4 free-space box to give every file a distinct byte count.
    const frame = await Bun.file(clip).bytes()
    for (const [i, file] of files.entries()) {
      const box = new Uint8Array(8 + i)
      box.set([0, 0, 0, box.length, 0x66, 0x72, 0x65, 0x65])
      await Bun.write(file, new Blob([frame, box]))
    }
    runtime.applyPreset("rate_limit", undefined, { after: 3 })
    await expect(publish(port, files)).rejects.toThrow("HTTP 429")
    expect(jobs.count()).toBe(3)
    runtime.applyPreset("lost_response")
    await expect(publish(port, files)).rejects.toThrow()
    expect(jobs.count()).toBe(4)
    const lost = jobs.list()[0]?.value.job_id
    expect(await Bun.file(`${files[3]}.scheduled.json`).exists()).toBe(false)
    await publish(port, files)
    await publish(port, files)
    const batch = jobs.list({ order: "oldest" }).map((r) => r.value)
    expect(batch).toHaveLength(10)
    expect(new Set(batch.map((j) => j.job_id)).size).toBe(10)
    expect(batch.flatMap((j) => j.platforms)).toHaveLength(30)
    expect(batch[3]?.job_id).toBe(lost)
    for (const [i, job] of batch.entries()) {
      const at = new Date(first + i * 5400000).toISOString()
      expect(job.fields).toEqual({ ...fields, title: `${i}.mp4 #Shorts`, scheduled_date: at })
      expect(job.video).toEqual({ name: `${i}.mp4`, type: "video/mp4", size: frame.length + 8 + i })
      expect(job.platforms).toEqual(platforms)
      expect(await Bun.file(`${files[i]}.scheduled.json`).json()).toEqual({
        job: job.job_id,
        at,
        platforms,
        title: job.fields.title,
      })
    }
    await runtime.reset()
    expect(jobs.count()).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
for (const [name, accounts] of Object.entries({
  absent: {},
  empty: { youtube: "" as const },
  disconnected: { youtube: null },
  expired: { youtube: { reauth_required: true } },
})) {
  test(`${name} account stops the client before upload`, async () => {
    server = await createServer({
      clock,
      callers: [
        {
          id: "local",
          key: "fake-key",
          profiles: [
            { username: "demo", social_accounts: { tiktok: {}, instagram: {}, ...accounts } },
          ],
        },
      ],
    })
    await expect(publish(server.port, [clip])).rejects.toThrow("Connect youtube")
    expect(server.runtime.instance().jobs.count()).toBe(0)
  })
}
test("invalid requests leave no jobs or reserved retry keys", async () => {
  server = await createServer({ clock })
  for (const authorization of ["", "Apikey invalid", "Bearer fake-key"]) {
    expect(
      (await fetch(`${server.url}/api/uploadposts/users`, { headers: { authorization } })).status,
    ).toBe(401)
    expect((await submit(server.port, form(clip), "same", authorization)).status).toBe(401)
  }
  for (const [field, value] of Object.entries({
    video: null,
    user: "unknown",
    scheduled_date: "2020-01-01T00:00:00Z",
  })) {
    const body = form(clip)
    if (value === null) body.delete(field)
    else body.set(field, value)
    expect((await submit(server.port, body, "same")).status).toBe(400)
  }
  const empty = form(clip)
  empty.set("video", new Blob([]), "empty.mp4")
  expect((await submit(server.port, empty, "same")).status).toBe(400)
  expect(server.runtime.instance().jobs.count()).toBe(0)
  expect((await submit(server.port, form(clip), "same")).status).toBe(202)
})
test("concurrent retries share one job per caller and key", async () => {
  const profiles = [
    { username: "demo", social_accounts: { tiktok: {}, youtube: {}, instagram: {} } },
  ]
  server = await createServer({
    clock,
    callers: ["one", "two"].map((id) => ({ id, key: `fake-${id}`, profiles })),
  })
  const send = async (key: string, caller = "one") => {
    const response = await submit(server.port, form(clip), key, `Apikey fake-${caller}`)
    expect(response.status).toBe(202)
    return ((await response.json()) as { job_id: string }).job_id
  }
  const ids = await Promise.all([send("a"), send("a"), send("b"), send("a", "two")])
  expect(ids[0]).toBe(ids[1])
  expect(new Set(ids).size).toBe(3)
  expect(server.runtime.instance().jobs.count()).toBe(3)
})
