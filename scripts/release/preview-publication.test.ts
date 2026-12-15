import { expect, test } from "bun:test"
import { discoverPackages } from "./lib.ts"

for (const name of [
  "@crvouga/emulates-adapter-browser",
  "@crvouga/emulates-preview",
  "@crvouga/emulates-ui",
]) {
  test(`${name} participates in versioned public releases`, () => {
    const pkg = discoverPackages().find((entry) => entry.name === name)
    expect(pkg?.isPublic).toBe(true)
  })
}
