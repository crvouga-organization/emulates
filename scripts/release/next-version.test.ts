import { expect, test } from "bun:test"
import { nextVersion } from "./next-version.ts"

test("fixes and maintenance merges always ship a patch", () => {
  for (const type of [
    "fix",
    "perf",
    "docs",
    "chore",
    "ci",
    "test",
    "refactor",
    "revert",
    "build",
  ]) {
    expect(nextVersion("1.2.9", [`${type}: update\n\nfeat: quoted example`])).toBe("1.2.10")
  }
  expect(nextVersion("1.2.9", [])).toBe("1.2.10")
})

test("a feature anywhere in the range resets the patch", () => {
  for (const header of ["feat: new service", "feat(redis): new command"]) {
    expect(nextVersion("1.9.3", ["fix: first", header, "docs: last"])).toBe("1.10.0")
  }
})

test("breaking changes take precedence over features", () => {
  for (const message of [
    "feat!: remove an option",
    "fix(api)!: change default",
    "refactor: rename\n\nBREAKING CHANGE: removed old name",
    "fix: rename\n\nBREAKING-CHANGE: removed old name",
  ]) {
    expect(nextVersion("1.9.3", ["feat: new command", message])).toBe("2.0.0")
  }
})

test("reject a missing or prerelease baseline", () => {
  expect(() => nextVersion("", [])).toThrow()
  expect(() => nextVersion("1.2.3-canary.1", [])).toThrow()
})
