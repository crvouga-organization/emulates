import {
  Collection,
  IdSequence,
  jsonRes,
  type OperationContext,
  opaqueToken,
} from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"

export type PlaneInstallation = {
  clientId: string
  clientSecret: string
  installationId: string
  workspace: string
  disabled?: boolean
  expiresIn?: number
}
type Grant = { workspace: string; installation: string; expires: number }
export class Installations {
  private readonly grants: Collection<Grant>
  private readonly ids: IdSequence
  constructor(
    sqlite: SqliteClient,
    private readonly namespace: string,
    private readonly config: readonly PlaneInstallation[],
    private readonly now: () => number,
  ) {
    this.grants = new Collection(sqlite, namespace, "installation_grants")
    this.ids = new IdSequence(sqlite, namespace, "plane-installation")
    for (const entry of config) {
      if (
        !entry.clientId ||
        !entry.clientSecret ||
        !entry.installationId ||
        !entry.workspace ||
        (entry.expiresIn !== undefined &&
          (!Number.isSafeInteger(entry.expiresIn) || entry.expiresIn < 1))
      )
        throw new TypeError("Invalid Plane installation fixture")
    }
  }
  exchange({ request, body }: OperationContext) {
    const auth = request.headers.get("authorization")?.match(/^Basic (\S+)$/i)?.[1]
    const clients = this.config.filter(
      (client) => btoa(`${client.clientId}:${client.clientSecret}`) === auth,
    )
    if (!clients.length) return jsonRes(401, { error: "invalid_client" })
    if (body.kind !== "form" || body.value.grant_type !== "client_credentials")
      return jsonRes(400, { error: "unsupported_grant_type" })
    const installation = clients.find(
      (client) => client.installationId === body.value.app_installation_id,
    )
    if (!installation || installation.disabled) return jsonRes(403, { error: "access_denied" })
    const expires_in = installation.expiresIn ?? 86400
    const token = `pln_bot_${opaqueToken(
      JSON.stringify([this.namespace, installation.installationId, this.ids.next("grant_", 32)]),
      48,
    )}`
    this.grants.insert(opaqueToken(token, 32), {
      workspace: installation.workspace,
      installation: installation.installationId,
      expires: this.now() + expires_in * 1000,
    })
    return jsonRes(
      200,
      { access_token: token, token_type: "Bearer", expires_in },
      { "cache-control": "no-store" },
    )
  }
  authorize({ request, params }: OperationContext): string | Response {
    const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1]
    const grant = token ? this.grants.get(opaqueToken(token, 32)) : undefined
    if (!grant || grant.expires <= this.now())
      return jsonRes(401, { detail: "Given API token is not valid" })
    if (grant.workspace !== params.slug)
      return jsonRes(403, { detail: "Installation does not have access to this workspace." })
    return `installation:${grant.installation}`
  }
}
