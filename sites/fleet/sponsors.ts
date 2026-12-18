import { month, PUBLIC_SPONSORS, sponsorLogin } from "./src/report.js"

// Public GitHub logins only. Private sponsorships stay in the totals.
// Never request an email, a legal name, or payment data. Only CI holds the read token.
const query = `query Support($login:String!,$after:String){
repositoryOwner(login:$login){login ... on Sponsorable{
 sponsorshipsAsMaintainer(activeOnly:false,includePrivate:true,first:100,after:$after){
 totalCount pageInfo{hasNextPage endCursor}
 nodes{id isActive isOneTimePayment createdAt privacyLevel
  tier{id monthlyPriceInCents}
  sponsorEntity{... on User{login} ... on Organization{login}}}
 }}} rateLimit{remaining}}`
type PublicSponsor = { login: string; monthly: number; gift?: true }
type Entry = {
  id: string
  isActive: boolean
  isOneTimePayment: boolean
  createdAt: string
  privacyLevel?: string
  tier: { id: string; monthlyPriceInCents: number } | null
  sponsorEntity?: { login?: string } | null
}
type Page = {
  errors?: unknown
  data: {
    rateLimit: { remaining: number }
    repositoryOwner: {
      login: string
      sponsorshipsAsMaintainer: {
        nodes: Entry[]
        totalCount: number
        pageInfo: { hasNextPage: boolean; endCursor: string }
      }
    }
  }
}
export async function reconcile(
  env: Record<string, string | undefined>,
  send = fetch,
  now = Date.now(),
) {
  const login = env.SPONSORS_LOGIN
  const token = env.SPONSORS_READ_TOKEN
  const scope = env.SPONSORS_TIERS
  if (!login || !token || !scope) return
  const tiers = new Set(scope.split(",").map((id) => id.trim()))
  const seen = new Set<string>()
  const listed = new Map<string, PublicSponsor>()
  let after: string | null = null,
    count = 0,
    monthly = 0,
    gifts = 0,
    total: number | undefined
  const list = (name: string, cents: number, gift: boolean) => {
    if (!sponsorLogin(name)) return
    const key = name.toLowerCase()
    const prev = listed.get(key)
    if (prev && !prev.gift) return
    listed.set(
      key,
      gift ? { login: name, monthly: cents, gift: true } : { login: name, monthly: cents },
    )
  }
  for (let page = 0; page < 100; page++) {
    const result = await send("https://api.github.com/graphql", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "emulates-funding",
      },
      body: JSON.stringify({ query, variables: { login, after } }),
    })
    if (!result.ok) throw Error("Sponsor sync unavailable")
    const date = result.headers.get("date")
    if (date && !(Math.abs(Date.parse(date) - now) < 900000)) throw Error("Stale sponsor data")
    const response = (await result.json()) as Page
    if (
      response.errors ||
      response.data.repositoryOwner?.login.toLowerCase() !== login.toLowerCase()
    )
      throw Error("Sponsor account unavailable")
    const connection = response.data.repositoryOwner.sponsorshipsAsMaintainer
    total ??= connection.totalCount
    if (total !== connection.totalCount) throw Error("Changed during pagination")
    for (const item of connection.nodes) {
      if (!item.id || seen.has(item.id)) throw Error("Unstable sponsorship page")
      seen.add(item.id)
      if (!item.isActive && !item.isOneTimePayment) continue
      const at = Date.parse(item.createdAt)
      if (!Number.isFinite(at) || at > now) throw Error("Invalid timestamp")
      if (item.isOneTimePayment && month(at) !== month(now)) continue
      if (!item.tier) throw Error("Unknown tier")
      if (scope !== "dedicated" && !tiers.has(item.tier.id)) continue
      const cents = item.tier.monthlyPriceInCents
      if (!Number.isSafeInteger(cents) || cents < 0) throw Error("Unknown amount")
      if (item.isOneTimePayment) gifts += cents
      else {
        monthly += cents
        count++
      }
      if (item.privacyLevel === "PUBLIC" && item.sponsorEntity?.login)
        list(item.sponsorEntity.login, cents, item.isOneTimePayment)
    }
    if (!connection.pageInfo.hasNextPage) {
      if (seen.size !== total) throw Error("Incomplete sponsorships")
      const sponsors = [...listed.values()]
        .sort((a, b) => b.monthly - a.monthly || a.login.localeCompare(b.login))
        .slice(0, PUBLIC_SPONSORS)
      return { login, monthly, count, gifts, at: now, sponsors }
    }
    if (!connection.pageInfo.endCursor || response.data.rateLimit.remaining < 10) break
    after = connection.pageInfo.endCursor
  }
  throw Error("Incomplete sponsor snapshot")
}

// Replace one complete month-to-date net ledger on each refresh. Refunds are
// negative line items. Never return transaction IDs or source records.
export function payouts(raw: string, now: number) {
  try {
    const { asOf, records } = JSON.parse(raw)
    if (!Number.isSafeInteger(asOf) || asOf > now || month(asOf) !== month(now)) return
    const seen = new Map<string, string>()
    let recurring = 0,
      gifts = 0
    for (const { id, kind, cents } of records) {
      if (
        typeof id !== "string" ||
        !id ||
        !Number.isSafeInteger(cents) ||
        !["recurring", "gift"].includes(kind)
      )
        throw Error()
      const key = `${kind}/${cents}`
      if (seen.has(id)) {
        if (seen.get(id) !== key) throw Error()
        continue
      }
      seen.set(id, key)
      if (kind === "recurring") recurring += cents
      else gifts += cents
    }
    return { asOf, recurring: Math.max(0, recurring), donations: Math.max(0, recurring + gifts) }
  } catch {
    throw Error("Invalid payout ledger")
  }
}
