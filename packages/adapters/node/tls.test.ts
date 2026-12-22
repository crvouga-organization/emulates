import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { X509Certificate } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { request as httpsRequest } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRuntime, type ServiceInstance } from "@crvouga/emulates-service"
import {
  createTlsAuthority,
  issueTlsCertificate,
  listen,
  resolveServeTls,
  type ServeTarget,
  serve,
  serveCommand,
  startFleet,
  validateFleetConfig,
} from "./src/index.js"

const httpsGet = (
  url: string,
  options: { ca?: string | undefined; rejectUnauthorized?: boolean } = {},
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: "GET",
        ...(options.ca !== undefined ? { ca: options.ca } : {}),
        ...(options.rejectUnauthorized !== undefined
          ? { rejectUnauthorized: options.rejectUnauthorized }
          : {}),
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        )
      },
    )
    req.on("error", reject)
    req.end()
  })

const echoTarget = (name: string): ServeTarget => ({
  name,
  defaultPort: 0,
  create: () =>
    createRuntime({
      name,
      create(): ServiceInstance {
        return {
          async reset() {},
          async fetch(request) {
            const url = new URL(request.url)
            return Response.json({
              service: name,
              requestUrl: request.url,
              checkoutUrl: `${url.origin}/c/pay/cs_test_1`,
              redirectUrl: `${url.origin}/oauth2/authorize`,
            })
          },
        }
      },
    }),
})

describe("TLS certificates and CA", () => {
  test("createTlsAuthority + issueTlsCertificate produces a valid CA-signed leaf for localhost and 127.0.0.1", () => {
    const authority = createTlsAuthority()
    const leaf = issueTlsCertificate(authority)
    const caCert = new X509Certificate(authority.cert)
    const leafCert = new X509Certificate(leaf.cert)

    expect(caCert.ca).toBe(true)
    expect(leafCert.ca).toBe(false)
    expect(leaf.ca).toBe(authority.cert)
    expect(leafCert.verify(caCert.publicKey)).toBe(true)
    expect(leafCert.checkIssued(caCert)).toBe(true)
    expect(leafCert.checkHost("localhost")).toBe("localhost")
    expect(leafCert.checkIP("127.0.0.1")).toBe("127.0.0.1")

    const validDays = (Date.parse(leafCert.validTo) - Date.parse(leafCert.validFrom)) / 86_400_000
    expect(validDays).toBeLessThanOrEqual(398)
  })

  test("issueTlsCertificate supports custom hosts including IPv6", () => {
    const authority = createTlsAuthority("custom test CA")
    const leaf = issueTlsCertificate(authority, ["api.local.test", "::1", "127.0.0.1"])
    const leafCert = new X509Certificate(leaf.cert)

    expect(leafCert.checkHost("api.local.test")).toBe("api.local.test")
    expect(leafCert.checkIP("::1")).toBe("::1")
    expect(leafCert.checkIP("127.0.0.1")).toBe("127.0.0.1")
  })
})

describe("listen() and serve() over HTTPS", () => {
  test("tls: true listens on https:, exposes ca, and passes https: request.url to the emulator", async () => {
    const server = await listen(
      {
        fetch: async (request) => {
          const url = new URL(request.url)
          return Response.json({
            requestUrl: request.url,
            origin: url.origin,
            checkoutUrl: `${url.origin}/c/pay/cs_123`,
          })
        },
      },
      { tls: true },
    )
    try {
      expect(server.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)
      expect(server.ca).toContain("-----BEGIN CERTIFICATE-----")
      expect(server.cert).toContain("-----BEGIN CERTIFICATE-----")

      // Trusted request using the exported CA succeeds for both 127.0.0.1 and localhost.
      const ipRes = await httpsGet(`${server.url}/v1/checkout/sessions`, { ca: server.ca })
      expect(ipRes.status).toBe(200)
      const ipBody = JSON.parse(ipRes.body) as {
        requestUrl: string
        origin: string
        checkoutUrl: string
      }
      expect(ipBody.requestUrl).toBe(`${server.url}/v1/checkout/sessions`)
      expect(ipBody.origin).toBe(server.url)
      expect(ipBody.checkoutUrl).toBe(`${server.url}/c/pay/cs_123`)

      const hostRes = await httpsGet(`https://localhost:${server.port}/v1/checkout/sessions`, {
        ca: server.ca,
      })
      expect(hostRes.status).toBe(200)
      expect(JSON.parse(hostRes.body).origin).toBe(`https://localhost:${server.port}`)

      // An untrusted client fails certificate verification.
      await expect(httpsGet(`${server.url}/v1/checkout/sessions`)).rejects.toThrow()
    } finally {
      await server.close()
    }
  })

  test("serve() directly accepts { cert, key, ca } and rejects mismatched cert/key", async () => {
    const authority = createTlsAuthority()
    const issued = issueTlsCertificate(authority)
    const raw = await serve(
      { fetch: async (req) => Response.json({ scheme: new URL(req.url).protocol }) },
      { host: "127.0.0.1", tls: issued },
    )
    try {
      const address = raw.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      const res = await httpsGet(`https://127.0.0.1:${port}/ping`, { ca: authority.cert })
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body)).toEqual({ scheme: "https:" })
    } finally {
      await new Promise<void>((resolve) => {
        raw.close(() => resolve())
        raw.closeAllConnections?.()
      })
    }

    await expect(
      listen({ fetch: async () => new Response("ok") }, { tls: { cert: issued.cert } }),
    ).rejects.toThrow("cert and key must be provided together")
  })
})

describe("startFleet() with TLS", () => {
  test("fleet tls: true serves every HTTP member over https: using one shared CA", async () => {
    const fleet = await startFleet(
      {
        log: "off",
        tls: true,
        services: {
          stripe: { port: 0 },
          cognito: { port: 0 },
        },
      },
      { load: async (name) => echoTarget(name) },
    )
    try {
      expect(fleet.ca).toContain("-----BEGIN CERTIFICATE-----")
      expect(fleet.manifest.tls?.ca).toBe(fleet.ca)

      const stripeUrl = (fleet.manifest.services.stripe?.url ?? "").replace(/\/$/, "")
      const cognitoUrl = (fleet.manifest.services.cognito?.url ?? "").replace(/\/$/, "")
      expect(stripeUrl).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)
      expect(cognitoUrl).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)

      // Both members' certificates are signed by the exact same fleet CA.
      const caCert = new X509Certificate(fleet.ca as string)
      for (const name of ["stripe", "cognito"]) {
        const child = fleet.children.get(name)
        expect(child?.ca).toBe(fleet.ca)
        expect(child?.cert).toBeDefined()
        const leafCert = new X509Certificate(child?.cert as string)
        expect(leafCert.verify(caCert.publicKey)).toBe(true)
        expect(leafCert.checkIssued(caCert)).toBe(true)
      }

      // Both members answer HTTPS requests verified by the single fleet CA, and derived links use https:.
      const stripeRes = await httpsGet(`${stripeUrl}/v1/checkout`, { ca: fleet.ca })
      expect(stripeRes.status).toBe(200)
      expect(JSON.parse(stripeRes.body).checkoutUrl).toBe(`${stripeUrl}/c/pay/cs_test_1`)

      const cognitoRes = await httpsGet(`${cognitoUrl}/oauth2/login`, { ca: fleet.ca })
      expect(cognitoRes.status).toBe(200)
      expect(JSON.parse(cognitoRes.body).redirectUrl).toBe(`${cognitoUrl}/oauth2/authorize`)
    } finally {
      await fleet.close()
    }
  })

  test("per-service tls: false opts a member out of fleet-wide TLS", async () => {
    const fleet = await startFleet(
      {
        log: "off",
        tls: true,
        services: {
          secure: { port: 0 },
          plain: { port: 0, tls: false },
        },
      },
      { load: async (name) => echoTarget(name) },
    )
    try {
      expect(fleet.manifest.services.secure?.url).toMatch(/^https:\/\//)
      expect(fleet.manifest.services.plain?.url).toMatch(/^http:\/\//)
      const plainRes = await fetch(`${fleet.manifest.services.plain?.url}/ping`)
      expect(plainRes.status).toBe(200)
    } finally {
      await fleet.close()
    }
  })

  test("fleet schema accepts tls options and rejects malformed tls configs", () => {
    expect(validateFleetConfig({ tls: true, services: { stripe: { port: 0 } } })).toEqual([])
    expect(
      validateFleetConfig({
        services: { stripe: { port: 0, tls: { cert: "c", key: "k", ca: "a" } } },
      }),
    ).toEqual([])
    expect(
      validateFleetConfig({ tls: "yes" as never, services: { stripe: { port: 0 } } }).length,
    ).toBeGreaterThan(0)
  })
})

describe("CLI TLS flags", () => {
  const dirs: string[] = []
  afterEach(async () => {
    while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true })
  })

  test("resolveServeTls handles --tls, --tls-cert/--tls-key/--tls-ca, validation and --tls-port coexistence", async () => {
    expect(await resolveServeTls({})).toBeUndefined()
    expect(await resolveServeTls({ tls: true })).toBe(true)
    expect(await resolveServeTls({ "tls-ca-out": "/tmp/ca.pem" })).toBe(true)

    const dir = await mkdtemp(join(tmpdir(), "emulates-tls-"))
    dirs.push(dir)
    const authority = createTlsAuthority()
    const issued = issueTlsCertificate(authority)
    const certPath = join(dir, "cert.pem")
    const keyPath = join(dir, "key.pem")
    const caPath = join(dir, "ca.pem")
    await writeFile(certPath, issued.cert)
    await writeFile(keyPath, issued.key)
    await writeFile(caPath, authority.cert)

    expect(
      await resolveServeTls({ "tls-cert": certPath, "tls-key": keyPath, "tls-ca": caPath }),
    ).toEqual({ cert: issued.cert, key: issued.key, ca: authority.cert })

    await expect(resolveServeTls({ "tls-cert": certPath })).rejects.toThrow(
      "--tls-cert and --tls-key must be provided together",
    )
    await expect(resolveServeTls({ "tls-ca": caPath })).rejects.toThrow(
      "--tls-ca requires --tls-cert and --tls-key",
    )
    // Secondary --tls-port without --tls does not force TLS on the main listener.
    expect(
      await resolveServeTls({ "tls-port": "8443", "tls-cert": certPath, "tls-key": keyPath }),
    ).toBeUndefined()
  })

  test("serveCommand --tls --tls-ca-out starts HTTPS server and writes CA file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "emulates-tls-cli-"))
    dirs.push(dir)
    const caOut = join(dir, "ca.pem")
    const logs: string[] = []
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "))
    })
    try {
      const command = serveCommand(echoTarget("demo"))
      const runPromise = command.run(
        { port: "0", host: "127.0.0.1", log: "off", tls: true, "tls-ca-out": caOut },
        [],
      )
      // Wait for startup banner.
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && !logs.some((line) => line.includes("listening on https://")))
        await Bun.sleep(20)
      const listeningLine = logs.find((line) => line.includes("listening on https://"))
      expect(listeningLine).toBeDefined()
      const url = /listening on (https:\/\/\S+)/.exec(listeningLine ?? "")?.[1] ?? ""
      const caPem = await readFile(caOut, "utf8")
      expect(caPem).toContain("-----BEGIN CERTIFICATE-----")

      const res = await httpsGet(`${url}/check`, { ca: caPem })
      expect(res.status).toBe(200)
      expect(JSON.parse(res.body).checkoutUrl).toBe(`${url}/c/pay/cs_test_1`)

      process.emit("SIGINT")
      expect(await runPromise).toBe(0)
    } finally {
      logSpy.mockRestore()
    }
  })
})
