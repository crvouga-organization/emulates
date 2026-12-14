/** Named differential walks. Reports deliberately contain no request/response values. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type ObjectValue = { [key: string]: Json }
export const object = (value: Json | undefined): ObjectValue =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value : {}
export const array = (value: Json | undefined): Json[] => (Array.isArray(value) ? value : [])
export const pick = (value: Json, keys: readonly string[]): ObjectValue =>
  Object.fromEntries(
    keys.filter((key) => key in object(value)).map((key) => [key, object(value)[key] as Json]),
  )

export type RequestSpec = {
  method?: "GET" | "POST" | "PATCH" | "DELETE"
  form?: Record<string, string | number>
  json?: Json
  auth?: "basic" | "none" | "invalid" | "malformed"
  ifNoneMatch?: string
}
export type Target = {
  request(path: string, spec: RequestSpec): Promise<Response>
  /** Live receiver or emulator publisher events, scoped to this walk. Absent is not an empty pass. */
  events?: () => Promise<Json[]>
  close?: () => Promise<void>
}
export type Observation = { step: string; status: number; body: Json }
export type Scenario = {
  id: string
  service: "stripe" | "paddle" | "github"
  /** Sandbox writes are explicit; GitHub scenarios are always read-only. */
  writes?: boolean
  webhooks?: boolean
  run(client: ScenarioClient): Promise<void>
}
export type Result = {
  service: string
  scenario: string
  outcome: "passed" | "diverged" | "unavailable" | "excluded"
  evidence: "live" | "local" | "none"
  detail: string
}

class StopScenario extends Error {}
export class Unavailable extends Error {}

/** Only explicit bindings and explicitly named volatile fields are canonicalised. */
export function canonicalize(value: Json, ids: ReadonlyMap<string, string> = new Map()): Json {
  if (typeof value === "string") return ids.get(value) ?? value
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry, ids))
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => key !== "request_id" && key !== "request_log_url")
      .map((key) => [key, canonicalize(value[key] as Json, ids)]),
  )
}

/** Return indices only: vendor field names and values can contain account/private data. */
export function difference(left: Json, right: Json, path = "$"): string | undefined {
  if (Object.is(left, right)) return undefined
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return `${path}.length`
    for (let i = 0; i < left.length; i++) {
      const found = difference(left[i] as Json, right[i] as Json, `${path}[${i}]`)
      if (found) return found
    }
    return undefined
  }
  if (
    left &&
    right &&
    typeof left === "object" &&
    typeof right === "object" &&
    !Array.isArray(left) &&
    !Array.isArray(right)
  ) {
    const keys = Object.keys(left).sort()
    if (JSON.stringify(keys) !== JSON.stringify(Object.keys(right).sort())) return `${path}.keys`
    for (const [i, key] of keys.entries()) {
      const found = difference(left[key] as Json, right[key] as Json, `${path}.field[${i}]`)
      if (found) return found
    }
    return undefined
  }
  return path
}

export class ScenarioClient {
  readonly observations: Observation[] = []
  readonly ids = new Map<string, string>()
  readonly cleanup: (() => Promise<unknown>)[] = []
  readonly violations: string[] = []
  constructor(
    readonly target: Target,
    readonly oracle = false,
  ) {}

  bind(name: string, value: Json | undefined): string {
    if (typeof value !== "string" || !value) throw new StopScenario("missing resource id")
    this.ids.set(value, `resource:${name}`)
    return value
  }

  check(name: string, condition: boolean): void {
    this.observations.push({ step: name, status: 0, body: condition })
    if (!condition) this.violations.push(name)
  }

  async raw(
    path: string,
    spec: RequestSpec = {},
  ): Promise<{ status: number; body: Json; headers: Headers }> {
    let response: Response
    try {
      response = await this.target.request(path, spec)
    } catch (error) {
      throw error instanceof Unavailable ? error : new Unavailable("transport failed")
    }
    if (
      this.oracle &&
      (response.status === 429 ||
        response.status >= 500 ||
        (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0"))
    )
      throw new Unavailable(`upstream HTTP ${response.status}`)
    let body: Json
    try {
      body = response.status === 304 ? null : ((await response.json()) as Json)
    } catch {
      throw new Unavailable("non-JSON response")
    }
    return { status: response.status, body, headers: response.headers }
  }

  async call(
    step: string,
    path: string,
    spec: RequestSpec = {},
    project: (value: Json) => Json = (value) => value,
    statuses: number[] = [200],
    onSuccess?: (value: ObjectValue) => void,
  ): Promise<ObjectValue> {
    const { status, body } = await this.raw(path, spec)
    // Branch-only protocol probe. Emit only indices of fixed public API vocabulary,
    // never vendor strings, customer fields, headers or resource identifiers.
    if (
      this.oracle &&
      ["filter", "list", "checkout", "create-base-price", "create-trial-monthly-price"].includes(
        step,
      )
    ) {
      const choices =
        "status transaction transactions subscription subscriptions per_page page size number integer unsigned must be of one in following provided value values parameter query valid invalid is a an not for the this that and as or allowed are expected string field type should have from to equal at least between greater than positive required negative less lower bound upper limit failed parsing parse cannot unmarshal into validation request does doesn t pass error included but incorrectly formatted authentication header malformed price minimum amount total add up checkout session s due line items currency usd cents you may use only length exceeded 0 1 2 5 10 14 30 49 50 100 200 00 bogus active trialing past_due canceled paused draft ready billed paid completed past-due payment payment_method card charge set mode order by filter list filter_by includes contains match pattern unrecognized format specified update input errors invalid_request_error amount_too_small authentication_malformed request_error invalid_field invalid_fields bad_request invalid_parameter invalid_parameters invalid_query invalid_query_parameter invalid_query_parameters invalid_status invalid_filter invalid_per_page invalid_pagination invalid_pagination_parameters invalid_value subscription_invalid_status subscription_invalid_filter transaction_invalid_status transaction_invalid_filter subscription_status_invalid request_invalid request_invalid_field request_error invalid_request validation_error validation_failed invalid_data invalid_argument status_invalid pagination_invalid_per_page documentation_url doc_url message code param detail field errors request_log_url interval frequency requires_payment_method unit_price unit_price_overrides trial_period_days aggregate_usage meter interval_count usage_type licensed day month free false true null pricing trial_price trial_period amount_total line_items https docs stripe com error codes too small developer paddle shared api bad missing currency_code . , : $ ( ) must contain each recognised possible enum argument failed_to_parse invalid_url invalid_query_params invalid_query_string invalid_request_parameters per_page_invalid invalid_pagination_parameter subscription_list_invalid_status invalid_subscription_status invalid_transaction_status v params parameters query_params queryparameters filters body data request url rawquery queryparams items input pagination query_parameters subscription_status pending trialling delinquent cancelled inactive unknown all incomplete past_due_unpaid unpaid overdue draft archived inactive trial paid deleted expired payment_failed activated trialing created outstanding active paused disabled active_paused free none terminated past_due_canceled past_due_cancelled [ ] | / - ; ( ) =".split(
          " ",
        )
      const encode = (v: Json | undefined) =>
        String(v)
          .toLowerCase()
          .match(/[a-z_]+|[0-9]+|[.,:$()'|/;=\[\]\-\x60]/g)
          ?.slice(0, 70)
          .map((w) => choices.indexOf(w))
          .join(",")
      const fields = (value: Json | undefined) =>
        Object.entries(object(value))
          .filter(([key]) => choices.includes(key))
          .map(([key, v]) => [choices.indexOf(key), encode(v)])
      const err = object(object(body).error)
      console.log(
        "SCHEMA",
        step,
        status,
        JSON.stringify([
          fields(pick(err, ["code", "detail", "message", "param", "doc_url", "documentation_url"])),
          array(err.errors).map(fields),
          fields(object(object(body).data).trial_period),
          fields(object(body).recurring),
          fields(object(object(body).meta).pagination),
        ]),
      )
    }
    // Register acknowledged resources before projections or expected-status checks can fail.
    if (status >= 200 && status < 300) onSuccess?.(object(body))
    this.observations.push({ step, status, body: status < 400 ? project(body) : body })
    if (!statuses.includes(status)) throw new StopScenario("unexpected HTTP status")
    return object(body)
  }

  /** Clock advances are asynchronous at Stripe; polling is bounded and never retries a write. */
  async waitFor(
    step: string,
    path: string,
    ready: (body: ObjectValue) => boolean,
    project: (body: Json) => Json,
  ): Promise<ObjectValue> {
    const deadline = Date.now() + 90_000
    do {
      const { status, body } = await this.raw(path)
      if (status !== 200) {
        this.observations.push({ step, status, body })
        throw new StopScenario("clock retrieval failed")
      }
      if (ready(object(body))) {
        this.observations.push({ step, status, body: project(body) })
        return object(body)
      }
      await Bun.sleep(1_000)
    } while (Date.now() < deadline)
    throw new Unavailable("clock did not become ready within 90 seconds")
  }
}

async function execute(scenario: Scenario, target: Target, oracle = false) {
  const client = new ScenarioClient(target, oracle)
  let unavailable: string | undefined
  let stopped = false
  try {
    await scenario.run(client)
    if (scenario.webhooks) {
      if (!target.events) throw new Unavailable("webhook oracle is unavailable")
      const events = await target.events()
      const signatures = events
        .map((event) => canonicalize(event, client.ids))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      client.observations.push({ step: "webhooks", status: 0, body: signatures })
      client.check("billing-webhooks-observed", signatures.length > 0)
    }
  } catch (error) {
    if (error instanceof StopScenario) stopped = true
    else unavailable = error instanceof Unavailable ? error.message : "scenario execution failed"
  } finally {
    for (const cleanup of client.cleanup.reverse()) {
      try {
        await cleanup()
      } catch {
        unavailable = "sandbox cleanup failed; inspect the vendor test account"
      }
    }
    try {
      await target.close?.()
    } catch {
      unavailable = "oracle teardown failed"
    }
  }
  return {
    observations: canonicalize(client.observations, client.ids),
    unavailable,
    stopped,
    violations: client.violations,
  }
}

export async function compareScenario(
  scenario: Scenario,
  real: Target,
  mock: Target,
  evidence: "live" | "local" = "live",
): Promise<Result> {
  const left = await execute(scenario, real, evidence === "live")
  const right = await execute(scenario, mock)
  const result = { service: scenario.service, scenario: scenario.id, evidence }
  if (left.unavailable || right.unavailable)
    return {
      ...result,
      outcome: "unavailable",
      detail: left.unavailable ?? right.unavailable ?? "unavailable",
    }
  const at = difference(left.observations, right.observations)
  if (at && scenario.service === "stripe" && scenario.webhooks && evidence === "live") {
    for (const [i, entry] of array(left.observations).entries()) {
      const other = array(right.observations)[i] ?? null
      const mismatch = difference(entry, other)
      if (mismatch) console.log("POSITION", i, mismatch)
      if(object(entry).step==="webhooks"){
        const vocabulary="invoice.created invoice.updated invoice.finalized invoice.paid invoice.payment_succeeded invoice.upcoming customer.subscription.created customer.subscription.updated customer.subscription.trial_will_end draft open paid active trialing incomplete subscription invoiceitem subscription_create subscription_cycle subscription_update true false null 0 1 500 -500 1000 2000 1767225600 1767268800 1767312000 1767398400 1767312060 1767315660".split(" ")
        const idx=(v:Json|undefined)=>vocabulary.indexOf(String(v))
        for(const item of [entry,other]) for(const event of array(object(item).body)){
          const b=object(object(event).object)
          console.log("SNAPSHOT",JSON.stringify([idx(object(event).type),idx(b.status),idx(b.billing_reason),idx(b.amount_paid),idx(b.amount_due),idx(b.amount_remaining),idx(b.total),array(b.lines).map(l=>[idx(object(l).type),idx(object(l).amount),idx(object(l).proration),idx(object(l).quantity),idx(object(object(l).period).start),idx(object(object(l).period).end)])]))
        }
      }
      if (object(entry).step === "webhooks") {
        const types = [
          "invoice.created",
          "invoice.updated",
          "invoice.finalized",
          "invoice.paid",
          "invoice.payment_succeeded",
          "invoice.payment_failed",
          "invoice.upcoming",
          "invoice.deleted",
          "invoice.voided",
          "customer.subscription.created",
          "customer.subscription.updated",
          "customer.subscription.deleted",
          "customer.subscription.trial_will_end",
        ]
        for (const item of [entry, other])
          console.log(
            "EVENTS",
            array(object(item).body)
              .map((e) => types.indexOf(String(object(e).type)))
              .join(","),
          )
      }
    }
  }
  if (at)
    return { ...result, outcome: "diverged", detail: `canonical observation mismatch at ${at}` }
  if (left.stopped || right.stopped || left.violations.length || right.violations.length)
    return {
      ...result,
      outcome: "unavailable",
      detail: "both targets failed the scenario precondition or business assertion",
    }
  return {
    ...result,
    outcome: "passed",
    detail: scenario.webhooks
      ? "resources and observed billing webhook projections agree"
      : "declared HTTP projections agree; no webhook claim",
  }
}
