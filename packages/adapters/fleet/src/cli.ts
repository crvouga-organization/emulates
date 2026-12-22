#!/usr/bin/env node
import type { EventEmitter } from "node:events"
import { writeFileSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import {
  createInstalledServiceLoader,
  type EmulatesConfig,
  fleetCommands,
  isDeclaration,
  localFleetConfig,
  parseDeclaration,
  resolveServeTls,
  runCli,
} from "@crvouga/emulates-adapter-node"
import { parse as parseYaml } from "yaml"
import { fleetCatalog } from "./catalog.js"
import { DASHBOARD_PORT } from "./dashboard.js"
import { runFleetParity } from "./parity.js"
import { startFleet } from "./start.js"

const projectRoot = process.cwd()

/** A configuration file as data: YAML or JSON (YAML is a superset, so one parser reads both). */
const readDocument = async (path: string): Promise<unknown> =>
  parseYaml(await readFile(path, "utf8"))

/**
 * The fleet to run locally. `emulates.yaml` (a multi-fleet declaration) and a plain local
 * fleet configuration are both accepted.
 */
async function localConfig(path: string, fleet: unknown): Promise<EmulatesConfig> {
  const document = await readDocument(path)
  if (!isDeclaration(document)) {
    if (fleet !== undefined) throw new Error("--fleet applies to a emulates.yaml declaration")
    return document as EmulatesConfig
  }
  return localFleetConfig(parseDeclaration(document), typeof fleet === "string" ? fleet : undefined)
}

const load = (name: string) => createInstalledServiceLoader({ projectRoot, services: [name] })(name)
async function main() {
  const args = process.argv.slice(2)
  if (args[0] === "create" || args[0] === "start") {
    const hosted = args.includes("--hosted")
    const positional = args.slice(1).filter((a) => a !== "--hosted")
    if (
      (args[0] === "create" && (positional.length !== 1 || positional[0] !== "postgres")) ||
      (args[0] === "start" && positional.length)
    )
      throw Error("Usage: emulates create postgres [--hosted] or emulates start [--hosted]")
    const directory = ".emulates"
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const ignore = `${directory}/.gitignore`
    try {
      await writeFile(ignore, "*\n", { mode: 0o600, flag: "wx" })
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        !(await readFile(ignore, "utf8")).split("\n").includes("*")
      )
        throw Error("Protect .emulates with an internal .gitignore containing *")
    }
    if (hosted) {
      const response = await fetch("https://fleet.emulates.dev/v1/fleets", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      })
      if (!response.ok) throw Error(`Hosted fleet unavailable (HTTP ${response.status})`)
      const data = (await response.json()) as { databaseUrl?: string }
      if (!data.databaseUrl) throw Error("Hosted PostgreSQL is disabled")
      const file = `${directory}/hosted-${crypto.randomUUID()}.json`
      await writeFile(file, JSON.stringify(data), { flag: "wx", mode: 0o600 })
      console.log(`Private hosted URLs and owner credentials saved in ${file}`)
      return 0
    }
    const file = "emulates.local.json"
    if (args[0] === "create") {
      await writeFile(
        file,
        `${JSON.stringify({ services: { postgres: { protocol: "postgres", port: 0 } } }, null, 2)}\n`,
        { flag: "wx" },
      )
      console.log("Created emulates.local.json. Run emulates start.")
      return 0
    }
    const connections = `${directory}/connections-${process.pid}.json`
    console.log(`Local connection details will be written to ${connections}`)
    args.splice(0, args.length, "serve", "--config", file, "--connections-file", connections)
  }
  return runCli(
    {
      bin: "emulates-fleet",
      description: "Run and manage installed emulates emulators",
      commands: {
        ...fleetCommands(load),
        catalog: {
          summary: "Write a module of the installed emulators, each loaded on first use",
          options: {
            out: { type: "string", description: "Module to write (default: standard output)" },
            services: { type: "string", description: "Comma-separated names (default: all)" },
            "project-root": { type: "string", description: "Consumer package root (default: cwd)" },
          },
          async run(values) {
            const module = fleetCatalog({
              projectRoot:
                typeof values["project-root"] === "string" ? values["project-root"] : projectRoot,
              ...(typeof values.services === "string"
                ? { services: values.services.split(",").map((name) => name.trim()) }
                : {}),
            })
            if (typeof values.out === "string") await writeFile(values.out, module)
            else process.stdout.write(module)
            return 0
          },
        },
        parity: {
          summary: "Compare an installed emulator against its live sandbox",
          options: {
            config: {
              type: "string",
              description: "Fleet configuration in YAML or JSON (required)",
            },
            fleet: { type: "string", description: "Which fleet of a declaration to compare" },
            service: {
              type: "string",
              description: "Service entry in the configuration (required)",
            },
            seed: { type: "string", description: "Replay a fast-check seed" },
            out: { type: "string", description: "JSON report path (default: report.json)" },
            "project-root": { type: "string", description: "Consumer package root (default: cwd)" },
            "safe-only": {
              type: "boolean",
              description: "Only run safe live operations (default)",
            },
            "include-unsafe": {
              type: "boolean",
              description: "Enable service-approved unsafe operations",
            },
          },
          async run(values) {
            if (typeof values.config !== "string") throw new Error("--config required")
            return runFleetParity(
              values,
              await localConfig(values.config, values.fleet),
              typeof values["project-root"] === "string" ? values["project-root"] : projectRoot,
            )
          },
        },
        serve: {
          summary: "Start a fleet locally from emulates.yaml or a fleet configuration",
          options: {
            config: {
              type: "string",
              description: "emulates.yaml, or a fleet configuration in YAML or JSON (required)",
            },
            fleet: {
              type: "string",
              description: "Which fleet of emulates.yaml to run, when it declares several",
            },
            "project-root": { type: "string", description: "Consumer package root (default: cwd)" },
            "ready-json": { type: "boolean", description: "Print public readiness JSON" },
            "ready-file": { type: "string", description: "Atomic public readiness file" },
            "connections-file": { type: "string", description: "Private connection file (0600)" },
            dashboard: {
              type: "boolean",
              description:
                "Also serve the dashboard: every emulator's admin UI and the notifications UI on one page",
            },
            "dashboard-port": {
              type: "string",
              description: `Dashboard port (default ${DASHBOARD_PORT}; 0 picks a free one). Implies --dashboard`,
            },
            tls: {
              type: "boolean",
              description:
                "Serve every HTTP service in the fleet over HTTPS with one shared local CA",
            },
            "tls-cert": {
              type: "string",
              value: "<pem file>",
              description: "PEM certificate for HTTPS (implies --tls; requires --tls-key)",
            },
            "tls-key": {
              type: "string",
              value: "<pem file>",
              description: "PEM private key for HTTPS (implies --tls; requires --tls-cert)",
            },
            "tls-ca": {
              type: "string",
              value: "<pem file>",
              description: "PEM CA certificate to advertise alongside --tls-cert / --tls-key",
            },
            "tls-ca-out": {
              type: "string",
              value: "<file>",
              description:
                "Write the shared PEM CA certificate here (use with NODE_EXTRA_CA_CERTS or browser trust)",
            },
          },
          async run(values) {
            if (typeof values.config !== "string") throw new Error("--config required")
            const config = await localConfig(values.config, values.fleet)
            if (!config.adminKey && process.env.EMULATES_ADMIN_KEY)
              config.adminKey = process.env.EMULATES_ADMIN_KEY
            const dashboardPort =
              values["dashboard-port"] === undefined ? undefined : Number(values["dashboard-port"])
            if (
              dashboardPort !== undefined &&
              (!Number.isInteger(dashboardPort) || dashboardPort < 0 || dashboardPort > 65535)
            )
              throw new Error("--dashboard-port: expected 0-65535")
            // Flags win over the file: the port alone turns the dashboard on.
            if (values.dashboard || dashboardPort !== undefined)
              config.dashboard = {
                ...(typeof config.dashboard === "object" ? config.dashboard : {}),
                ...(dashboardPort !== undefined ? { port: dashboardPort } : {}),
              }
            const tls = await resolveServeTls(values)
            const tlsCaOut =
              typeof values["tls-ca-out"] === "string" ? values["tls-ca-out"] : undefined
            const fleet = await startFleet(config, {
              load: createInstalledServiceLoader({
                projectRoot:
                  typeof values["project-root"] === "string" ? values["project-root"] : projectRoot,
                services: Object.entries(config.services).map(
                  ([name, entry]) => entry.target ?? name,
                ),
              }),
              ...(tls !== undefined ? { tls } : {}),
              ...(typeof values["ready-file"] === "string"
                ? { readyFile: values["ready-file"] }
                : {}),
              ...(typeof values["connections-file"] === "string"
                ? { connectionsFile: values["connections-file"] }
                : {}),
              onReady(manifest) {
                if (tlsCaOut && manifest.tls?.ca) writeFileSync(tlsCaOut, manifest.tls.ca, "utf8")
                if (values["ready-json"]) console.log(JSON.stringify(manifest))
                else {
                  console.log(`fleet ready: ${manifest.adminBase}`)
                  if (manifest.dashboard) console.log(`dashboard:   ${manifest.dashboard}`)
                  if (tlsCaOut && manifest.tls?.ca) console.log(`tls ca:      ${tlsCaOut}`)
                }
              },
            })
            return await new Promise<number>((resolve, reject) => {
              const stop = () => {
                ;(process as EventEmitter).removeListener("SIGINT", stop)
                ;(process as EventEmitter).removeListener("SIGTERM", stop)
                void fleet.close().then(() => resolve(0), reject)
              }
              process.once("SIGINT", stop)
              process.once("SIGTERM", stop)
            })
          },
        },
      },
    },
    args,
  )
}
// A mistake in a file, a flag or the environment is a message and exit code 1, not a stack trace.
process.exitCode = await main().catch((error: unknown) => {
  console.error(`emulates-fleet: ${error instanceof Error ? error.message : String(error)}`)
  return 1
})
