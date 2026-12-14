/** Verify the exact tarball that will go to npm in an isolated consumer project. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { $ } from "bun"
import type { EndpointManifest } from "../../packages/adapters/node/src/fleet-manifest.js"
import { discoverPackages, root } from "./lib.ts"

/**
 * The vendor SDKs (and their typings) that README examples import. Examples show an application
 * calling the vendor through its own SDK, so the consumer project needs the SDK to type-check
 * them. Pinned to the version each example was run against; add an entry when a README starts
 * importing a new package.
 */
const README_SDKS: Record<string, string> = {
  "@ai-sdk/openai": "4.0.83",
  "@aws-sdk/client-acm": "3.1132.0",
  "@aws-sdk/client-api-gateway": "3.1132.0",
  "@aws-sdk/client-bedrock-runtime": "3.1132.0",
  "@aws-sdk/client-cloudcontrol": "3.1132.0",
  "@aws-sdk/client-cloudformation": "3.1132.0",
  "@aws-sdk/client-cloudwatch": "3.1132.0",
  "@aws-sdk/client-cloudwatch-logs": "3.1132.0",
  "@aws-sdk/client-cognito-identity-provider": "3.1132.0",
  "@aws-sdk/client-config-service": "3.1132.0",
  "@aws-sdk/client-dynamodb": "3.1132.0",
  "@aws-sdk/client-dynamodb-streams": "3.1132.0",
  "@aws-sdk/client-ec2": "3.1132.0",
  "@aws-sdk/client-ecs": "3.1132.0",
  "@aws-sdk/client-eventbridge": "3.1132.0",
  "@aws-sdk/client-firehose": "3.1132.0",
  "@aws-sdk/client-iam": "3.1132.0",
  "@aws-sdk/client-iot-data-plane": "3.1132.0",
  "@aws-sdk/client-kinesis": "3.1132.0",
  "@aws-sdk/client-kms": "3.1132.0",
  "@aws-sdk/client-lambda": "3.1132.0",
  "@aws-sdk/client-mediaconvert": "3.1132.0",
  "@aws-sdk/client-opensearch": "3.1132.0",
  "@aws-sdk/client-polly": "3.1132.0",
  "@aws-sdk/client-redshift": "3.1132.0",
  "@aws-sdk/client-resource-groups": "3.1132.0",
  "@aws-sdk/client-resource-groups-tagging-api": "3.1132.0",
  "@aws-sdk/client-route-53": "3.1132.0",
  "@aws-sdk/client-route53resolver": "3.1132.0",
  "@aws-sdk/client-s3": "3.1132.0",
  "@aws-sdk/client-s3-control": "3.1132.0",
  "@aws-sdk/client-scheduler": "3.1132.0",
  "@aws-sdk/client-secrets-manager": "3.1132.0",
  "@aws-sdk/client-ses": "3.1132.0",
  "@aws-sdk/client-sfn": "3.1132.0",
  "@aws-sdk/client-sns": "3.1132.0",
  "@aws-sdk/client-sqs": "3.1132.0",
  "@aws-sdk/client-ssm": "3.1132.0",
  "@aws-sdk/client-sts": "3.1132.0",
  "@aws-sdk/client-support": "3.1132.0",
  "@aws-sdk/client-swf": "3.1132.0",
  "@aws-sdk/client-textract": "3.1132.0",
  "@aws-sdk/client-transcribe-streaming": "3.1132.0",
  "@aws-sdk/lib-dynamodb": "3.1132.0",
  "@customerio/cdp-analytics-node": "0.5.6",
  "@docker/node-sdk": "0.0.17",
  "@easypost/api": "8.9.0",
  "@elevenlabs/elevenlabs-js": "2.71.0",
  "@getbrevo/brevo": "6.0.3",
  "@googleapis/calendar": "9.8.0",
  "@googlemaps/addressvalidation": "4.0.1",
  "@googlemaps/google-maps-services-js": "3.4.2",
  "@infisical/sdk": "3.0.91",
  "@linear/sdk": "97.1.0",
  "@llamaindex/llama-cloud": "2.18.0",
  "@makeplane/plane-node-sdk": "0.3.1",
  "@medplum/core": "5.1.37",
  "@medplum/fhirtypes": "5.1.37",
  "@microsoft/microsoft-graph-client": "3.0.7",
  "@notionhq/client": "2.2.15",
  "@octokit/rest": "22.0.1",
  "@okta/okta-sdk-nodejs": "8.2.0",
  "@opentelemetry/api-logs": "0.201.1",
  "@opentelemetry/exporter-logs-otlp-http": "0.201.1",
  "@opentelemetry/exporter-trace-otlp-http": "0.201.1",
  "@opentelemetry/resources": "2.0.1",
  "@opentelemetry/sdk-logs": "0.201.1",
  "@opentelemetry/sdk-trace-base": "2.0.1",
  "@paddle/paddle-node-sdk": "3.10.0",
  "@payloadcms/sdk": "3.90.2",
  "@playwright/test": "1.65.0",
  "@sentry/node": "11.4.0",
  "@shopify/admin-api-client": "2.0.1",
  "@slack/web-api": "7.9.3",
  "@slack/webhook": "8.0.2",
  "@smithy/node-http-handler": "4.12.1",
  "@tavily/core": "0.7.14",
  "@tryvital/vital-node": "3.1.511",
  "@types/pg": "8.23.1",
  "@types/ssh2": "1.15.6",
  "@vercel/blob": "2.8.0",
  "@vercel/sdk": "1.28.43",
  "@workos-inc/node": "9.3.1",
  ai: "7.0.127",
  "customerio-node": "5.2.0",
  "firebase-admin": "13.5.0",
  "google-auth-library": "11.1.0",
  "graphql-request": "7.2.0",
  "intercom-client": "7.0.3",
  ioredis: "5.11.1",
  jose: "6.1.3",
  killbill: "0.24.0",
  "klaviyo-api": "23.0.0",
  "livekit-server-sdk": "2.19.1",
  mailosaur: "11.1.0",
  mqtt: "5.16.0",
  oauth4webapi: "3.8.8",
  openai: "7.27.0",
  "openid-client": "6.8.8",
  pg: "8.23.0",
  "posthog-node": "5.52.2",
  resend: "4.8.0",
  ssh2: "1.17.0",
  stripe: "16.12.0",
  svix: "2.8.0",
  twilio: "5.13.1",
  "unsplash-js": "8.0.1",
}

const SMOKE_VERSION = "0.0.0-smoke"
const keep = process.argv.includes("--keep")

// Hard limits. A check that cannot finish in time fails loudly; it never hangs a CI job.
const TOTAL_BUDGET_MS = 12 * 60_000
const SERVE_READY_MS = 45_000

/** Resolve after `ms`, for racing an unbounded wait. */
const after = (ms: number) =>
  new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms))

const started = Date.now()
const watchdog = setTimeout(() => {
  console.error(
    `::error::consumer-smoke: exceeded its ${TOTAL_BUDGET_MS}ms budget — failing instead of hanging`,
  )
  process.exit(1)
}, TOTAL_BUDGET_MS)
watchdog.unref()

type Manifest = {
  name: string
  exports?: Record<string, unknown>
  version?: string
  bin?: string | Record<string, string>
  emulates?: { layer?: string }
}

const pkgs = [{ name: "emulates" }]
const work = mkdtempSync(join(tmpdir(), "emulates-consumer-"))
const app = join(work, "app")
let exitCode = 0
try {
  if (!process.argv.includes("--built"))
    await $`bun scripts/release/distribution.ts ${SMOKE_VERSION}`.cwd(root)
  const dir = join(root, "dist", "package")
  const metadata = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
  const file = (
    await $`npm pack --silent --pack-destination ${join(root, "dist")}`.cwd(dir).quiet()
  )
    .text()
    .trim()
  if (file !== "emulates-" + metadata.version + ".tgz")
    throw Error("Unexpected npm tarball: " + file)
  const overrides = { emulates: "file:" + join(root, "dist", file) }
  const devDependencies: Record<string, string> = {
    typescript: "5.9.3",
    "@types/node": "22.20.1",
    "@types/bun": "1.4.0",
    ...README_SDKS,
  }
  // An entry point that imports a peer (e.g. `@crvouga/emulates-ui/react` → `@heroui/react`)
  // only works in a project that installs it, so install every declared peer, as its user would.
  const peers = metadata.peerDependencies
  if (Object.keys(peers).length > 0)
    console.log(`consumer-smoke: peer dependencies ${JSON.stringify(peers)}`)
  await $`mkdir -p ${app}`
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify(
      {
        name: "emulates-consumer-smoke",
        private: true,
        type: "module",
        dependencies: { ...peers, ...overrides },
        devDependencies,
        overrides,
      },
      null,
      2,
    ),
  )
  console.log(`consumer-smoke: npm install emulates into ${app}`)
  await $`npm install --no-audit --no-fund --loglevel=error`.cwd(app)

  const specifiers: string[] = []
  const bins: { pkg: string; bin: string }[] = []
  for (const pkg of pkgs) {
    const manifest = JSON.parse(
      readFileSync(join(app, "node_modules", pkg.name, "package.json"), "utf8"),
    ) as Manifest
    for (const subpath of Object.keys(manifest.exports ?? { ".": null })) {
      if (subpath.includes("*") || subpath.endsWith("/package.json")) continue
      if (subpath.endsWith(".css")) {
        const entry = manifest.exports?.[subpath]
        const target =
          typeof entry === "object" && entry !== null && "default" in entry ? entry.default : entry
        if (typeof target !== "string" || !target.startsWith("./"))
          throw new Error(`${pkg.name}: invalid stylesheet export ${subpath}`)
        const stylesheet = join(app, "node_modules", pkg.name, target)
        if (!existsSync(stylesheet) || !readFileSync(stylesheet, "utf8").trim())
          throw new Error(`${pkg.name}: missing or empty stylesheet ${subpath}`)
        continue
      }
      specifiers.push(subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`)
    }
    const binNames =
      typeof manifest.bin === "string"
        ? [pkg.name.split("/").pop() as string]
        : Object.keys(manifest.bin ?? {})
    for (const bin of binNames) bins.push({ pkg: pkg.name, bin })
  }

  const importAll = specifiers
    .map((s, i) => `import * as m${i} from ${JSON.stringify(s)}`)
    .join("\n")
  const touch = specifiers.map((_, i) => `m${i}`).join(", ")
  writeFileSync(
    join(app, "smoke.mjs"),
    `${importAll}\nconst mods = [${touch}]\nfor (const m of mods) if (Object.keys(m).length === 0) throw new Error("empty module")\nconsole.log("imported " + mods.length + " entry points")\n`,
  )
  writeFileSync(join(app, "smoke.ts"), `${importAll}\nexport const all = [${touch}]\n`)

  await $`node --input-type=module -e ${`
    import assert from "node:assert/strict"
    import {services,loadService} from "emulates"
    assert(services.includes("stripe"))
    assert.equal(await loadService("stripe"),await import("emulates/stripe"))
    await assert.rejects(loadService("__proto__"), RangeError)
    await assert.rejects(loadService("../runtime"), RangeError)
  `}`.cwd(app)
  // Each README example becomes its own module, read from the installed tarball.
  mkdirSync(join(app, "examples"))
  let examples = 0
  for (const pkg of discoverPackages().filter((p) => p.isPublic)) {
    const readme = join(
      app,
      "node_modules",
      "emulates",
      pkg.name.replace(/^@crvouga\/emulates-(?:service-)?/, ""),
      "README.md",
    )
    if (!existsSync(readme)) continue
    const blocks = [
      ...readFileSync(readme, "utf8").matchAll(/^```(?:ts|typescript)\n([\s\S]*?)^```$/gm),
    ]
    blocks.forEach((block, i) => {
      const file = `${pkg.name.replace("@crvouga/", "")}.readme.${i + 1}.ts`
      writeFileSync(join(app, "examples", file), `${block[1]}\nexport {}\n`)
      examples++
    })
  }
  writeFileSync(
    join(app, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        types: ["node", "bun"],
        lib: ["ES2022", "DOM"],
      },
      include: ["smoke.ts"],
    }),
  )

  console.log(`consumer-smoke: node import of ${specifiers.length} entry points`)
  await $`node smoke.mjs`.cwd(app)
  console.log(`consumer-smoke: tsc (nodenext) over entry points + ${examples} README examples`)
  // skipLibCheck is off so our shipped .d.ts are checked; third-party typings
  // (bun-types vs @types/node skew) are not ours to gate on.
  // Isolate vendor SDKs from one another to bound the typechecker's memory.
  const files = readdirSync(join(app, "examples")).sort()
  const groups = [["smoke.ts"]]
  for (let i = 0; i < files.length; i += 35)
    groups.push(files.slice(i, i + 35).map((file) => "examples/" + file))
  for (const include of groups) {
    writeFileSync(
      join(app, "batch.json"),
      JSON.stringify({
        extends: "./tsconfig.json",
        include,
        compilerOptions: { skipLibCheck: include[0] !== "smoke.ts" },
      }),
    )
    const tsc = await $`node node_modules/typescript/bin/tsc -p batch.json`
      .cwd(app)
      .quiet()
      .nothrow()
    const issues = tsc.stdout
      .toString()
      .split("\n")
      .filter((line) => /^(smoke\.ts|examples\/|node_modules\/emulates\/|error TS)/.test(line))
    if (issues.length || (tsc.exitCode !== 0 && !tsc.stdout.toString().includes("error TS"))) {
      console.error(issues.join("\n"), tsc.stderr.toString())
      throw Error("Type check failed in " + include[0])
    }
  }
  for (const { pkg, bin } of bins) {
    console.log(`consumer-smoke: ${bin} --help (${pkg})`)
    await $`node ${"node_modules/.bin/" + bin} --help`.cwd(app).quiet()
  }
  await $`node node_modules/.bin/emulates catalog --services stripe,postgres --out catalog.mjs`.cwd(
    app,
  )
  await $`node catalog.mjs`.cwd(app)
  await serveConfigSmoke(
    app,
    metadata.services.filter((id: string) => metadata.exports["./" + id + "/server"]),
  )
  console.log(`consumer-smoke: OK (${pkgs.length} packages)`)
} catch (error) {
  console.error(
    `::error::consumer-smoke failed: ${error instanceof Error ? error.message : String(error)}`,
  )
  exitCode = 1
} finally {
  if (keep) console.log(`consumer-smoke: kept ${work}`)
  else rmSync(work, { recursive: true, force: true })
}

clearTimeout(watchdog)
console.log(`consumer-smoke: finished in ${Math.round((Date.now() - started) / 1000)}s`)
// Exit explicitly: a socket or child left behind must not keep the process (and the CI
// step) alive after the work is done.
process.exit(exitCode)

/** `serve --config`: one CLI boots every installed service, publishing protocol-aware discovery and answering health. */
async function serveConfigSmoke(app: string, services: string[]): Promise<void> {
  if (!services.length) throw Error("No exported servers")
  const launcher = "emulates"
  const entry = "fleet/dist/cli.js"
  writeFileSync(
    join(app, "emulates.json"),
    JSON.stringify({
      log: "off",
      services: Object.fromEntries(services.map((s) => [s, { port: 0 }])),
    }),
  )
  console.log(`consumer-smoke: ${services[0]} serve --config (${services.join(", ")})`)
  const proc = Bun.spawn(
    [
      "node",
      join(app, "node_modules", launcher, entry),
      "serve",
      "--config",
      "emulates.json",
      "--ready-json",
    ],
    { cwd: app, stdout: "pipe", stderr: "pipe", stdin: "ignore" },
  )
  const reader = proc.stdout.getReader()
  try {
    let manifest: EndpointManifest | undefined
    const decoder = new TextDecoder()
    let buffered = ""
    const deadline = Date.now() + SERVE_READY_MS
    while (!manifest) {
      // Race the read: a server that never prints must not hang the suite.
      const next = await Promise.race([reader.read(), after(Math.max(0, deadline - Date.now()))])
      if (next === "timeout") {
        throw new Error(
          `serve --config: no complete ready manifest within ${SERVE_READY_MS}ms\n${buffered}`,
        )
      }
      if (next.done) {
        const stderr = await Promise.race([new Response(proc.stderr).text(), after(2_000)])
        throw new Error(
          `serve --config exited early:\n${buffered}\n${stderr === "timeout" ? "" : stderr}`,
        )
      }
      buffered += decoder.decode(next.value)
      const newline = buffered.indexOf("\n")
      if (newline >= 0) manifest = JSON.parse(buffered.slice(0, newline)) as EndpointManifest
    }
    if (manifest.version !== 1 || manifest.state !== "ready" || manifest.pid !== proc.pid)
      throw new Error("invalid ready identity")
    if (Object.keys(manifest.services).sort().join(",") !== [...services].sort().join(","))
      throw new Error("incomplete fleet manifest")
    const health = await fetch(manifest.healthUrl, { signal: AbortSignal.timeout(10_000) })
    if (!health.ok) throw new Error(`aggregate health answered ${health.status}`)
    const state = (await health.json()) as {
      services: Record<string, { processReady: boolean; protocolReady: boolean }>
    }
    for (const [service, endpoint] of Object.entries(manifest.services)) {
      if (!state.services[service]?.processReady || !state.services[service]?.protocolReady)
        throw new Error(`${service} is not ready`)
      if (endpoint.protocol === "http") {
        const response = await fetch(endpoint.healthUrl, { signal: AbortSignal.timeout(10_000) })
        const body = (await response.json()) as { status?: string; service?: string }
        if (response.status !== 200 || body.service !== service)
          throw new Error(
            `${service} /__admin/health answered ${response.status} ${JSON.stringify(body)}`,
          )
      }
    }
    writeFileSync(join(app, "ready-smoke.json"), JSON.stringify(manifest))
    writeFileSync(
      join(app, "fleet-protocols.mjs"),
      `
import { readFileSync } from "node:fs"
import { strict as assert } from "node:assert"
import { Client } from "pg"
import Redis from "ioredis"
const manifest = JSON.parse(readFileSync("ready-smoke.json", "utf8"))
for (const endpoint of Object.values(manifest.services)) {
  if (endpoint.protocol === "postgres") {
    const client = new Client({ connectionString: endpoint.url })
    await client.connect()
    try { assert.deepEqual((await client.query("SELECT 7 AS value")).rows, [{ value: 7 }]) }
    finally { await client.end() }
  } else if (endpoint.protocol === "redis") {
    const client = new Redis(endpoint.url, { retryStrategy: () => null })
    try { assert.equal(await client.ping(), "PONG") }
    finally { await client.quit() }
  }
}
console.log("consumer-smoke: official pg and ioredis clients connected to published protocol endpoints")
`,
    )
    await $`node fleet-protocols.mjs`.cwd(app)
  } finally {
    await reader.cancel().catch(() => undefined)
    proc.kill()
    if ((await Promise.race([proc.exited, after(5_000)])) === "timeout") {
      proc.kill("SIGKILL")
      await Promise.race([proc.exited, after(5_000)])
    }
  }
}
