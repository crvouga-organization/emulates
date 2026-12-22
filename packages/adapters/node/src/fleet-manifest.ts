/** Public readiness contract, usable before workspace packages have been built. */
export type EndpointManifest = {
  version: 1
  capabilityVersion?: 1
  state: "ready" | "recovery-required"
  pid: number
  id: string
  startedAt: string
  adminBase: string
  healthUrl: string
  /** The dashboard's URL, when the fleet serves one. */
  dashboard?: string
  /** TLS details when HTTP services in the fleet are served over HTTPS. */
  tls?: {
    /** PEM-encoded CA certificate shared by the fleet's HTTPS listeners. */
    ca?: string
  }
  services: Record<
    string,
    {
      protocol: "http" | "postgres" | "redis" | "external"
      url: string
      healthUrl: string
      adminUrl: string
      namespaces: Record<string, unknown>
      processReady: boolean
      protocolReady: boolean
    }
  >
}
