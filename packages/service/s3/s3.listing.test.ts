/** Reading a bucket page by page, against a plain list of what is in it. */
import { describe, expect, test } from "bun:test"
import { fcParameters } from "@crvouga/emulates-testing"
import fc from "fast-check"
import { S3API } from "./src/index.js"

const params = fcParameters(process.env)
const BUCKET = "http://mock/bucket"

/** Names whose order differs by UTF-16 unit, by UTF-8 byte, and with a slash in between. */
const segment = fc.constantFrom("a", "b", "a-b", "a0", "é", "ｚ", "😀")
const key = fc
  .tuple(fc.array(segment, { minLength: 1, maxLength: 3 }), fc.boolean())
  .map(([parts, folder]) => parts.join("/") + (folder ? "/" : ""))
const keys = fc.uniqueArray(key, { maxLength: 14 })

const ask = async (api: S3API, method: string, name: string, query = "", body?: string) => {
  const path = name.split("/").map(encodeURIComponent).join("/")
  const init = body === undefined ? { method } : { method, body }
  const response = await api.fetch(new Request(`${BUCKET}${name && `/${path}`}${query}`, init))
  const text = await response.text()
  if (response.status >= 300) throw new Error(`${method} ${name}${query}: ${text}`)
  return { text, version: response.headers.get("x-amz-version-id") }
}
const found = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].map(([, value]) => value as string)
const byBytes = (names: Iterable<string>) =>
  [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))

/** Follow a listing to its end. `between` runs before each page but the first. */
const readAll = async (
  api: S3API,
  options: { prefix: string; delimiter: string; max: number },
  between?: (page: number) => Promise<void>,
) => {
  const out = { keys: [] as string[], prefixes: [] as string[] }
  const query = new URLSearchParams({ "list-type": "2", "max-keys": String(options.max) })
  if (options.prefix) query.set("prefix", options.prefix)
  if (options.delimiter) query.set("delimiter", options.delimiter)
  for (let page = 1; page < 100; page++) {
    const { text } = await ask(api, "GET", "", `?${query}`)
    out.keys.push(...found(text, /<Contents><Key>([^<]*)</g))
    out.prefixes.push(...found(text, /<CommonPrefixes><Prefix>([^<]*)</g))
    const [token] = found(text, /<NextContinuationToken>([^<]*)</g)
    if (!token) return out
    query.set("continuation-token", token)
    await between?.(page)
  }
  throw new Error("the listing goes on for ever")
}

describe("reading a bucket page by page", () => {
  test("gives every key and every folder once, in byte order", async () => {
    await fc.assert(
      fc.asyncProperty(
        keys,
        fc.constantFrom("", "a", "a/", "a/b", "é/", "nothing"),
        fc.constantFrom("", "/"),
        fc.integer({ min: 2, max: 5 }),
        async (names, prefix, delimiter, max) => {
          const api = new S3API({ buckets: ["bucket"] })
          for (const name of names) await ask(api, "PUT", name, "", "")
          const inside = byBytes(names).filter((name) => name.startsWith(prefix))
          const slash = (name: string) => (delimiter ? name.indexOf("/", prefix.length) : -1)
          expect(await readAll(api, { prefix, delimiter, max })).toEqual({
            keys: inside.filter((name) => slash(name) < 0),
            prefixes: byBytes(
              new Set(
                inside
                  .filter((name) => slash(name) >= 0)
                  .map((name) => name.slice(0, slash(name) + 1)),
              ),
            ),
          })
        },
      ),
      params,
    )
  })

  test("neither skips nor repeats a key when others come and go in between", async () => {
    await fc.assert(
      fc.asyncProperty(
        keys,
        fc.array(fc.tuple(key, fc.boolean()), { maxLength: 8 }),
        fc.integer({ min: 2, max: 4 }),
        async (names, changes, max) => {
          const api = new S3API({ buckets: ["bucket"] })
          for (const name of names) await ask(api, "PUT", name, "", "")
          const now = new Set(names)
          const [always, ever] = [new Set(names), new Set(names)]
          const seen = await readAll(api, { prefix: "", delimiter: "", max }, async (page) => {
            const [name, put] = changes[page - 1] ?? []
            if (name === undefined) return
            await ask(api, put ? "PUT" : "DELETE", name, "", put ? "" : undefined)
            if (put) now.add(name) && ever.add(name)
            else now.delete(name) && always.delete(name)
          })
          expect(seen.keys).toEqual(byBytes(new Set(seen.keys)))
          for (const name of always) expect(seen.keys).toContain(name)
          for (const name of seen.keys) expect(ever.has(name)).toBe(true)
        },
      ),
      params,
    )
  })

  test("gives every version once, a key's newest first and only that one as the latest", async () => {
    const step = fc.record({
      name: fc.constantFrom("a", "a/b", "a-b", "é", "😀", "ｚ"),
      kind: fc.constantFrom("put", "put", "delete", "purge"),
      at: fc.nat(20),
    })
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { maxLength: 20 }),
        fc.integer({ min: 1, max: 4 }),
        async (steps, max) => {
          const api = new S3API({ buckets: ["bucket"] })
          const on = "<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>"
          await ask(api, "PUT", "", "?versioning", on)
          /** Newest first. */
          const versions = new Map<string, string[]>()
          for (const { name, kind, at } of steps) {
            const held = versions.get(name) ?? []
            if (kind === "purge") {
              const id = held[at % (held.length || 1)]
              if (id) await ask(api, "DELETE", name, `?versionId=${id}`)
              versions.set(
                name,
                held.filter((each) => each !== id),
              )
              continue
            }
            const { version } =
              kind === "put" ? await ask(api, "PUT", name, "", "") : await ask(api, "DELETE", name)
            // Deleting what is deleted already answers with the marker that is there.
            if (version && !held.includes(version)) versions.set(name, [version, ...held])
          }
          const listed: string[] = []
          const query = new URLSearchParams({ "max-keys": String(max) })
          for (let more = true; more; ) {
            const { text } = await ask(api, "GET", "", `?versions&${query}`)
            for (const [, body] of text.matchAll(
              /<(?:Version|DeleteMarker)>(.*?)<\/(?:Version|DeleteMarker)>/g,
            ))
              listed.push(
                (["Key", "VersionId", "IsLatest"] as const)
                  .map((tag) => found(body as string, new RegExp(`<${tag}>([^<]*)<`, "g"))[0])
                  .join(" "),
              )
            more = text.includes("<IsTruncated>true")
            query.set("key-marker", found(text, /<NextKeyMarker>([^<]*)</g)[0] ?? "")
            query.set("version-id-marker", found(text, /<NextVersionIdMarker>([^<]*)</g)[0] ?? "")
            expect(listed.length).toBeLessThanOrEqual(steps.length)
          }
          expect(listed).toEqual(
            byBytes(versions.keys()).flatMap((name) =>
              (versions.get(name) ?? []).map((id, index) => `${name} ${id} ${index === 0}`),
            ),
          )
        },
      ),
      params,
    )
  })
})
