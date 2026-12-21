import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import GithubSlugger from "github-slugger"
import { fleetEnv, SWAP_TABLE } from "../src/lib/hosted-fleet.ts"

const guide = readFileSync(join(import.meta.dir, "../../../docs/FREE_INFRA.md"), "utf8")

test("Copy .env gives every value of a fleet the name the guide reads it by", () => {
  const env = fleetEnv({
    id: "id",
    adminToken: "token",
    databaseUrl: "postgresql://db",
    urls: { s3: "u/s3", resend: "u/resend", "expo-push": "u/expo-push" },
    origins: { google: "https://google", github: "https://github" },
  })
  expect(env).toBe(
    [
      "EMULATES_FLEET_ID=id",
      "EMULATES_ADMIN_TOKEN=token",
      "DATABASE_URL=postgresql://db",
      "S3_ENDPOINT=u/s3",
      "RESEND_BASE_URL=u/resend",
      "EXPO_PUSH_BASE_URL=u/expo-push",
      "GOOGLE_ISSUER=https://google",
      "GITHUB_BASE_URL=https://github",
      "",
    ].join("\n"),
  )
  // Every variable the guide's code reads is one the button writes.
  const written = fleetEnv({
    id: "",
    adminToken: "",
    databaseUrl: "x",
    urls: Object.fromEntries(
      ["resend", "s3", "stripe", "tmdb", "twilio", "youtube"].map((name) => [name, ""]),
    ),
    origins: { google: "", oidc: "", github: "" },
  })
    .split("\n")
    .map((line) => line.split("=")[0])
  const read = [...guide.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map(([, name]) => name)
  expect(read.length).toBeGreaterThan(4)
  expect(read.filter((name) => !written.includes(name))).toEqual([])
})

test("each row of the page's service table links to a section of the guide", () => {
  const slugger = new GithubSlugger()
  const headings = [...guide.matchAll(/^#{2,3} (.+)$/gm)].map(([, text]) =>
    slugger.slug(text as string),
  )
  expect(SWAP_TABLE.filter((row) => !headings.includes(row.guide))).toEqual([])
})
