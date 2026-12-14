import { expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import {
  BlobAccessError,
  BlobError,
  BlobFileTooLargeError,
  BlobNotFoundError,
  BlobPreconditionFailedError,
  BlobServiceRateLimited,
  completeMultipartUpload,
  copy,
  createMultipartUpload,
  del,
  head,
  list,
  put,
  uploadPart,
} from "@vercel/blob"
import { DEFAULT_TOKEN } from "./src/index.js"
import { createServer, type VercelBlobServerOptions } from "./src/server.js"

const setup = async (options: VercelBlobServerOptions = {}) => {
  const server = await createServer(options)
  const oldUrl = process.env.VERCEL_BLOB_API_URL,
    oldRetries = process.env.VERCEL_BLOB_RETRIES
  process.env.VERCEL_BLOB_API_URL = `${server.url}/api/blob`
  process.env.VERCEL_BLOB_RETRIES = "0"
  return {
    server,
    close: async () => {
      if (oldUrl === undefined) delete process.env.VERCEL_BLOB_API_URL
      else process.env.VERCEL_BLOB_API_URL = oldUrl
      if (oldRetries === undefined) delete process.env.VERCEL_BLOB_RETRIES
      else process.env.VERCEL_BLOB_RETRIES = oldRetries
      await server.close()
    },
  }
}
const options = { access: "public" as const, token: DEFAULT_TOKEN, addRandomSuffix: false }
test("unmodified @vercel/blob 2.8.0: put → public binary GET → overwrite → del", async () => {
  const { server, close } = await setup()
  try {
    const bytes = Buffer.from([0, 255, 1, 128, 13, 10])
    const uploaded = await put("fixture/data.bin", Buffer.from(bytes), {
      ...options,
      contentType: "application/x-fixture",
      cacheControlMaxAge: 123,
    })
    expect(uploaded.pathname).toBe("fixture/data.bin")
    expect(uploaded.contentType).toBe("application/x-fixture")
    expect("size" in uploaded).toBe(false)
    const downloaded = await fetch(uploaded.url)
    expect(Array.from(new Uint8Array(await downloaded.arrayBuffer()))).toEqual([...bytes])
    expect(downloaded.headers.get("content-length")).toBe("6")
    expect(downloaded.headers.get("cache-control")).toBe("public, max-age=123")
    expect(downloaded.headers.get("etag")).toBe(uploaded.etag)
    expect((await head(uploaded.url, { token: DEFAULT_TOKEN })).size).toBe(6)
    await expect(put(uploaded.pathname, "duplicate", options)).rejects.toBeInstanceOf(BlobError)
    expect(await (await fetch(uploaded.url)).text()).not.toBe("duplicate")
    const overwritten = await put(uploaded.pathname, "replacement", {
      ...options,
      allowOverwrite: true,
    })
    expect(overwritten.url).toBe(uploaded.url)
    expect(await (await fetch(uploaded.url)).text()).toBe("replacement")
    await del(overwritten.url, { token: DEFAULT_TOKEN })
    expect((await fetch(uploaded.url)).status).toBe(404)
    await del([overwritten.url, overwritten.pathname, "missing.bin"], { token: DEFAULT_TOKEN })
    expect(server.runtime.instance().state.blobs.count()).toBe(0)
  } finally {
    await close()
  }
})
test("official SDK head/list/copy, lexical cursors and conditional writes", async () => {
  const { close } = await setup()
  try {
    const a = await put("file2.txt", "two", options)
    await put("file10.txt", "ten", options)
    await put("folder/child.txt", "child", options)
    const first = await list({ token: DEFAULT_TOKEN, limit: 1 })
    expect(first.blobs.map((b) => b.pathname)).toEqual(["file10.txt"])
    expect(first.hasMore).toBe(true)
    expect(first.blobs[0]?.uploadedAt).toBeInstanceOf(Date)
    const second = await list({ token: DEFAULT_TOKEN, limit: 1, cursor: first.cursor ?? "" })
    expect(second.blobs.map((b) => b.pathname)).toEqual(["file2.txt"])
    const third = await list({ token: DEFAULT_TOKEN, limit: 1, cursor: second.cursor ?? "" })
    expect(third.blobs.map((b) => b.pathname)).toEqual(["folder/child.txt"])
    expect(third.hasMore).toBe(false)
    const folded = await list({ token: DEFAULT_TOKEN, mode: "folded" })
    expect(folded.folders).toEqual(["folder/"])
    const copied = await copy(a.url, "copy.json", {
      ...options,
      ifMatch: a.etag,
      cacheControlMaxAge: 7,
    })
    expect(copied.contentType).toBe("application/json")
    expect(await (await fetch(copied.url)).text()).toBe("two")
    await expect(put(a.pathname, "bad", { ...options, ifMatch: '"wrong"' })).rejects.toBeInstanceOf(
      BlobPreconditionFailedError,
    )
    const updated = await put(a.pathname, "updated", { ...options, ifMatch: a.etag })
    expect(await (await fetch(updated.url)).text()).toBe("updated")
    await expect(head("missing", { token: DEFAULT_TOKEN })).rejects.toBeInstanceOf(
      BlobNotFoundError,
    )
  } finally {
    await close()
  }
})
test("official SDK automatic and manual multipart preserve binary bytes and replay completion", async () => {
  const { server, close } = await setup()
  try {
    const bytes = Buffer.from([0, 1, 2, 255])
    const auto = await put("auto.bin", Buffer.from(bytes), { ...options, multipart: true })
    expect(Array.from(new Uint8Array(await (await fetch(auto.url)).arrayBuffer()))).toEqual([
      ...bytes,
    ])
    const created = await createMultipartUpload("manual.bin", options)
    const part = await uploadPart("manual.bin", Buffer.from(bytes), {
      ...options,
      ...created,
      partNumber: 1,
    })
    expect(part.partNumber).toBe(1)
    expect((await list({ token: DEFAULT_TOKEN })).blobs.map((b) => b.pathname)).not.toContain(
      "manual.bin",
    )
    const completed = await completeMultipartUpload("manual.bin", [part], {
      ...options,
      ...created,
    })
    const replay = await completeMultipartUpload("manual.bin", [part], { ...options, ...created })
    expect(replay).toEqual(completed)
    expect(Array.from(new Uint8Array(await (await fetch(completed.url)).arrayBuffer()))).toEqual([
      ...bytes,
    ])
    expect(server.runtime.instance().state.blobs.count()).toBe(2)
  } finally {
    await close()
  }
})
test("SDK deserializes access, payload and rate-limit errors without retry sleeps", async () => {
  const { server, close } = await setup({ maxBlobBytes: 64 })
  try {
    await expect(
      put("bad.bin", "fixture", { ...options, token: "fixture-invalid" }),
    ).rejects.toBeInstanceOf(BlobAccessError)
    await expect(put("large.bin", Buffer.alloc(65), options)).rejects.toBeInstanceOf(
      BlobFileTooLargeError,
    )
    const preset = await fetch(`${server.url}/__admin/faults/presets/rate_limited`, {
      method: "POST",
    })
    expect(preset.status).toBe(201)
    await expect(put("rate.bin", "fixture", options)).rejects.toBeInstanceOf(BlobServiceRateLimited)
    expect(server.runtime.instance().state.blobs.count()).toBe(0)
  } finally {
    await close()
  }
})

test("private SDK reads and conditional writes stay in the authenticated store", async () => {
  const { server, close } = await setup({
    privateStores: ["fixture"],
    tokens: { [DEFAULT_TOKEN]: "fixture", vercel_blob_rw_other_fixture: "other" },
    fixtures: [{ storeId: "other", pathname: "record.json", bytes: "public" }],
  })
  const opts = { ...options, access: "private" } as const
  const read = async () => {
    // Bun's built-in undici shim lacks dispatchers. Run the published Node SDK under Node.
    const child = Bun.spawn(
      [
        "node",
        "--input-type=module",
        "-e",
        `
      import {createRequire} from "node:module"
      import {get} from "@vercel/blob"
      const {getGlobalDispatcher,setGlobalDispatcher}=createRequire(import.meta.resolve("@vercel/blob"))("undici")
      const local=getGlobalDispatcher()
      setGlobalDispatcher({dispatch(options,handler){
        const url=new URL(options.path,options.origin)
        if(url.origin!=="https://fixture.private.blob.vercel-storage.com"||url.searchParams.get("cache")!=="0") throw Error("Unexpected SDK read")
        const query=new URLSearchParams({storeId:"fixture",pathname:decodeURIComponent(url.pathname.slice(1))})
        return local.dispatch({...options,origin:process.argv[1],path:"/__admin/blobs/private?"+query},handler)
      }})
      const result=await get("record.json",{access:"private",useCache:false,token:process.argv[2]})
      console.log(JSON.stringify({text:await new Response(result.stream).text(),etag:result.blob.etag}))
      await local.close()
    `,
        server.url,
        DEFAULT_TOKEN,
      ],
      { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" },
    )
    const [exit, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (exit) throw new Error(err)
    return JSON.parse(out)
  }
  try {
    const initial = await put("record.json", "{}", opts)
    expect((await fetch(initial.url)).status).toBe(403)
    expect(
      (
        await fetch(initial.downloadUrl, {
          headers: { authorization: "Bearer vercel_blob_rw_other_fixture" },
        })
      ).status,
    ).toBe(403)
    expect((await fetch(initial.url, { method: "HEAD" })).status).toBe(403)
    expect(
      await (
        await fetch(initial.url, { headers: { authorization: `Bearer ${DEFAULT_TOKEN}` } })
      ).text(),
    ).toBe("{}")
    const first = await read(),
      second = await read()
    expect(first).toEqual({ text: "{}", etag: initial.etag })
    const winner = await put("record.json", "winner", { ...opts, ifMatch: first.etag })
    await expect(
      put("record.json", "lost", { ...opts, ifMatch: second.etag }),
    ).rejects.toBeInstanceOf(BlobPreconditionFailedError)
    expect(await read()).toEqual({ text: "winner", etag: winner.etag })
    const other = await head("record.json", { token: "vercel_blob_rw_other_fixture" })
    expect(await (await server.runtime.fetch(new Request(other.url))).text()).toBe("public")
  } finally {
    await close()
  }
})
