import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

export async function startRelay(port) {
  const group = process.env.RELAY_CGROUP
  const exe = fileURLToPath(new URL("./target/release/mockingbird-tcp", import.meta.url))
  const child = spawn(
    group ? "/bin/sh" : exe,
    group ? ["-ec", 'echo $$ > "$1/cgroup.procs"; exec "$2"', "relay", group, exe] : [],
    {
      env: {
        CREDENTIALS_DIRECTORY: process.env.LOCAL_GATEWAY_DIR,
        LOCAL_UPSTREAM_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  )
  process.once("exit", () => child.kill())
  const ports = new Map()
  createInterface({ input: child.stdout }).on("line", (line) => {
    const [name, bound] = line.split(" ")
    ports.set(name, Number(bound))
  })
  async function listener(service) {
    for (let i = 0; i < 200 && child.exitCode === null; i++) {
      if (ports.has(service)) return ports.get(service)
      await sleep(50)
    }
    throw Error("Listener unavailable")
  }
  return { pid: child.pid, port: await listener("postgres"), listener, close: () => child.kill() }
}
