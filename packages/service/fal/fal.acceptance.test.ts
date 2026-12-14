import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

test("image and video timelines, transient reads, enqueue ambiguity and asset bytes", async () => {
  let now = 0
  const rt = createRuntime({
    clock: { now: () => now },
    fixture: {
      dropFirst: true,
      faults: { submit: [429], poll: [503], result: [429], asset: [503] },
    },
  })
  const call = (path: string, body?: object, key = "fixture") =>
    rt.fetch(
      new Request(new URL(path, "https://queue.fal.run"), {
        headers: { authorization: `Key ${key}`, "content-type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      }),
    )
  const image = "/fal-ai/nano-banana-pro"
  const prompt = { prompt: "private prompt", num_images: 1 }
  expect((await call(image, prompt, "bad")).status).toBe(401)
  expect((await call(image, prompt)).status).toBe(429)
  expect(rt.instance().jobs.count()).toBe(0)
  await expect(call(image, prompt)).rejects.toThrow("dropped")
  expect(rt.instance().jobs.count()).toBe(1)
  for (const path of [image, "/fal-ai/flux-2-pro", "/fal-ai/kling-video/v3/pro/text-to-video"]) {
    const video = path.includes("video")
    const job = await (
      await call(
        path,
        video ? { prompt: "private prompt", duration: "5", generate_audio: false } : prompt,
      )
    ).json()
    if (path === image) expect((await call(job.status_url)).status).toBe(503)
    for (const status of ["IN_QUEUE", "IN_PROGRESS", "COMPLETED"]) {
      expect((await (await call(job.status_url)).json()).status).toBe(status)
      now += 100
    }
    if (path === image) expect((await call(job.response_url)).status).toBe(429)
    const result = await (await call(job.response_url)).json()
    const asset = video ? result.video : result.images[0]
    if (path === image) expect((await call(asset.url)).status).toBe(503)
    const bytes = await rt.fetch(new Request(asset.url))
    expect(bytes.headers.get("content-type")).toBe(video ? "video/mp4" : "image/png")
    expect((await bytes.arrayBuffer()).byteLength).toBe(Number(bytes.headers.get("content-length")))
  }
  expect(rt.instance().jobs.count()).toBe(4)
  expect(JSON.stringify(rt.state())).not.toContain("private prompt")
})
