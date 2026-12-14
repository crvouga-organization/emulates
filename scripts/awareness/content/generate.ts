import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { state } from "../evidence.ts"
import { articles } from "./articles.ts"

export type Draft = {
  id: string
  channel: string
  kind: "post" | "article" | "pitch" | "listing" | "contribution"
  title: string
  body: string
}

export async function generate(directory: string, outreach: Draft[] = []) {
  const drafts = [...articles, ...outreach]
  const ids = new Set<string>()
  const entries = drafts.map(({ id, channel, kind, title, body }) => {
    if (!/^[a-z0-9-]+$/.test(id) || ids.has(id))
      throw new Error(`Invalid or duplicate draft: ${id}`)
    ids.add(id)
    if (!body.trim() || !title.trim()) throw new Error(`Empty draft: ${id}`)
    return { id, channel, kind, title, file: `${id}.md`, status: "draft" as const }
  })

  await mkdir(directory, { recursive: true })
  for (const draft of drafts) {
    await writeFile(join(directory, `${draft.id}.md`), `# ${draft.title}\n\n${draft.body.trim()}\n`)
  }
  const manifest = { version: 1, drafts: entries }
  const index = entries.map(({ file, channel, title }) => `- **${channel}** [${title}](${file})`)
  await writeFile(
    join(directory, "README.md"),
    [
      "# Mockingbird draft library",
      "",
      "These are drafts. Generating them never contacts anyone. The first heading is the title or subject. For social posts with no title field, use only the body.",
      "",
      "Choose the most relevant audience for each announcement. Check its current submission rules and prior posts before publishing. Use personal outreach only in relevant conversations with people who welcome it. Contribution proposals need a concrete fit and the maintainer’s approval before implementation.",
      "",
      "## Hacker News (private research only)",
      "",
      "The [HN guidelines](https://news.ycombinator.com/newsguidelines.html) prohibit generated text and automated posting. This channel is excluded from the manifest. For private reference, check the [playgrounds](https://mockingbird.codes/services), [coverage](https://mockingbird.codes/coverage) and [architecture](https://mockingbird.codes/why). Verify any timing against a reproducible run with the same workload and runner.",
      "",
      "## Drafts",
      "",
      ...index,
      "",
    ].join("\n"),
  )
  await writeFile(join(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

if (import.meta.main) {
  const directory = process.argv[2]
  if (!directory || process.argv.length !== 3) {
    throw new Error("Usage: bun scripts/awareness/content/generate.ts <output-directory>")
  }
  const file = Bun.file(join(state, "drafts.json"))
  const { drafts } = await generate(directory, (await file.exists()) ? await file.json() : [])
  console.log(`Generated ${drafts.length} drafts in ${directory}`)
}
