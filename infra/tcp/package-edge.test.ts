import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("edge-build contains only the public build and exact tested relay", () => {
  const root = mkdtempSync(join(tmpdir(), "edge-build-"))
  const pack = () =>
    Bun.spawnSync(["bash", join(import.meta.dir, "../../sites/fleet/package-edge.sh"), "out"], {
      cwd: root,
    }).exitCode
  try {
    for (const dir of [
      "sites/docs/dist/.well-known",
      "sites/fleet/dist",
      "infra/tcp/target/release",
    ])
      mkdirSync(join(root, dir), { recursive: true })
    const docs = join(root, "sites/docs/dist")
    const worker = join(root, "sites/fleet/dist")
    const output = join(root, "out")
    writeFileSync(join(root, ".env.local"), "fixture")
    writeFileSync(join(root, "infra/tcp/target/release/emulates-tcp"), "tested", { mode: 0o755 })
    writeFileSync(join(worker, "index.js"), 'import "./chunk.js"')
    writeFileSync(join(worker, "chunk.js"), "export {}")
    writeFileSync(join(worker, "debug.map"), "debug")
    writeFileSync(join(docs, "_headers"), "headers")
    writeFileSync(join(docs, ".well-known/status"), "ok")
    expect(pack()).not.toBe(0)
    writeFileSync(join(docs, "_redirects"), "redirects")
    symlinkSync(join(root, ".env.local"), join(docs, "link"))
    expect(pack()).not.toBe(0)
    rmSync(join(docs, "link"))
    expect(pack()).toBe(0)
    const sha = createHash("sha256").update("tested").digest("hex")
    const binary = `assets/tcp/${sha}.bin`
    expect(readFileSync(join(output, binary), "utf8")).toBe("tested")
    expect(readdirSync(output, { recursive: true }).sort()).toEqual([
      "assets",
      "assets/.well-known",
      "assets/.well-known/status",
      "assets/_headers",
      "assets/_redirects",
      "assets/tcp",
      binary,
      "modules",
      "modules/chunk.js",
      "modules/index.js",
    ])
    expect(pack()).not.toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
