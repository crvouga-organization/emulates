import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Draft } from "./generate.ts"

/** A guide's text for another site: no search comment, and links that work anywhere. */
const standalone = (markdown: string) =>
  markdown
    .split("\n\n")
    .filter((block) => !block.startsWith("<!-- search:"))
    .join("\n\n")
    .replace(
      /\]\((?!https?:|#)([^)#]+)\.md(#[^)]*)?\)/g,
      (_, path: string, anchor = "") =>
        `](https://emulates.dev/docs/${path.toLowerCase().replaceAll("_", "-")}${anchor})`,
    )
    .trim()

// Distribute the same guides that ship on the site and in the README.
export const articles: Draft[] = [
  "playwright-without-docker",
  "stripe-webhooks-locally",
  "parallel-postgres",
  "s3-without-aws",
  "disposable-demo",
  "postgres-stripe-checkout",
].map((id) => {
  const file = id.toUpperCase().replaceAll("-", "_")
  const markdown = readFileSync(join(import.meta.dir, "../../../docs", `${file}.md`), "utf8")
  const [heading, ...body] = markdown.split("\n")
  if (!heading?.startsWith("# ")) throw new Error(`Missing article heading in ${file}`)
  return {
    id,
    title: heading.slice(2),
    body: `${standalone(body.join("\n"))}\n\nFrom the [emulates docs](https://emulates.dev/docs/${id}).`,
    kind: "article",
    channel: "Technical guide",
  }
})
