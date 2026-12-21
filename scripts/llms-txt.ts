/**
 * Generates `llms.txt` (https://llmstxt.org): the index coding agents read to find every
 * published emulator service's docs. Package lists, descriptions and parity come from each
 * package.json and the summary from the copy the README and docs site share
 * (sites/docs/src/lib/content.ts), so nothing here is edited by hand.
 *
 *   bun run llms:sync     rewrite llms.txt
 *   bun run check:llms    fail if llms.txt is stale (CI)
 *
 * The free-infra section copies the agent contract from docs/FREE_INFRA.md
 * (between the agent-contract markers) so an agent can call the host from
 * llms.txt alone.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  ADMIN_CONTROLS,
  DEFINITION,
  FLEET,
  FREE_INFRA,
  GUIDE_CHILDREN,
  IDENTITY,
} from "../sites/docs/src/lib/content.ts"
import { guideInfo } from "../sites/docs/src/lib/guides.ts"
import { FIRST_TEST } from "../sites/docs/src/lib/quick-start.ts"
import { discoverPackages, REPO, root } from "./release/lib.ts"

const RAW = `https://raw.githubusercontent.com/${REPO}/main`
const OUT = join(root, "llms.txt")

/** The caller contract, with repo-relative links made absolute for llms.txt. */
function agentContract(): string {
  const file = readFileSync(join(root, FREE_INFRA.guide), "utf8")
  const match = /<!-- agent-contract:start -->\n([\s\S]*?)\n<!-- agent-contract:end -->/.exec(file)
  if (!match?.[1]) {
    console.error(
      `::error::${FREE_INFRA.guide} is missing the agent-contract markers llms.txt copies`,
    )
    process.exit(1)
  }
  return match[1].replace(/\]\(([^)]+)\)/g, (full, href: string) => {
    if (/^[a-z]+:/i.test(href) || href.startsWith("#")) return full
    const path = href.startsWith("../") ? href.slice(3) : `docs/${href}`
    return `](${RAW}/${path})`
  })
}

type Manifest = {
  description?: string
  emulates?: { layer?: string; parity?: unknown }
}

const pkgs = discoverPackages()
  .filter((p) => p.isPublic)
  .sort((a, b) => a.name.localeCompare(b.name))
const serviceLines: string[] = []
const toolingLines: string[] = []
const previewTools: Record<string, string> = {
  "@crvouga/emulates-adapter-browser":
    "Browser runtime adapters for examples that run with emulators in a tab.",
  "@crvouga/emulates-preview":
    "Worker hosting, Fetch transport and build helpers used by browser-based emulator examples.",
  "@crvouga/emulates-ui": "Shared UI for emulator inspectors, dashboards and examples.",
}
for (const pkg of pkgs) {
  const manifest = JSON.parse(readFileSync(pkg.manifestPath, "utf8")) as Manifest
  if (Object.hasOwn(previewTools, pkg.name)) {
    toolingLines.push(
      `- [${pkg.name.replace(/^@crvouga\/emulates-(?:service-)?/, "emulates/")}](${RAW}/${pkg.relDir}/README.md): ${previewTools[pkg.name]}`,
    )
    continue
  }
  if (pkg.name === "@crvouga/emulates-fleet" && manifest.emulates?.layer === "adapter") {
    toolingLines.push(
      `- [${pkg.name.replace(/^@crvouga\/emulates-(?:service-)?/, "emulates/")}](${RAW}/${pkg.relDir}/README.md): The \`emulates-fleet\` CLI and its Node API: start every installed emulator from one \`emulates.json\`, each on its own port, with one controller, a ready file, a control client, archives and the \`--dashboard\`. Start here. This is tooling, not a vendor emulator.`,
    )
    continue
  }
  if (pkg.name === "@crvouga/emulates-runtime" && manifest.emulates?.layer === "runtime") {
    toolingLines.push(
      `- [${pkg.name.replace(/^@crvouga\/emulates-(?:service-)?/, "emulates/")}](${RAW}/${pkg.relDir}/README.md): The runtime every emulator service depends on (router, admin API and page, snapshots, faults, clock), installed once however many emulators an application uses.`,
    )
    continue
  }
  if (pkg.name === "@crvouga/emulates-notifications" && manifest.emulates?.layer === "tool") {
    toolingLines.push(
      `- [${pkg.name.replace(/^@crvouga\/emulates-(?:service-)?/, "emulates/")}](${RAW}/${pkg.relDir}/README.md): Notification test harness that reads a fleet's Twilio, Resend, FCM, SES, SNS, Customer.io, Mailosaur, Slack and Cognito emulators and shows every SMS, WhatsApp message, email, push and chat message on phone, mail and chat screens, with a JSON API for tests. \`emulates-fleet serve --dashboard\` already serves it; install it separately only to run it on its own. This is tooling, not a vendor emulator.`,
    )
    continue
  }
  const parity = manifest.emulates?.parity
  if (
    manifest.emulates?.layer !== "service" ||
    typeof parity !== "string" ||
    parity.trim() === "" ||
    parity.length > 80
  ) {
    console.error(
      `::error::${pkg.relDir}/package.json: a published service needs emulates.parity, a short statement of the vendor surface it keeps in step`,
    )
    process.exit(1)
  }
  const description = (manifest.description ?? "").replace(/\s+/g, " ").trim()
  serviceLines.push(
    `- [${pkg.name.replace(/^@crvouga\/emulates-(?:service-)?/, "emulates/")}](${RAW}/${pkg.relDir}/README.md): ${description} Parity: ${parity}.`,
  )
  for (const extra of ["DISCOVERY.md", "SUPPORT.md", "COMPATIBILITY.md"]) {
    if (existsSync(join(pkg.dir, extra))) {
      serviceLines.push(
        `- [${pkg.name.replace(/^@crvouga\/emulates-(?:service-)?/, "emulates/")} ${extra}](${RAW}/${pkg.relDir}/${extra}): coverage matrix`,
      )
    }
  }
}

const body = [
  "# emulates",
  "",
  `> ${DEFINITION} Import each HTTP emulator from \`emulates/<name>\` and call \`createRuntime().fetch(request)\`. Use Node 22+ or Bun 1.2+ for local tests. Each emulator's page is \`${IDENTITY.docs}/services/<name>\` (markdown: \`/services/<name>.md\`).`,
  "",
  "## Quick start: one emulator in a test",
  "",
  "Install the emulator next to the vendor SDK the application already uses, hand the SDK the emulator's `fetch`, and run the test. No server, no port, no vendor account:",
  "",
  "```sh",
  `npm install -D ${FIRST_TEST.packages.join(" ")}`,
  "```",
  "",
  "```ts",
  FIRST_TEST.code,
  "```",
  "",
  `Run it with \`${FIRST_TEST.run}\`. Every HTTP emulator works the same way; its package README shows the SDK option to set.`,
  "",
  "## Several emulators: run a fleet",
  "",
  `${FLEET.intro} Use Node 22 or newer.`,
  "",
  "1. Install emulates in your application.",
  "",
  "   ```sh",
  `   npm install -D ${FLEET.packages.join(" ")}`,
  "   ```",
  "",
  `2. Write \`${FLEET.configFile}\` next to \`package.json\`. Use the service name as the key (\`stripe\` loads \`emulates/stripe\`); \`"port": 0\` picks a free port:`,
  "",
  "   ```json",
  ...FLEET.config.split("\n").map((line) => `   ${line}`),
  "   ```",
  "",
  "3. Start it. One process runs every emulator, the controller and the dashboard:",
  "",
  "   ```sh",
  ...FLEET.serve.split("\n").map((line) => `   ${line}`),
  "   ```",
  "",
  "4. Point each SDK's base URL at `services.<name>.url` from `ready.json` (the same JSON is printed by `--ready-json`); `adminBase` and `dashboard` are in it too. Any synthetic key works. Each package README shows the SDK option to set.",
  "5. Open the dashboard: the **Emulators** tab is every emulator's admin UI, the **Notifications** tab is every SMS, WhatsApp message, email, push and chat message the app sent. Tests read the same messages from `GET <dashboard>/api/notifications` and `GET <dashboard>/api/wait?to=<recipient>`.",
  "",
  "The controller applies one operation to every emulator:",
  "",
  "```sh",
  FLEET.control,
  "```",
  "",
  `- [emulates integration skill](${RAW}/.agents/commands/emulates.md): configure SDKs, parallel workers, ephemeral demos, or the hosted fleet.`,
  `- [Getting started](${RAW}/docs/GETTING_STARTED.md): run one emulator in a test, serve it on a port, or mount it in your app.`,
  `- [Fleets](${RAW}/${FLEET.guide}): the dashboard, ports, resets and parallel workers.`,
  ...GUIDE_CHILDREN.FLEETS.map((name) => {
    const path = `docs/fleets/${name}.md`
    const page = guideInfo({ file: name, markdown: readFileSync(join(root, path), "utf8") })
    return `- [${page.title}](${RAW}/${path}): ${page.summary}`
  }),
  `- [Notifications](${RAW}/docs/NOTIFICATIONS.md): the devices, the JSON API and the test client.`,
  ...toolingLines,
  "",
  `## ${FREE_INFRA.title}`,
  "",
  FREE_INFRA.body,
  "",
  agentContract(),
  "",
  `- [Free infra](${RAW}/${FREE_INFRA.guide}): one SDK example per service, the inbox, CI, the limits, and the same contract.`,
  "",
  "## Other ways to run an emulator",
  "",
  "For a local port, run `npx emulates-<service> serve` or import `createServer` from the service’s `./server` entry. For in-process tests, pass the emulator’s Fetch handler to your SDK.",
  "",
  "Check readiness at `GET /__admin/health`, inspect state at `GET /__admin/state`, and open `/__admin/ui` for the dashboard. Use `x-emulates-namespace` to isolate workers. Set `adminPrefix`, `--admin-prefix`, or `EMULATES_ADMIN_PREFIX` to move all internal routes together, including `/__admin/ns/<name>/…`.",
  "",
  "Each service declares its own parity: a short statement of the vendor surface it keeps in step. Read that statement, and the package README, before you depend on an emulator.",
  "",
  "## Admin controls",
  "",
  "Every HTTP emulator takes the same controls, and each means the same thing at boot (`createRuntime({ adminControls })`, `serve --admin-controls`), over `/__admin`, and in a request header: isolate state by key (`x-emulates-namespace`), reset to boot (`POST /__admin/reset`), snapshot and restore (`POST /__admin/snapshots`), move the clock (`POST /__admin/clock`, `x-emulates-time`), inject faults (`POST /__admin/faults`, `x-emulates-fault`), and add latency or timeouts (`PUT /__admin/latency`, `x-emulates-delay`, `x-emulates-timeout`). The same seed and the same requests give the same bytes. `GET /__admin` on a running emulator lists every route and header.",
  "",
  `- [Admin controls](${RAW}/docs/ADMIN_CONTROLS.md): where each control is, and the three ways to set one.`,
  ...GUIDE_CHILDREN.ADMIN_CONTROLS.map((name) => {
    const path = `${ADMIN_CONTROLS.pages}/${name}.md`
    const page = guideInfo({ file: name, markdown: readFileSync(join(root, path), "utf8") })
    return `- [${page.title}](${RAW}/${path}): ${page.summary}`
  }),
  "",
  "## Reporting issues and requesting services",
  "",
  `Do not work around an emulator in your own project: file a GitHub issue on ${REPO} and your fix lands in the next release. Search first (\`gh issue list --repo ${REPO} --state all --search "<service> <operation>"\`), redact every key and all personal data, fill in the kind's template, and run \`gh issue create --repo ${REPO} --title "<title>" --label agent-reported,<kind> --body-file issue.md\`. Feature and service requests are specifications: list the operations you call and number the behaviors you need as Given / When / Then; each becomes an acceptance test.`,
  "",
  `- [Filing guide](${RAW}/docs/REPORTING_ISSUES.md): when to file, redaction rules, reproduction and behavior formats, and what happens after.`,
  `- [Parity mismatch](${RAW}/.github/ISSUE_TEMPLATE/parity.md): title \`[<service>] parity: <what diverges>\`. The emulator and its oracle (vendor sandbox or real engine) answer the same requests differently.`,
  `- [Missing feature](${RAW}/.github/ISSUE_TEMPLATE/feature.md): title \`[<service>] feature: <what is missing>\`. An emulator lacks an operation, parameter, event, behavior or test control you use.`,
  `- [Bug](${RAW}/.github/ISSUE_TEMPLATE/bug.md): title \`[<service>] bug: <what breaks>\`. An emulator crashes, leaks state, contradicts its README, or does not build.`,
  `- [New service](${RAW}/.github/ISSUE_TEMPLATE/new-service.md): title \`[new-service] <Vendor>: <API surface>\`. No package emulates a vendor you depend on; describe the surface, auth, state, behaviors, webhooks and test controls you need.`,
  "",
  "## Services",
  "",
  ...serviceLines,
  "",
].join("\n")

if (process.argv.includes("--check")) {
  const current = existsSync(OUT) ? readFileSync(OUT, "utf8") : ""
  if (current !== body) {
    console.error("::error::llms.txt is stale — run: bun run llms:sync")
    process.exit(1)
  }
  console.log(`llms.txt: OK (${pkgs.length} packages)`)
} else {
  writeFileSync(OUT, body)
  console.log(`llms.txt: wrote ${pkgs.length} packages`)
}
