import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Draft } from "./generate.ts"

// Distribute the same guides that ship on the site and in the README.
export const articles: Draft[] = [
  "playwright-without-docker",
  "stripe-webhooks-locally",
  "parallel-postgres",
  "s3-without-aws",
  "disposable-demo",
  "mockingbird-testcontainers-localstack",
].map((id) => {
  const file = id.toUpperCase().replaceAll("-", "_")
  const markdown = readFileSync(join(import.meta.dir, "../../../docs", `${file}.md`), "utf8")
  const [heading, ...body] = markdown.split("\n")
  if (!heading?.startsWith("# ")) throw new Error(`Missing article heading in ${file}`)
  return {
    id,
    title: heading.slice(2),
    body: body.join("\n").trim(),
    kind: "article",
    channel: "Technical guide",
  }
})
