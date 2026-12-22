import type {
  ConsentState,
  ConsentStatus,
  GA4Event,
  GA4Item,
  MeasurementProtocolPayload,
  ValidationMessage,
} from "./state.js"

const RESERVED_EVENT_NAMES = new Set([
  "ad_activeview",
  "ad_click",
  "ad_exposure",
  "ad_impression",
  "ad_query",
  "ad_reward",
  "adunit_exposure",
  "app_clear_data",
  "app_exception",
  "app_remove",
  "app_store_refund",
  "app_store_subscription_cancel",
  "app_store_subscription_convert",
  "app_store_subscription_renew",
  "app_update",
  "app_upgrade",
  "dynamic_link_app_open",
  "dynamic_link_app_update",
  "dynamic_link_first_open",
  "error",
  "firebase_campaign",
  "firebase_in_app_message_action",
  "firebase_in_app_message_dismiss",
  "firebase_in_app_message_impression",
  "first_open",
  "first_visit",
  "in_app_purchase",
  "notification_dismiss",
  "notification_foreground",
  "notification_open",
  "notification_receive",
  "os_update",
  "screen_view",
  "session_start",
  "user_engagement",
])

const RESERVED_PREFIXES = ["firebase_", "google_", "ga_"]
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/

/** Decode a base64url string (with optional GA4 `.` padding) to UTF-8 text. */
const decodeBase64Url = (raw: string): string | undefined => {
  try {
    const cleaned = raw.replace(/\./g, "=").replace(/-/g, "+").replace(/_/g, "/")
    const pad = cleaned.length % 4 === 0 ? "" : "=".repeat(4 - (cleaned.length % 4))
    return atob(cleaned + pad)
  } catch {
    return undefined
  }
}

/** Extract a GA4 client ID (`<rand>.<ts>`) from a `_ga` cookie or query value. */
export const parseGaClientId = (raw: string | undefined | null): string | undefined => {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  // Standard cookie format: GA1.1.123456789.1700000000 or GA1.2.123456789.1700000000
  const gaMatch = /^GA\d+\.\d+\.(.+)$/.exec(trimmed)
  if (gaMatch?.[1]) return gaMatch[1]
  // Query param format: 2.123456789.1700000000
  const verMatch = /^\d+\.(\d+\.\d+)$/.exec(trimmed)
  if (verMatch?.[1]) return verMatch[1]
  return trimmed
}

/** Extract a GA4 client ID from a `_gl` cross-domain linker parameter. */
export const parseGlClientId = (raw: string | undefined | null): string | undefined => {
  if (!raw) return undefined
  const parts = raw.trim().split("*")
  const gaIdx = parts.indexOf("_ga")
  if (gaIdx === -1 || gaIdx + 1 >= parts.length) return undefined
  const encoded = parts[gaIdx + 1]
  if (!encoded) return undefined
  // If it already looks like a plain client id (digits.digits or GA1.1.digits.digits)
  if (/^(?:GA\d+\.\d+\.)?\d+\.\d+$/.test(encoded)) {
    return parseGaClientId(encoded)
  }
  const decoded = decodeBase64Url(encoded)
  if (decoded && /^[\x20-\x7e]+$/.test(decoded)) {
    return parseGaClientId(decoded)
  }
  return parseGaClientId(encoded)
}

/** Extract `gclid` from a URL string if present in its query parameters. */
export const extractGclidFromUrl = (rawUrl: string | undefined): string | undefined => {
  if (!rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    return parsed.searchParams.get("gclid") ?? undefined
  } catch {
    return undefined
  }
}

const gcdLetterToStatus = (ch: string | undefined): ConsentStatus | undefined => {
  if (!ch) return undefined
  const lower = ch.toLowerCase()
  // GA4 gcd encoding: p/l/m/q = denied; r/t/u/v/n = granted
  if (lower === "p" || lower === "l" || lower === "m" || lower === "q") return "denied"
  if (lower === "r" || lower === "t" || lower === "u" || lower === "v" || lower === "n") {
    return "granted"
  }
  return undefined
}

/** Decode GA4 `gcs` (e.g. `G111`, `G100`) and `gcd` (e.g. `13p3p3p3p5`) consent parameters. */
export const decodeConsentParams = (
  gcs?: string | null,
  gcd?: string | null,
): ConsentState | undefined => {
  const consent: ConsentState = {}
  if (gcs) {
    consent.raw_gcs = gcs
    const match = /^G1([01-])([01-])$/.exec(gcs)
    if (match) {
      if (match[1] === "1") consent.ad_storage = "granted"
      else if (match[1] === "0") consent.ad_storage = "denied"
      if (match[2] === "1") consent.analytics_storage = "granted"
      else if (match[2] === "0") consent.analytics_storage = "denied"
    }
  }
  if (gcd) {
    consent.raw_gcd = gcd
    // Format: 13<ad_storage>3<analytics_storage>3<ad_user_data>3<ad_personalization>5
    const match = /^13([a-z])3([a-z])3([a-z])3([a-z])\d?$/i.exec(gcd)
    if (match) {
      const adStorage = gcdLetterToStatus(match[1])
      const analyticsStorage = gcdLetterToStatus(match[2])
      const adUserData = gcdLetterToStatus(match[3])
      const adPersonalization = gcdLetterToStatus(match[4])
      if (adStorage && !consent.ad_storage) consent.ad_storage = adStorage
      if (analyticsStorage && !consent.analytics_storage) {
        consent.analytics_storage = analyticsStorage
      }
      if (adUserData) consent.ad_user_data = adUserData
      if (adPersonalization) consent.ad_personalization = adPersonalization
    }
  }
  return Object.keys(consent).length > 0 ? consent : undefined
}

const ITEM_PREFIX_MAP: Record<string, { field: keyof GA4Item; numeric?: boolean }> = {
  id: { field: "item_id" },
  nm: { field: "item_name" },
  af: { field: "affiliation" },
  cp: { field: "coupon" },
  ds: { field: "discount", numeric: true },
  lp: { field: "index", numeric: true },
  br: { field: "item_brand" },
  ca: { field: "item_category" },
  c2: { field: "item_category2" },
  c3: { field: "item_category3" },
  c4: { field: "item_category4" },
  c5: { field: "item_category5" },
  li: { field: "item_list_id" },
  ln: { field: "item_list_name" },
  va: { field: "item_variant" },
  lo: { field: "location_id" },
  pr: { field: "price", numeric: true },
  qt: { field: "quantity", numeric: true },
}

/**
 * Decode a GA4 `prN` item string (`idSKU_1~nmWidget~pr29.99~qt2`).
 * Supports standard 2-letter prefixes plus custom `k<n>`/`v<n>` key-value pairs.
 */
export const decodeGA4Item = (raw: string): GA4Item => {
  const item: GA4Item = {}
  const customKeys = new Map<string, string>()
  const customValues = new Map<string, string>()
  for (const segment of raw.split("~")) {
    if (!segment) continue
    const first = segment[0]
    if (first === "k" || first === "v") {
      let idxEnd = 1
      while (idxEnd < segment.length) {
        const code = segment.charCodeAt(idxEnd)
        if (code < 48 || code > 57) break
        idxEnd += 1
      }
      if (idxEnd > 1) {
        const idx = segment.slice(1, idxEnd)
        const val = segment.slice(idxEnd)
        if (first === "k") customKeys.set(idx, val)
        else customValues.set(idx, val)
        continue
      }
    }
    const prefix = segment.slice(0, 2)
    const value = segment.slice(2)
    const mapping = ITEM_PREFIX_MAP[prefix]
    if (mapping) {
      if (mapping.numeric) {
        const num = Number(value)
        item[mapping.field] = Number.isFinite(num) ? num : value
      } else {
        item[mapping.field] = value
      }
    }
  }
  for (const [idx, key] of customKeys) {
    const rawVal = customValues.get(idx)
    if (rawVal !== undefined) {
      item[key] = rawVal
    }
  }
  return item
}

const parseNumeric = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw === "") return undefined
  const num = Number(raw)
  return Number.isFinite(num) ? num : undefined
}

/** Decode a single merged GA4 `/g/collect` parameter map into a structured `GA4Event` (without `id`/`receivedAt`). */
export const decodeCollectHit = (merged: URLSearchParams): Omit<GA4Event, "id" | "receivedAt"> => {
  const measurementId = merged.get("tid") ?? ""
  const clientId =
    merged.get("cid") ??
    parseGlClientId(merged.get("_gl")) ??
    parseGaClientId(merged.get("_ga")) ??
    undefined
  const sessionId = merged.get("sid") ?? undefined
  const userId = merged.get("uid") ?? undefined
  const eventName = merged.get("en") ?? "unknown"
  const pageLocation = merged.get("dl") ?? undefined
  const pageTitle = merged.get("dt") ?? undefined
  const consent = decodeConsentParams(merged.get("gcs"), merged.get("gcd"))

  const params: Record<string, unknown> = {}
  const itemEntries: Array<{ index: number; item: GA4Item }> = []

  for (const [key, value] of merged.entries()) {
    if (key.startsWith("ep.")) {
      params[key.slice(3)] = value
    } else if (key.startsWith("epn.")) {
      const num = parseNumeric(value)
      params[key.slice(4)] = num !== undefined ? num : value
    } else {
      const prMatch = /^pr(\d+)$/.exec(key)
      if (prMatch?.[1]) {
        itemEntries.push({ index: Number(prMatch[1]), item: decodeGA4Item(value) })
      }
    }
  }

  const currency =
    merged.get("cu") ?? (typeof params.currency === "string" ? params.currency : undefined)
  if (currency !== undefined && params.currency === undefined) {
    params.currency = currency
  }

  const value =
    typeof params.value === "number"
      ? params.value
      : parseNumeric(typeof params.value === "string" ? params.value : undefined)

  const items =
    itemEntries.length > 0
      ? itemEntries.sort((a, b) => a.index - b.index).map((e) => e.item)
      : undefined

  const gclid =
    merged.get("gclid") ??
    (typeof params.gclid === "string" ? params.gclid : undefined) ??
    extractGclidFromUrl(pageLocation)

  return {
    source: "g_collect",
    measurementId,
    ...(clientId !== undefined ? { clientId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    eventName,
    ...(pageLocation !== undefined ? { pageLocation } : {}),
    ...(pageTitle !== undefined ? { pageTitle } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...(items !== undefined ? { items } : {}),
    params,
    ...(consent !== undefined ? { consent } : {}),
    ...(gclid !== undefined ? { gclid } : {}),
  }
}

/**
 * Decode a GA4 `/g/collect` request (URL query + optional single or newline-delimited body)
 * into one or more structured events.
 */
export const decodeCollectRequest = (
  query: URLSearchParams,
  bodyText: string,
): Array<Omit<GA4Event, "id" | "receivedAt">> => {
  const lines = bodyText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  if (lines.length === 0) {
    return [decodeCollectHit(new URLSearchParams(query))]
  }

  return lines.map((line) => {
    const merged = new URLSearchParams(query)
    const lineParams = new URLSearchParams(line)
    for (const [key, value] of lineParams.entries()) {
      merged.set(key, value)
    }
    return decodeCollectHit(merged)
  })
}

const normalizeConsentStatus = (val: unknown): ConsentStatus | undefined => {
  if (typeof val !== "string") return undefined
  const lower = val.toLowerCase()
  if (lower === "granted" || lower === "denied") return lower
  return undefined
}

/** Decode consent object from a Measurement Protocol payload. */
export const decodeMpConsent = (
  raw: MeasurementProtocolPayload["consent"],
): ConsentState | undefined => {
  if (!raw || typeof raw !== "object") return undefined
  const consent: ConsentState = {}
  const adStorage = normalizeConsentStatus(raw.ad_storage)
  const analyticsStorage = normalizeConsentStatus(raw.analytics_storage)
  const adUserData = normalizeConsentStatus(raw.ad_user_data)
  const adPersonalization = normalizeConsentStatus(raw.ad_personalization)
  if (adStorage) consent.ad_storage = adStorage
  if (analyticsStorage) consent.analytics_storage = analyticsStorage
  if (adUserData) consent.ad_user_data = adUserData
  if (adPersonalization) consent.ad_personalization = adPersonalization
  return Object.keys(consent).length > 0 ? consent : undefined
}

/** Validate a Measurement Protocol request for `/debug/mp/collect`. */
export const validateMeasurementProtocol = (
  measurementId: string | null,
  apiSecret: string | null,
  payload: unknown,
): ValidationMessage[] => {
  const messages: ValidationMessage[] = []

  if (!measurementId?.trim()) {
    messages.push({
      fieldPath: "measurement_id",
      description: "Unable to find non-empty parameter [measurement_id].",
      validationCode: "MISSING_REQUIRED_PARAM",
    })
  }
  if (!apiSecret?.trim()) {
    messages.push({
      fieldPath: "api_secret",
      description: "Unable to find non-empty parameter [api_secret].",
      validationCode: "MISSING_REQUIRED_PARAM",
    })
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    messages.push({
      fieldPath: "",
      description: "Request body must be a JSON object.",
      validationCode: "VALUE_INVALID",
    })
    return messages
  }

  const body = payload as MeasurementProtocolPayload

  if (
    (!body.client_id || typeof body.client_id !== "string" || !body.client_id.trim()) &&
    (!body.app_instance_id ||
      typeof body.app_instance_id !== "string" ||
      !body.app_instance_id.trim())
  ) {
    messages.push({
      fieldPath: "client_id",
      description: "Measurement requires a client_id.",
      validationCode: "MISSING_REQUIRED_PARAM",
    })
  }

  if (
    body.timestamp_micros !== undefined &&
    (typeof body.timestamp_micros !== "number" || !Number.isInteger(body.timestamp_micros))
  ) {
    messages.push({
      fieldPath: "timestamp_micros",
      description: "timestamp_micros must be an integer.",
      validationCode: "VALUE_INVALID",
    })
  }

  if (!Array.isArray(body.events) || body.events.length === 0) {
    messages.push({
      fieldPath: "events",
      description: "Measurement requires at least one event in [events].",
      validationCode: "MISSING_REQUIRED_PARAM",
    })
    return messages
  }

  if (body.events.length > 25) {
    messages.push({
      fieldPath: "events",
      description: "Event count exceeds maximum of 25 events per request.",
      validationCode: "EXCEEDED_MAX_ENTITIES",
    })
  }

  for (let i = 0; i < body.events.length; i++) {
    const event = body.events[i]
    const prefix = `events[${i}]`
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      messages.push({
        fieldPath: prefix,
        description: "Event must be a JSON object.",
        validationCode: "VALUE_INVALID",
      })
      continue
    }

    if (typeof event.name !== "string" || !event.name.trim()) {
      messages.push({
        fieldPath: `${prefix}.name`,
        description: "Event name is required.",
        validationCode: "MISSING_REQUIRED_PARAM",
      })
    } else if (
      RESERVED_EVENT_NAMES.has(event.name) ||
      RESERVED_PREFIXES.some((p) => event.name?.startsWith(p))
    ) {
      messages.push({
        fieldPath: `${prefix}.name`,
        description: `Event name [${event.name}] is reserved.`,
        validationCode: "NAME_RESERVED",
      })
    } else if (!NAME_RE.test(event.name)) {
      messages.push({
        fieldPath: `${prefix}.name`,
        description: `Event name [${event.name}] is invalid. Must start with a letter, contain only alphanumeric characters and underscores, and be at most 40 characters.`,
        validationCode: "NAME_INVALID",
      })
    }

    if (event.params !== undefined) {
      if (!event.params || typeof event.params !== "object" || Array.isArray(event.params)) {
        messages.push({
          fieldPath: `${prefix}.params`,
          description: "Event params must be a JSON object.",
          validationCode: "VALUE_INVALID",
        })
      } else {
        const entries = Object.entries(event.params)
        if (entries.length > 25) {
          messages.push({
            fieldPath: `${prefix}.params`,
            description: "Event params count exceeds maximum of 25 parameters.",
            validationCode: "EXCEEDED_MAX_ENTITIES",
          })
        }
        for (const [paramKey] of entries) {
          if (!NAME_RE.test(paramKey)) {
            messages.push({
              fieldPath: `${prefix}.params.${paramKey}`,
              description: `Parameter name [${paramKey}] is invalid.`,
              validationCode: "NAME_INVALID",
            })
          }
        }
        if ("value" in event.params) {
          const v = event.params.value
          if (typeof v !== "number" || !Number.isFinite(v)) {
            messages.push({
              fieldPath: `${prefix}.params.value`,
              description: "Parameter [value] must be a finite number.",
              validationCode: "VALUE_INVALID",
            })
          } else if (
            event.name === "purchase" &&
            (typeof event.params.currency !== "string" || !event.params.currency.trim())
          ) {
            messages.push({
              fieldPath: `${prefix}.params.currency`,
              description: "Parameter [currency] is required when [value] is set on purchase.",
              validationCode: "MISSING_REQUIRED_PARAM",
            })
          }
        }
        if ("items" in event.params && !Array.isArray(event.params.items)) {
          messages.push({
            fieldPath: `${prefix}.params.items`,
            description: "Parameter [items] must be an array.",
            validationCode: "VALUE_INVALID",
          })
        }
      }
    }
  }

  return messages
}
