import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createRuntime } from "./src/index.js"
import { createServer } from "./src/server.js"

const repo = "fixture/whisper",
  path = "model.bin"
test("moving main preserves pinned downloads and separates lookup failures", async () => {
  const rt = createRuntime()
  const get = (revision: string, file = path, repository = repo) =>
    rt.fetch(new Request(`http://local/${repository}/resolve/${revision}/${file}`))
  const api = rt.instance()
  api.files.insert("new", { repo, path, revision: "v2", bytes: [100] })
  api.aliases.insert(`${repo}/main`, "v2")
  expect(await (await get("main")).text()).toBe("d")
  const reads = await Promise.all([get("v1"), get("v1")])
  for (const response of reads) {
    expect(response.headers.get("content-length")).toBe("3")
    expect(
      createHash("sha256")
        .update(await response.bytes())
        .digest("hex"),
    ).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
  }
  expect(api.downloads.get(`${repo}/v1/${path}`)).toBe(2)
  expect((await get("other")).headers.get("x-error-code")).toBe("RevisionNotFound")
  expect((await get("v1", "unknown")).headers.get("x-error-code")).toBe("EntryNotFound")
  expect((await get("v1", path, "unknown/repo")).headers.get("x-error-code")).toBe("RepoNotFound")
})
test("a loopback HTTP disconnect interrupts a reader, then redirect and retry succeed", async () => {
  const server = await createServer({
    fixture: {
      files: [
        {
          repo,
          path,
          bytes: Array(8192).fill(97),
          revision: "v1",
          redirect: true,
          attempts: ["truncate", "complete", "corrupt", "chunked"],
        },
      ],
    },
  })
  try {
    const url = `${server.url}/${repo}/resolve/main/${path}`
    const broken = await fetch(url)
    expect(broken.headers.get("content-length")).toBe("8192")
    await expect(broken.arrayBuffer()).rejects.toThrow()
    const retry = await fetch(url)
    expect(await retry.text()).toBe("a".repeat(8192))
    const corrupt = await (await fetch(url)).bytes()
    expect(corrupt.length).toBe(8192)
    expect(corrupt[0]).not.toBe(97)
    const chunked = await fetch(url)
    expect(chunked.headers.has("content-length")).toBe(false)
    expect((await chunked.bytes()).length).toBe(8192)
  } finally {
    await server.close()
  }
})
