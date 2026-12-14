import { verifyLimits } from "./limits.js"

export class SetupError extends Error {}

// Use the zone to discover the account. Never accept an arbitrary API host or follow redirects.
export async function preflight(
  token: string,
  expectedAccount?: string,
  request = fetch,
  log = console.log,
) {
  if (!token || /\s/.test(token))
    throw new SetupError("Enter a Cloudflare API token without whitespace.")
  async function get<T>(path: string, permission: string): Promise<T> {
    const response = await request(`https://api.cloudflare.com/client/v4${path}`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    }).catch(() => {
      throw new SetupError(`Cloudflare request failed while checking ${permission}.`)
    })
    if (!response.ok)
      throw new SetupError(
        `Cloudflare HTTP ${response.status}. Check token validity, resource scope and ${permission}.`,
      )
    const data = (await response.json().catch(() => null)) as {
      success?: boolean
      result?: T
    } | null
    if (data?.success !== true || data.result == null)
      throw new SetupError(`Invalid response checking ${permission}.`)
    return data.result
  }

  const zones = await get<Array<{ name: string; status: string; account?: { id: string } }>>(
    "/zones?name=mockingbird.codes&status=active",
    "Zone / Zone / Read for mockingbird.codes",
  )
  const account =
    zones.length === 1 &&
    zones[0]?.name === "mockingbird.codes" &&
    zones[0].status === "active" &&
    zones[0].account?.id
  if (!account || !/^[a-f0-9]{32}$/.test(account))
    throw new SetupError(
      "Cannot identify one active mockingbird.codes zone. Check Zone Read and account scope.",
    )
  if (expectedAccount !== undefined && expectedAccount !== account)
    throw new SetupError("CLOUDFLARE_ACCOUNT_ID does not match the active zone.")
  log("[PASS] Active mockingbird.codes zone and account identified.")
  const base = `/accounts/${account}`
  const policies = await get<unknown>(`${base}/billing/spend-policies`, "Account / Billing / Read")
  try {
    verifyLimits({ success: true, result: policies })
  } catch (error) {
    throw new SetupError(
      error instanceof TypeError ? "Malformed spending policies." : (error as Error).message,
    )
  }
  log("[PASS] Billing Read and both usage blocks within $20 combined.")
  type Domain = { hostname: string; service: string; enabled?: boolean }
  const domains = await get<Domain[]>(
    `${base}/workers/domains?zone_name=mockingbird.codes`,
    "Account / Workers Scripts / Edit",
  )
  for (const host of ["mockingbird.codes", "www.mockingbird.codes", "fleet.mockingbird.codes"]) {
    const domain = domains.find((d) => d.hostname === host)
    if (domain && domain.service !== "mockingbird")
      throw new SetupError(
        `${host} belongs to another Worker. Resolve the conflict before deploying.`,
      )
    if (host === "mockingbird.codes" && (!domain || domain.enabled === false))
      throw new SetupError(
        "Expected the existing mockingbird Worker on mockingbird.codes. Check account and Worker access.",
      )
    log(
      domain && domain.enabled !== false
        ? `[PASS] ${host} uses mockingbird.`
        : `[PENDING] ${host} needs the shared Worker deployment.`,
    )
  }
  log(
    "[CHECK] Confirm Workers Scripts Edit in the dashboard. Read checks cannot prove write access.",
  )
  return account
}
