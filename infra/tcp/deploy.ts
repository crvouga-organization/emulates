import { type Api, host, listeners, reason, reconcile } from "./stack.js"

function client(base: string, secret: string, cf = false): Api {
  const token = process.env[secret]
  if (!token) throw Error(`Missing GitHub Actions secret ${secret}`)
  return async (path, method = "GET", body) => {
    const response = await fetch(base + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    if (!response.ok)
      throw Error(
        `${method} ${path.split("?")[0]} returned HTTP ${response.status}${reason(await response.text())}`,
      )
    if (response.status === 204) return
    const payload = await response.json()
    if (cf && !payload.success) throw Error("Cloudflare rejected DNS operation")
    return cf ? payload.result : payload
  }
}

// Probe each configured listener and validate the actual certificate on the new
// address, even when the runner's resolver still has the previous address.
async function probe(ip: string, { port, starttls }: (typeof listeners)[number]) {
  const process = Bun.spawn(
    [
      "timeout",
      "12",
      "openssl",
      "s_client",
      ...(starttls ? ["-starttls", starttls] : []),
      "-connect",
      `${ip}:${port}`,
      "-servername",
      host,
      "-verify_hostname",
      host,
      "-verify_return_error",
      "-brief",
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
  )
  if ((await process.exited) !== 0) throw Error("TLS validation failed")
}

const apply = process.argv.includes("--apply")
const lifecycle = (await Bun.file(new URL("./lifecycle.json", import.meta.url)).json()).state
if (lifecycle !== "present" && lifecycle !== "absent") throw Error("Invalid gateway lifecycle")
if (
  apply &&
  (process.env.GITHUB_REF !== "refs/heads/main" ||
    process.env.GITHUB_REPOSITORY !== "crvouga-organization/emulates" ||
    process.env.GITHUB_ACTIONS !== "true")
)
  throw Error("Apply is restricted to repository main CI")
const binary = Bun.file(new URL("./target/release/emulates-tcp", import.meta.url))
const sha = new Bun.CryptoHasher("sha256").update(await binary.bytes()).digest("hex")
const changes = await reconcile({
  sha,
  apply,
  lifecycle,
  ocean: client("https://api.digitalocean.com/v2", "DIGITALOCEAN_TOKEN"),
  cloudflare: client("https://api.cloudflare.com/client/v4", "CLOUDFLARE_API_TOKEN", true),
  sleep: (ms) => Bun.sleep(ms),
  async ready(ip) {
    const until = Date.now() + 12 * 60_000
    do {
      try {
        await Promise.all(listeners.map((listener) => probe(ip, listener)))
        return
      } catch {
        await Bun.sleep(10000)
      }
    } while (Date.now() < until)
    throw Error("Gateway did not present a valid TLS certificate")
  },
})
console.log(apply ? "Applied gateway configuration" : "Gateway plan", changes)
