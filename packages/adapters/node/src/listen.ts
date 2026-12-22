import type { Server } from "node:http"
import type { FetchAPI } from "@crvouga/emulates-core"
import { serve } from "./serve.js"
import { resolveTlsCertificate, type TlsOptions } from "./tls.js"

export type ListenOptions = {
  /** Default `0`: the OS picks a free port. */
  port?: number
  /** Default `127.0.0.1`: a mock should not be reachable off the machine by accident. */
  host?: string
  /** Largest request body accepted. Default 16 MiB. */
  maxBodyBytes?: number
  /**
   * Serve over HTTPS (`https://`). Pass `true` to generate an in-memory CA and a certificate
   * valid for `localhost` and `127.0.0.1`, or supply `{ cert, key, ca? }` / `{ authority }`.
   */
  tls?: TlsOptions
}

/** A running server, with the address it actually bound. */
export type Listening = {
  url: string
  port: number
  host: string
  server: Server
  /** PEM-encoded CA certificate when listening over TLS (trust with `ca` / `NODE_EXTRA_CA_CERTS`). */
  ca?: string
  /** PEM-encoded server certificate when listening over TLS. */
  cert?: string
  close(): Promise<void>
}

export const listen = async (api: FetchAPI, options: ListenOptions = {}): Promise<Listening> => {
  const host = options.host ?? "127.0.0.1"
  const extraHosts = host !== "0.0.0.0" && host !== "::" ? [host] : []
  const certificate = resolveTlsCertificate(options.tls, extraHosts)
  const server = await serve(api, {
    port: options.port ?? 0,
    host,
    ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
    ...(certificate !== undefined ? { tls: certificate } : {}),
  })
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : (options.port ?? 0)
  const shown = host.includes(":") ? `[${host}]` : host
  return {
    url: `${certificate ? "https" : "http"}://${shown}:${port}`,
    port,
    host,
    server,
    ...(certificate !== undefined
      ? {
          cert: certificate.cert,
          ...(certificate.ca !== undefined ? { ca: certificate.ca } : {}),
        }
      : {}),
    close: () =>
      new Promise<void>((resolve, reject) => {
        // Stop accepting first, then drop keep-alive sockets so close() can finish.
        server.close((error) => {
          if (error && (error as { code?: string }).code !== "ERR_SERVER_NOT_RUNNING") reject(error)
          else resolve()
        })
        server.closeAllConnections?.()
      }),
  }
}
