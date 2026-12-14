import { createHash } from "node:crypto"
import { join } from "node:path"
import { preflight, SetupError } from "../../sites/fleet/preflight.ts"
import { REPO } from "../release/lib.ts"
import { readSecret, run } from "./lib.ts"

const repo = `https://github.com/${REPO}`
const guide = `Cloudflare setup for the existing mockingbird Worker

1. Edit the current token or create a custom token for the account owning mockingbird.codes.
   https://dash.cloudflare.com/profile/api-tokens
   https://dash.cloudflare.com/?to=/:account/api-tokens
   Account / Workers Scripts / Edit
   Account / Billing / Read
   Zone / Zone / Read for mockingbird.codes
   https://developers.cloudflare.com/fundamentals/api/get-started/create-token/
2. Check the Workers and Durable Objects spending limits ($20 combined maximum).
   https://dash.cloudflare.com/?to=/:account/billing
   https://developers.cloudflare.com/billing/manage/spend-management/
3. Check the existing Worker and the GitHub Actions secrets.
   https://dash.cloudflare.com/?to=/:account/workers/services/view/mockingbird/production
   ${repo}/settings/secrets/actions
4. After manual merge, review deployment, scheduled checks and public health.
   ${repo}/actions/workflows/publish.yml
   ${repo}/actions/workflows/hosted-fleet.yml
   https://mockingbird.codes/fleet
   https://fleet.mockingbird.codes/healthz

bun run cloudflare:setup           Check and offer to upsert both repository secrets
bun run cloudflare:setup --status  Inspect GitHub secret names and public health without a token
bun run cloudflare:setup --check   Check a supplied token without writing
bun run cloudflare:setup --links   Show this guide without network access`

type Stamps = Record<string, string>
const names = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] as const
type Values = Record<(typeof names)[number], string>

// Bind the local receipt to GitHub's last update. Never save a value or trust
// the receipt if a maintainer changed the corresponding secret elsewhere.
export function receipt(values: Values, stamps: Stamps) {
  return Object.fromEntries(
    names
      .filter((name) => stamps[name])
      .map((name) => [
        name,
        createHash("sha256")
          .update(JSON.stringify([REPO, name, values[name], stamps[name]]))
          .digest("hex"),
      ]),
  )
}

async function metadata(): Promise<Stamps> {
  const result = await run(["gh", "secret", "list", "--repo", REPO, "--json", "name,updatedAt"])
  if (!result.ok)
    throw new SetupError(
      `Cannot list Actions secrets. Run gh auth login and check access to ${REPO}.`,
    )
  const rows = JSON.parse(result.stdout) as { name: string; updatedAt: string }[]
  return Object.fromEntries(rows.map((r) => [r.name, r.updatedAt]))
}

export async function upsert(
  values: Values,
  previous: Stamps,
  io: {
    list: typeof metadata
    confirm: (changes: string[]) => Promise<boolean>
    set: (name: string, value: string) => Promise<boolean>
    save: (stamps: Stamps) => Promise<void>
  },
) {
  const before = await io.list()
  const current = receipt(values, before)
  const changes = names.filter((name) => !current[name] || current[name] !== previous[name])
  if (!changes.length) return "Already configured. No changes."
  if (!(await io.confirm(changes))) return "Cancelled. No changes."
  const fresh = await io.list()
  if (names.some((name) => before[name] !== fresh[name]))
    throw new SetupError("Secrets changed during confirmation. Check GitHub before running again.")
  for (const name of changes) {
    if (!(await io.set(name, values[name])))
      throw new SetupError(
        `Could not confirm ${name}. Check GitHub for partial changes before rerunning.`,
      )
  }
  const after = await io.list()
  if (
    names.some((name) => !after[name] || (!changes.includes(name) && before[name] !== after[name]))
  )
    throw new SetupError("Unexpected secret metadata after upload. Verify both secrets in GitHub.")
  await io.save(receipt(values, after))
  return "Both repository secrets are present. No deployment or billing changes made."
}

async function main() {
  console.log(guide)
  const args = process.argv.slice(2)
  if (
    args.length > 1 ||
    args.some((a) => !["--links", "--help", "--check", "--status"].includes(a))
  )
    throw new SetupError("Invalid arguments. Never pass credentials on the command line.")
  if (args.includes("--links") || args.includes("--help")) return
  if (args.includes("--status")) {
    const stamps = await metadata()
    for (const name of names) {
      console.log(stamps[name] ? `[PRESENT] ${name} (value unverified)` : `[MISSING] ${name}`)
      if (!stamps[name]) process.exitCode = 1
    }
    for (const url of [
      "https://mockingbird.codes/fleet",
      "https://fleet.mockingbird.codes/healthz",
    ]) {
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      }).catch(() => null)
      const body = await response?.text().catch(() => undefined)
      const ok =
        response?.status === 200 &&
        body &&
        (url.endsWith("/fleet") ? body.includes("Create fleet") : validHealth(body))
      console.log(`[${ok ? "PASS" : "FAIL"}] ${url} (${response?.status ?? "unreachable"})`)
      if (!ok) process.exitCode = 1
    }
    return
  }
  const check = args.includes("--check")
  if (!check && (!process.stdin.isTTY || !process.stdout.isTTY))
    throw new SetupError("Run interactively in a terminal or use --check.")
  const { CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID } = process.env
  const token =
    (check && CLOUDFLARE_API_TOKEN) ||
    (process.stdin.isTTY ? (await readSecret("Paste CLOUDFLARE_API_TOKEN (hidden): ")).trim() : "")
  if (!token) throw new SetupError("Missing CLOUDFLARE_API_TOKEN.")
  const account = await preflight(token, check ? CLOUDFLARE_ACCOUNT_ID : undefined)
  if (check) return
  const dir = await run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (!dir.ok) throw new SetupError("Run inside the Mockingbird checkout.")
  const file = Bun.file(join(dir.stdout, "mockingbird-cloudflare-receipt.json"))
  const previous = (await file.exists()) ? await file.json() : {}
  console.log(
    await upsert({ CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account }, previous, {
      list: metadata,
      async confirm(changes) {
        console.log(
          `GitHub cannot expose existing values. Upsert ${changes.join(", ")} in ${REPO}?`,
        )
        return (
          (await readSecret(
            "Confirm Workers Scripts Edit and type UPDATE to proceed (hidden, Enter cancels): ",
          )) === "UPDATE"
        )
      },
      async set(name, value) {
        const { ok } = await run(["gh", "secret", "set", name, "--repo", REPO], { stdin: value })
        if (ok) console.log(`[SET] ${name}`)
        return ok
      },
      async save(data) {
        await Bun.write(file, JSON.stringify(data))
      },
    }),
  )
}

function validHealth(body: string) {
  try {
    return JSON.parse(body)?.ok === true
  } catch {
    return false
  }
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error(
      error instanceof SetupError
        ? error.message
        : "Setup interrupted or failed. Check gh authentication, terminal and local receipt access.",
    )
    process.exitCode = 1
  }
}
