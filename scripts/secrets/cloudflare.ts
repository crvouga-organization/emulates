import { createHash, generateKeyPairSync, privateDecrypt } from "node:crypto"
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

bun run cloudflare:setup           Validate the saved GitHub credentials and repair missing settings
bun run cloudflare:setup --rotate  Explicitly replace the GitHub token
bun run cloudflare:setup --status  Inspect GitHub secret names and public health without a token
bun run cloudflare:setup --check   Check a supplied token without writing
bun run cloudflare:setup --links   Show this guide without network access`

type Stamps = Record<string, string>
const names = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] as const
type Values = Partial<Record<(typeof names)[number], string>>

// Bind the local receipt to GitHub's last update. Never save a value or trust
// the receipt if a maintainer changed the corresponding secret elsewhere.
export function receipt(values: Values, stamps: Stamps) {
  return Object.fromEntries(
    names
      .filter((name) => stamps[name] && values[name])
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
  initial?: Stamps,
) {
  const before = initial ?? (await io.list())
  const current = receipt(values, before)
  const changes = names.filter(
    (name) => values[name] && (!current[name] || current[name] !== previous[name]),
  )
  if (!changes.length) return "Already configured. No changes."
  if (!(await io.confirm(changes))) return "Cancelled. No changes."
  const fresh = await io.list()
  if (names.some((name) => before[name] !== fresh[name]))
    throw new SetupError("Secrets changed during confirmation. Check GitHub before running again.")
  for (const name of changes) {
    if (!(await io.set(name, values[name] as string)))
      throw new SetupError(
        `Could not confirm ${name}. Check GitHub for partial changes before rerunning.`,
      )
  }
  const after = await io.list()
  if (
    names.some((name) => !after[name] || (!changes.includes(name) && before[name] !== after[name]))
  )
    throw new SetupError("Unexpected secret metadata after upload. Verify both secrets in GitHub.")
  await io.save({ ...previous, ...receipt(values, after) })
  return "Both repository secrets are present. No deployment or billing changes made."
}

const fixes = {
  zone: "Check token validity and Zone / Zone / Read for mockingbird.codes.",
  account:
    "The saved account ID does not match mockingbird.codes. Copy the correct ID from https://dash.cloudflare.com/",
  billing: "Enable Account / Billing / Read for the hosting account on the existing token.",
  limits:
    "Open Billing → Spend Management. Workers and Durable Objects each need a positive monthly limit switched On ($20 combined maximum). Review account-wide usage first.\nhttps://dash.cloudflare.com/?to=/:account/billing",
  worker:
    "Check Account / Workers Scripts / Edit and confirm the domains belong to mockingbird.\nhttps://dash.cloudflare.com/?to=/:account/workers/services/view/mockingbird/production",
}
type Result = keyof typeof fixes | "passed"

function explain(step: keyof typeof fixes) {
  console.log(fixes[step])
  if (step === "zone" || step === "billing" || step === "worker") {
    console.log("User tokens    https://dash.cloudflare.com/profile/api-tokens")
    console.log("Account tokens https://dash.cloudflare.com/?to=/:account/api-tokens")
  }
}

// Never dispatch the old main workflow, which deploys a separate Worker.
// While introducing the check, use only a pushed checkout with the new input.
async function verifyStored(): Promise<Result> {
  const path = ".github/workflows/hosted-fleet.yml"
  const main = await run([
    "gh",
    "api",
    `repos/${REPO}/contents/${path}?ref=main`,
    "-H",
    "Accept: application/vnd.github.raw+json",
  ])
  if (!main.ok)
    throw new SetupError(
      "Cannot check the workflow on main. Check gh auth login and repository access.",
    )
  let ref = "main"
  if (!main.stdout.includes("check_credentials_only:")) {
    ref = (await run(["git", "branch", "--show-current"])).stdout
    const pushed = await run(["git", "show", `origin/${ref}:${path}`])
    if (!ref || ref === "main" || !pushed.ok || !pushed.stdout.includes("check_credentials_only:"))
      throw new SetupError("The read-only workflow is not available on main or this branch.")
  }
  console.log(`Checking saved credentials in GitHub Actions on ${ref}…`)
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 })
  const identity_public_key = publicKey.export({ format: "der", type: "spki" }).toString("base64")
  const dispatch = await run(
    [
      "gh",
      "api",
      `repos/${REPO}/actions/workflows/hosted-fleet.yml/dispatches`,
      "--method",
      "POST",
      "-H",
      "X-GitHub-Api-Version: 2026-03-10",
      "--input",
      "-",
      "--jq",
      ".workflow_run_id",
    ],
    {
      stdin: JSON.stringify({ ref, inputs: { check_credentials_only: true, identity_public_key } }),
    },
  )
  const id = dispatch.stdout
  if (!dispatch.ok || !/^\d+$/.test(id))
    throw new SetupError(
      `Could not confirm the read-only check. Inspect ${repo}/actions/workflows/hosted-fleet.yml`,
    )
  const url = `${repo}/actions/runs/${id}`
  console.log(url)
  const watch = await run([
    "gh",
    "run",
    "watch",
    id,
    "--repo",
    REPO,
    "--interval",
    "10",
    "--exit-status",
  ])
  const logs = await readCheckLog(() => run(["gh", "run", "view", id, "--repo", REPO, "--log"]))
  // Never forward arbitrary workflow output to the terminal.
  const sealed = logs.stdout.match(/CLOUDFLARE_IDENTITY=([a-zA-Z0-9+/=]+)/)?.[1]
  if (sealed) {
    const { scope, id, name, limits } = JSON.parse(
      privateDecrypt(
        { key: privateKey, oaepHash: "sha256" },
        Buffer.from(sealed, "base64"),
      ).toString(),
    )
    if (Number.isSafeInteger(limits?.workers) && Number.isSafeInteger(limits?.durable_objects)) {
      const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`
      console.log(
        `Workers ${usd(limits.workers)} + Durable Objects ${usd(limits.durable_objects)} = ${usd(limits.workers + limits.durable_objects)} combined (maximum $20.00).`,
      )
    }
    if ((scope === "user" || scope === "account") && /^[a-f0-9]{32}$/.test(id)) {
      console.log(
        `Cloudflare ${scope} token · ${name ? JSON.stringify(name) : "name unavailable"} · ID ${id}`,
      )
      console.log(
        scope === "user"
          ? "https://dash.cloudflare.com/profile/api-tokens"
          : "https://dash.cloudflare.com/?to=/:account/api-tokens",
      )
    }
  }
  return checkResult(logs.stdout, logs.ok && watch.ok, url)
}

// Actions can finish before its log archive is readable. Retry only that read,
// never the dispatch, and leave rate limits and authentication failures alone.
export async function readCheckLog(
  read: () => Promise<{ ok: boolean; stdout: string; stderr: string }>,
  wait = () => Bun.sleep(4000),
) {
  const logs = await read()
  if (
    logs.ok
      ? !logs.stdout.includes("CLOUDFLARE_CHECK=")
      : /log.*(not found|not available|not ready)|HTTP 404|still in progress/i.test(logs.stderr) &&
        !/rate limit|HTTP (403|429)/i.test(logs.stderr)
  ) {
    await wait()
    return read()
  }
  return logs
}

export function checkResult(output: string, success: boolean, url: string): Result {
  const code = output.match(
    /CLOUDFLARE_CHECK=(passed|zone|account|billing|limits|worker)\b/,
  )?.[1] as Result | undefined
  if (!code || (code === "passed" && !success))
    throw new SetupError(
      `Could not confirm the credential check. Inspect ${url}. No secrets changed by the check.`,
    )
  if (code === "limits") {
    console.log("[PASS] Billing Read.")
    const product = output.match(
      /Missing enabled spending limit for (Workers and Durable Objects|Workers|Durable Objects)\./,
    )?.[1]
    if (product) console.log(`[FAIL] Missing enabled spending limit for ${product}.`)
    else if (output.includes("Existing usage limits exceed $20 combined"))
      console.log("[FAIL] The combined limits exceed $20.")
  }
  return code
}

export async function wizard(
  io: {
    list: typeof metadata
    ask: typeof readSecret
    verify: typeof verifyStored
    write: typeof writeSecrets
    localToken?: string | undefined
    validate?: typeof preflight
  },
  rotate = false,
) {
  console.log("Step 1 · Check GitHub Actions secrets")
  let stamps = await io.list()
  for (const name of names) console.log(`${name}  ${stamps[name] ? "present" : "missing"}`)
  console.log("Step 2 · Validate Cloudflare access")
  for (;;) {
    const updates: Values = {}
    if (!stamps.CLOUDFLARE_API_TOKEN || rotate) {
      console.log(rotate ? "Replace the saved token" : "Add the missing Cloudflare token")
      console.log("https://dash.cloudflare.com/profile/api-tokens")
      const token = io.localToken || (await io.ask("Token (hidden, Enter cancels): ")).trim()
      if (!token) return
      if (io.localToken) console.log("Using the local CLOUDFLARE_API_TOKEN.")
      let account: string
      for (;;) {
        try {
          account = await (io.validate ?? preflight)(token)
          break
        } catch (error) {
          if (!(error instanceof SetupError) || error.step === "unknown") throw error
          console.log(error.message)
          explain(error.step)
          if (await io.ask("Enter to retry this token, q to quit: ")) return
        }
      }
      updates.CLOUDFLARE_API_TOKEN = token
      if (!stamps.CLOUDFLARE_ACCOUNT_ID) updates.CLOUDFLARE_ACCOUNT_ID = account
    } else if (stamps.CLOUDFLARE_ACCOUNT_ID) {
      const result = await io.verify()
      if (result !== "zone" && result !== "account")
        console.log("[PASS] Zone Read and account ID match.")
      if (result === "passed" || result === "worker")
        console.log("[PASS] Billing Read and both spending limits.")
      if (result === "passed") {
        console.log("[PASS] Existing mockingbird Worker and custom domain access.")
        console.log("Only deployment proves Workers Scripts Edit. No deployment started.")
        return
      }
      explain(result)
      if (result === "limits") {
        if (await io.ask("Enter to recheck limits with the same token, q to quit: ")) return
        continue
      }
      if (result !== "account") {
        const choice = await io.ask(
          "Enter to recheck the saved token, r to replace it, q to quit: ",
        )
        if (choice && choice !== "r") return
        rotate = choice === "r"
        stamps = await io.list()
        continue
      }
    }
    if (!updates.CLOUDFLARE_API_TOKEN) {
      console.log("Keep the saved token. Get the account ID from https://dash.cloudflare.com/")
      const id = (await io.ask("Account ID (hidden, Enter cancels): ")).trim()
      if (!id) return
      if (!/^[a-f0-9]{32}$/.test(id))
        throw new SetupError("Expected a 32-character hexadecimal account ID.")
      updates.CLOUDFLARE_ACCOUNT_ID = id
    }
    if (!(await io.write(updates, stamps))) return
    rotate = false
    stamps = await io.list()
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (
    args.length > 1 ||
    args.some((a) => !["--links", "--help", "--check", "--status", "--rotate"].includes(a))
  )
    throw new SetupError("Invalid arguments. Never pass credentials on the command line.")
  if (args.includes("--links") || args.includes("--help")) return console.log(guide)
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
  if (check) {
    const token =
      CLOUDFLARE_API_TOKEN ||
      (process.stdin.isTTY ? (await readSecret("API token (hidden): ")).trim() : "")
    if (!token) throw new SetupError("Missing CLOUDFLARE_API_TOKEN.")
    await preflight(token, CLOUDFLARE_ACCOUNT_ID)
    return
  }
  await wizard(
    {
      list: metadata,
      verify: verifyStored,
      ask: readSecret,
      write: writeSecrets,
      localToken: CLOUDFLARE_API_TOKEN,
    },
    args.includes("--rotate"),
  )
}

async function writeSecrets(values: Values, initial: Stamps) {
  const dir = await run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"])
  if (!dir.ok) throw new SetupError("Run inside the Mockingbird checkout.")
  const file = Bun.file(join(dir.stdout, "mockingbird-cloudflare-receipt.json"))
  const previous = (await file.exists()) ? await file.json() : {}
  const result = await upsert(
    values,
    previous,
    {
      list: metadata,
      async confirm(changes) {
        console.log(
          `GitHub cannot expose existing values. Upsert ${changes.join(", ")} in ${REPO}?`,
        )
        return (
          (await readSecret(
            "Type UPDATE to save only the listed secrets (hidden, Enter cancels): ",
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
    },
    initial,
  )
  console.log(result)
  return result.startsWith("Both")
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
