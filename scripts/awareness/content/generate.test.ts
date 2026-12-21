import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generate } from "./generate.ts"

test("draft catalog is reproducible, self-contained and excludes automated HN posts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "emulates-drafts-"))
  try {
    const local = [
      {
        kind: "pitch" as const,
        id: "local",
        channel: "Local",
        title: "Local pitch",
        body: "This private draft is only present in the test run.",
      },
    ]
    const catalog = await generate(directory, local)
    const read = (path: string) => readFile(join(directory, path), "utf8")
    expect(JSON.parse(await read("manifest.json"))).toEqual(catalog)
    expect(catalog.drafts.filter((d) => d.kind === "article")).toHaveLength(6)
    expect(catalog.drafts.some((d) => d.id === "local")).toBe(true)
    const index = await read("README.md")
    expect(index).toContain("news.ycombinator.com/newsguidelines.html")
    for (const draft of catalog.drafts) {
      expect(draft.status).toBe("draft")
      expect(draft.channel).not.toMatch(/hacker news|^hn$/i)
      expect(index).toContain(`(${draft.file})`)
      const markdown = await read(draft.file)
      expect(markdown.startsWith(`# ${draft.title}\n\n`)).toBe(true)
      const body = markdown.split("\n").slice(2).join("\n").trim()
      expect(body.length).toBeGreaterThan(30)
      if (draft.channel === "X") expect(body.length).toBeLessThanOrEqual(280)
      if (draft.channel === "Bluesky") expect(body.length).toBeLessThanOrEqual(300)
      if (draft.kind === "article") {
        expect(body).not.toMatch(/\]\((?!https?:|#)/)
        expect(body).not.toContain("<!--")
        expect(body).toContain("https://emulates.dev/")
        expect(body.split("```").length % 2).toEqual(1)
      }
    }
    expect(await generate(directory, local)).toEqual(catalog)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
