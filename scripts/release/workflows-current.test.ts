import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { $ } from "bun"

test("every main merge queues a stable release, including docs-only changes", () => {
  const workflow = readFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8")
  expect(workflow).toContain("push:\n    branches: [main]")
  expect(workflow).toContain("concurrency:\n  group: release-${{ github.ref }}\n  queue: max\n\n")
  expect(workflow).not.toContain("schedule:")
  expect(workflow).not.toContain("canary")
  expect(workflow).not.toContain("git diff --quiet")
  expect(workflow).toContain("git tag --points-at HEAD --list 'emulates@*'")
  expect(workflow).toContain('npm publish "$tarball" --access public --provenance --tag latest')
})

test("a stale workflow skips the npm publish", () => {
  const workflow = readFileSync(join(import.meta.dir, "../../.github/workflows/ci.yml"), "utf8")
  expect(workflow).toContain("steps.workflows.outputs.current")
  expect(workflow).toContain("run: bash scripts/release/workflows-current.sh")
  expect(workflow).toContain(
    "needs: checks\n    if: github.ref == 'refs/heads/main' && needs.checks.outputs.current == 'true'",
  )
  expect(workflow).toContain('tarball="./dist/emulates-$version.tgz"')
  expect(workflow).toContain('test -s "$tarball"')
  expect(workflow).toContain('npm publish "$tarball"')
})

test("defer the whole release only when main supersedes its workflows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "release-workflows-"))
  const output = join(dir, "output")
  const script = join(import.meta.dir, "workflows-current.sh")
  const run = async () => {
    writeFileSync(output, "")
    await $`GITHUB_OUTPUT=${output} bash ${script}`.cwd(dir).quiet()
    return readFileSync(output, "utf8").trim()
  }
  try {
    await $`git init -b main`.cwd(dir).quiet()
    await $`git config user.name test`.cwd(dir)
    await $`git config user.email test@example.invalid`.cwd(dir)
    await $`git remote add origin .`.cwd(dir)
    mkdirSync(join(dir, ".github/workflows"), { recursive: true })
    const workflow = join(dir, ".github/workflows/test.yml")
    writeFileSync(workflow, "name: old")
    await $`git add .github && git commit -m initial && git branch checked`.cwd(dir).quiet()
    expect(await run()).toBe("current=true")
    writeFileSync(join(dir, "README.md"), "updated")
    await $`git add README.md && git commit -m docs && git switch checked`.cwd(dir).quiet()
    expect(await run()).toBe("current=true")
    await $`git switch main`.cwd(dir).quiet()
    writeFileSync(workflow, "name: new")
    await $`git commit -am workflows && git switch checked`.cwd(dir).quiet()
    expect(await run()).toBe("current=false")
    await $`git remote remove origin`.cwd(dir).quiet()
    await expect(run()).rejects.toThrow()
    expect(readFileSync(output, "utf8")).toBe("")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
