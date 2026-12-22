import {
  type APIOptions,
  annotateResponse,
  bootSqlite,
  Collection,
  createService,
  defineOperations,
  IdSequence,
  type OperationContext,
} from "@crvouga/emulates-service"
import { corsPreflightResponse, withCorsHeaders } from "./cors.js"
import {
  decodeCollectRequest,
  decodeConsentParams,
  decodeMpConsent,
  extractGclidFromUrl,
  validateMeasurementProtocol,
} from "./decoder.js"
import { document, type SupportedOperationId } from "./generated/openapi.js"
import { buildGtagScript } from "./gtag.js"
import type { GA4Event, GA4Item, GoogleAdsConversion, MeasurementProtocolPayload } from "./state.js"

export const GOOGLE_ANALYTICS_NAMESPACE = "google-analytics"

/** 1x1 transparent GIF89a returned by Google Ads conversion pixel endpoints. */
const TRANSPARENT_GIF = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
  0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
])

const jsonError = (status: number, error: string) => Response.json({ error }, { status })

const bodyToText = (body: OperationContext["body"]): string => {
  if (body.kind === "text") return body.value
  if (body.kind === "bytes") return new TextDecoder().decode(body.value)
  if (body.kind === "json") return typeof body.value === "string" ? body.value : ""
  return ""
}

const normalizeConversionPath = (request: Request): Request => {
  const url = new URL(request.url)
  if (/^\/pagead\/(?:viewthroughconversion|conversion)\/[^/]+$/.test(url.pathname)) {
    url.pathname = `${url.pathname}/`
    return new Request(url, request)
  }
  return request
}

/** Extract `api_secret` query parameter as an optional namespace credential carrier. */
export const credential = (request: Request): string | undefined => {
  const secret = new URL(request.url).searchParams.get("api_secret")
  return secret && secret.trim().length > 0 ? secret : undefined
}

export class GoogleAnalyticsAPI {
  readonly events: Collection<GA4Event>
  readonly conversions: Collection<GoogleAdsConversion>
  private readonly service: ReturnType<typeof createService>

  constructor(options: APIOptions = {}) {
    const sqlite = bootSqlite(options.sqlite)
    const namespace = options.namespace ?? GOOGLE_ANALYTICS_NAMESPACE
    const ids = new IdSequence(sqlite, namespace)
    this.events = new Collection(sqlite, namespace, "events")
    this.conversions = new Collection(sqlite, namespace, "conversions")

    const recordConversion = (
      kind: "viewthroughconversion" | "conversion",
      context: OperationContext,
    ): Response => {
      const url = new URL(context.request.url)
      const conversionId = String(context.params.id ?? "")
      const q = url.searchParams
      const query: Record<string, string> = {}
      for (const [k, v] of q.entries()) {
        query[k] = v
      }

      const rawValue = q.get("value")
      const parsedValue = rawValue !== null && rawValue !== "" ? Number(rawValue) : undefined
      const value =
        parsedValue !== undefined && Number.isFinite(parsedValue) ? parsedValue : undefined
      const currency = q.get("currency_code") ?? q.get("currency") ?? undefined
      const label = q.get("label") ?? undefined
      const transactionId = q.get("oid") ?? q.get("transaction_id") ?? undefined
      const pageUrl = q.get("url") ?? undefined
      const gclid = q.get("gclid") ?? extractGclidFromUrl(pageUrl)
      const consent = decodeConsentParams(q.get("gcs"), q.get("gcd"))

      const id = ids.next("conv")
      const record: GoogleAdsConversion = {
        id,
        conversionId,
        kind,
        ...(label !== undefined ? { label } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(currency !== undefined ? { currency } : {}),
        ...(transactionId !== undefined ? { transactionId } : {}),
        ...(gclid !== undefined ? { gclid } : {}),
        ...(pageUrl !== undefined ? { url: pageUrl } : {}),
        ...(consent !== undefined ? { consent } : {}),
        query,
        receivedAt: context.now(),
      }
      this.conversions.insert(id, record)

      return annotateResponse(
        new Response(TRANSPARENT_GIF, {
          status: 200,
          headers: {
            "content-type": "image/gif",
            "cache-control": "no-store",
          },
        }),
        { ids: { conversion: id } },
      )
    }

    this.service = createService({
      document,
      sqlite,
      namespace,
      now: options.now,
      notFound: () => jsonError(404, "Not found"),
      onError: () => jsonError(500, "Internal error"),
      handlers: defineOperations<SupportedOperationId>({
        GetGtagScript: ({ request }) => {
          const url = new URL(request.url)
          const initialId = url.searchParams.get("id") ?? undefined
          const basePrefix = url.pathname.replace(/\/gtag\/js\/?$/, "")
          const baseUrl = `${url.origin}${basePrefix}`
          const script = buildGtagScript(baseUrl, initialId)
          return new Response(script, {
            status: 200,
            headers: {
              "content-type": "application/javascript; charset=utf-8",
              "cache-control": "no-store",
            },
          })
        },

        CollectGA4: ({ request, body, now }) => {
          const url = new URL(request.url)
          const text = bodyToText(body)
          const decoded = decodeCollectRequest(url.searchParams, text)
          const recordedIds: string[] = []
          const receivedAt = now()
          for (const item of decoded) {
            const id = ids.next("evt")
            this.events.insert(id, { id, ...item, receivedAt })
            recordedIds.push(id)
          }
          return annotateResponse(
            new Response(null, { status: 204 }),
            recordedIds[0] ? { ids: { event: recordedIds[0] } } : {},
          )
        },

        CollectGA4Get: ({ request, now }) => {
          const url = new URL(request.url)
          const decoded = decodeCollectRequest(url.searchParams, "")
          const recordedIds: string[] = []
          const receivedAt = now()
          for (const item of decoded) {
            const id = ids.next("evt")
            this.events.insert(id, { id, ...item, receivedAt })
            recordedIds.push(id)
          }
          return annotateResponse(
            new Response(null, { status: 204 }),
            recordedIds[0] ? { ids: { event: recordedIds[0] } } : {},
          )
        },

        CollectMeasurementProtocol: ({ request, body, now }) => {
          const url = new URL(request.url)
          const measurementId = url.searchParams.get("measurement_id")
          const apiSecret = url.searchParams.get("api_secret")
          if (!measurementId?.trim() || !apiSecret?.trim()) {
            return jsonError(
              400,
              "Missing required query parameters: measurement_id and api_secret",
            )
          }
          if (
            body.kind !== "json" ||
            !body.value ||
            typeof body.value !== "object" ||
            Array.isArray(body.value)
          ) {
            return jsonError(400, "Expected JSON object body")
          }

          const payload = body.value as MeasurementProtocolPayload
          if (!Array.isArray(payload.events)) {
            return jsonError(400, "Expected events array in body")
          }

          const clientId = payload.client_id ?? payload.app_instance_id
          const consent = decodeMpConsent(payload.consent)
          const receivedAt = now()
          const recordedIds: string[] = []

          for (const ev of payload.events) {
            if (!ev || typeof ev !== "object" || typeof ev.name !== "string" || !ev.name.trim()) {
              continue
            }
            const params =
              ev.params && typeof ev.params === "object" && !Array.isArray(ev.params)
                ? { ...ev.params }
                : {}
            const value =
              typeof params.value === "number" && Number.isFinite(params.value)
                ? params.value
                : undefined
            const currency = typeof params.currency === "string" ? params.currency : undefined
            const sessionId =
              params.session_id !== undefined && params.session_id !== null
                ? String(params.session_id)
                : undefined
            const pageLocation =
              typeof params.page_location === "string" ? params.page_location : undefined
            const pageTitle = typeof params.page_title === "string" ? params.page_title : undefined
            const gclid =
              typeof params.gclid === "string" ? params.gclid : extractGclidFromUrl(pageLocation)
            const items = Array.isArray(params.items) ? (params.items as GA4Item[]) : undefined

            const id = ids.next("evt")
            const record: GA4Event = {
              id,
              source: "mp_collect",
              measurementId,
              ...(clientId !== undefined ? { clientId } : {}),
              ...(sessionId !== undefined ? { sessionId } : {}),
              ...(payload.user_id !== undefined ? { userId: payload.user_id } : {}),
              eventName: ev.name,
              ...(pageLocation !== undefined ? { pageLocation } : {}),
              ...(pageTitle !== undefined ? { pageTitle } : {}),
              ...(value !== undefined ? { value } : {}),
              ...(currency !== undefined ? { currency } : {}),
              ...(items !== undefined ? { items } : {}),
              params,
              ...(consent !== undefined ? { consent } : {}),
              ...(gclid !== undefined ? { gclid } : {}),
              ...(payload.non_personalized_ads !== undefined
                ? { nonPersonalizedAds: payload.non_personalized_ads }
                : {}),
              ...(payload.timestamp_micros !== undefined
                ? { timestampMicros: payload.timestamp_micros }
                : {}),
              receivedAt,
            }
            this.events.insert(id, record)
            recordedIds.push(id)
          }

          return annotateResponse(
            new Response(null, { status: 204 }),
            recordedIds[0] ? { ids: { event: recordedIds[0] } } : {},
          )
        },

        DebugMeasurementProtocol: ({ request, body }) => {
          const url = new URL(request.url)
          const measurementId = url.searchParams.get("measurement_id")
          const apiSecret = url.searchParams.get("api_secret")
          const payload = body.kind === "json" ? body.value : undefined
          const validationMessages = validateMeasurementProtocol(measurementId, apiSecret, payload)
          return Response.json({ validationMessages }, { status: 200 })
        },

        RecordViewthroughConversion: (context) =>
          recordConversion("viewthroughconversion", context),

        RecordConversion: (context) => recordConversion("conversion", context),
      }),
    })
  }

  async fetch(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname
    const preflight = corsPreflightResponse(request, pathname)
    if (preflight) return preflight
    const normalized = normalizeConversionPath(request)
    const response = await this.service.fetch(normalized)
    return withCorsHeaders(request, response, pathname)
  }

  async reset(): Promise<void> {
    await this.service.reset()
  }
}
