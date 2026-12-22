import type { FetchAPI } from "@crvouga/emulates-core"
import {
  type APIOptions,
  annotateResponse,
  bootSqlite,
  createService,
  defineOperations,
  faultEffect,
  HttpError,
  type OperationContext,
  type Service,
} from "@crvouga/emulates-service"
import type { SqliteClient } from "@crvouga/emulates-sqlite"
import type { Hono } from "hono"
import type { CorpusAddress } from "./corpus.js"
import { document, type SupportedOperationId } from "./generated/openapi.js"
import {
  addressComponents,
  autocomplete,
  findPlace,
  formattedAddress,
  geocode,
  geometry,
  normalize,
  type Place,
  pickFields,
  placeById,
  placeResult,
  prediction,
  unknownFields,
} from "./places.js"
import { mapsJavaScript } from "./shim.js"
import { GoogleMapsState, type Settings } from "./state.js"
import {
  DPV_CODES,
  type DpvConfirmation,
  type GoogleApiError,
  parseValidateRequest,
  ValidationRequestError,
  validateAddress,
} from "./validation.js"

export type { FetchAPI } from "@crvouga/emulates-core"
export type { SqliteClient } from "@crvouga/emulates-sqlite"
export type { CorpusAddress } from "./corpus.js"
export { DEFAULT_CORPUS, PHOENIX_DEMO_ADDRESS, STATE_NAMES } from "./corpus.js"
export type { OperationId, SupportedOperationId } from "./generated/openapi.js"
export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export type { AddressComponent, AddressFormatOptions, Place, Prediction } from "./places.js"
export { corpusPlaceId, expandRouteName } from "./places.js"
export type { ShimOptions } from "./shim.js"
export { mapsJavaScript } from "./shim.js"
export type { Settings } from "./state.js"
export type {
  DpvConfirmation,
  GoogleApiError,
  Granularity,
  PossibleNextAction,
  ValidationOverrides,
} from "./validation.js"

export const GOOGLE_MAPS_NAMESPACE = "google-maps"

/** Google's own wording for the two ways a key is refused. */
export const MISSING_KEY_MESSAGE =
  "You must use an API key to authenticate each request to Google Maps Platform APIs. For additional information, please refer to http://g.co/dev/maps-no-account"
export const INVALID_KEY_MESSAGE = "The provided API key is invalid. "

/**
 * The Address Validation API is a Google Cloud API (`addressvalidation.googleapis.com`): keys
 * are refused with a `google.rpc.Status` envelope and an HTTP error, not a 200 with `status`.
 */
export const MISSING_API_KEY_MESSAGE = "The request is missing a valid API key."
export const INVALID_API_KEY_MESSAGE = "API key not valid. Please pass a valid API key."

/** Google statuses the mock answers with (always HTTP 200, as Google does). */
export type GoogleStatus =
  | "OK"
  | "ZERO_RESULTS"
  | "INVALID_REQUEST"
  | "OVER_QUERY_LIMIT"
  | "REQUEST_DENIED"
  | "UNKNOWN_ERROR"
  | "NOT_FOUND"

export type GoogleMapsAPIOptions = APIOptions & {
  /** Addresses every namespace resolves. Default: {@link DEFAULT_CORPUS}. */
  corpus?: readonly CorpusAddress[]
  /** Initial per-namespace settings (accepted keys, public URL for the JS shim). */
  settings?: Partial<Settings>
  /** Spell out abbreviated directions and street types in route `long_name` (and v1 `longText`). */
  expandRouteNames?: boolean
  /** The public namespace name, so the JS shim can call back into the same namespace. */
  adminPrefix?: string
  publicNamespace?: string
}

/**
 * The API key a request carries (`?key=`, or the `X-Goog-Api-Key` header Google Cloud APIs
 * also accept): how keys map to namespaces.
 */
export const keyCredential = (request: Request): string | undefined =>
  new URL(request.url).searchParams.get("key") ?? request.headers.get("x-goog-api-key") ?? undefined

const CORS = { "access-control-allow-origin": "*" }
const CORS_METHODS = "DELETE,GET,HEAD,OPTIONS,PATCH,POST,PUT"
const DEFAULT_CORS_HEADERS = "content-type, x-goog-api-key, x-goog-fieldmask"

const isPreflightPath = (pathname: string): boolean =>
  pathname.startsWith("/v1/") ||
  pathname === "/v1:validateAddress" ||
  pathname.startsWith("/maps/api/")

const preflightResponse = (request: Request): Response => {
  const origin = request.headers.get("origin")
  const requestHeaders = request.headers.get("access-control-request-headers")
  const headers: Record<string, string> = {
    "access-control-allow-origin": origin ?? "*",
    "access-control-allow-methods": CORS_METHODS,
    "access-control-allow-headers": requestHeaders ?? DEFAULT_CORS_HEADERS,
    "access-control-max-age": "3600",
    ...(origin ? { vary: "Origin" } : {}),
  }
  return new Response(null, { status: 200, headers })
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body, null, 3), {
    status,
    headers: { "content-type": "application/json; charset=UTF-8", ...CORS },
  })

/** The empty collection each endpoint carries next to a non-OK status. */
const EMPTY: Record<string, Record<string, unknown>> = {
  PlaceAutocomplete: { predictions: [] },
  PlaceDetails: { html_attributions: [] },
  Geocode: { results: [] },
  FindPlaceFromText: { candidates: [] },
}

const DEFAULT_MESSAGES: Partial<Record<GoogleStatus, string>> = {
  OVER_QUERY_LIMIT:
    "You have exceeded your rate-limit for this API. For more information on Google Maps Platform rate limits, please see https://developers.google.com/maps/documentation/places/web-service/usage-and-billing",
  UNKNOWN_ERROR: "An unknown error occurred. Please try again.",
  REQUEST_DENIED: INVALID_KEY_MESSAGE,
}

/** A Google Cloud API error (`{"error": {code, message, status}}`). */
const apiError = (error: GoogleApiError): Response => json({ error }, error.code)

/** The JSON a Google Cloud API reads from a body (it parses bodies sent without a JSON type too). */
const requestJson = (body: OperationContext["body"]): unknown => {
  if (body.kind === "json") return body.value
  if (body.kind === "empty") return {}
  const raw =
    body.kind === "bytes"
      ? new TextDecoder().decode(body.value)
      : body.kind === "text"
        ? body.value
        : body.kind === "invalid"
          ? body.text
          : undefined
  try {
    return JSON.parse(raw ?? "")
  } catch {
    throw new ValidationRequestError("Invalid JSON payload received.")
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : Array.isArray(value) ? String(value[0]) : undefined

const PLACES_V1_FIELDS = ["id", "name", "formattedAddress", "addressComponents", "location"]
const PLACES_V1_PRIMARY_TYPES = ["street_address", "premise", "subpremise"]

const parsePlacesAutocomplete = (value: unknown) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationRequestError("Expected a JSON object.")
  }
  const {
    input,
    sessionToken,
    includedRegionCodes = [],
    includedPrimaryTypes = [],
    ...extra
  } = value as Record<string, unknown>
  if (typeof input !== "string" || !input.trim()) {
    throw new ValidationRequestError("input must be a non-empty string.")
  }
  if (
    sessionToken !== undefined &&
    (typeof sessionToken !== "string" || !/^[a-zA-Z0-9_-]{1,36}$/.test(sessionToken))
  ) {
    throw new ValidationRequestError(
      "sessionToken must be a URL-safe string of up to 36 characters.",
    )
  }
  if (
    !Array.isArray(includedRegionCodes) ||
    includedRegionCodes.length > 15 ||
    includedRegionCodes.some((code) => typeof code !== "string" || !/^[a-z]{2}$/i.test(code))
  ) {
    throw new ValidationRequestError(
      "includedRegionCodes must contain up to 15 two-letter region codes.",
    )
  }
  if (
    !Array.isArray(includedPrimaryTypes) ||
    includedPrimaryTypes.length > 5 ||
    includedPrimaryTypes.some((type) => !PLACES_V1_PRIMARY_TYPES.includes(type))
  ) {
    throw new ValidationRequestError(
      "includedPrimaryTypes must contain up to five supported address types.",
    )
  }
  if (Object.keys(extra).length) {
    throw new ValidationRequestError("Unsupported Autocomplete request field.")
  }
  return {
    input,
    sessionToken,
    includedRegionCodes: includedRegionCodes.map((code: string) => code.toLowerCase()),
    includedPrimaryTypes,
  }
}

/**
 * Stateless-over-a-corpus mock of Google Places Autocomplete / Details / Find Place, the
 * Geocoding API, Address Validation, and a Maps JavaScript shim.
 */
export class GoogleMapsAPI implements FetchAPI {
  readonly app: Hono
  readonly sqlite: SqliteClient
  readonly state: GoogleMapsState
  private readonly service: Service
  private readonly adminPrefix: string
  private readonly publicNamespace: string

  constructor(options: GoogleMapsAPIOptions = {}) {
    const sqlite = bootSqlite(options.sqlite)
    const namespace = options.namespace ?? GOOGLE_MAPS_NAMESPACE
    this.adminPrefix = options.adminPrefix ?? "/__admin"
    this.publicNamespace = options.publicNamespace ?? "default"
    this.state = new GoogleMapsState(sqlite, namespace, {
      corpus: options.corpus ?? [],
      settings: {
        ...options.settings,
        ...(options.expandRouteNames !== undefined
          ? { expandRouteNames: options.expandRouteNames }
          : {}),
      },
    })
    const handlers = defineOperations<SupportedOperationId>({
      PlacesV1Autocomplete: (context) => this.autocompleteV1(context),
      PlacesV1Details: (context) => this.detailsV1(context),
      PlaceAutocomplete: (context) => this.autocomplete(context),
      PlaceDetails: (context) => this.details(context),
      Geocode: (context) => this.geocode(context),
      FindPlaceFromText: (context) => this.findPlace(context),
      MapsJavaScriptApi: (context) => this.script(context),
      ValidateAddress: (context) => this.validate(context),
    })
    this.service = createService({
      document,
      handlers,
      sqlite,
      namespace,
      ...(options.now ? { now: options.now } : {}),
      notFound: () =>
        new Response("<html><body><h1>Not Found</h1></body></html>", {
          status: 404,
          headers: { "content-type": "text/html; charset=UTF-8", ...CORS },
        }),
      onError: (error) => {
        if (error instanceof HttpError) return error.toResponse()
        throw error
      },
      before: (context) => this.gate(context),
    })
    this.app = this.service.app
    this.sqlite = this.service.sqlite
  }

  fetch(request: Request): Promise<Response> {
    if (request.method === "OPTIONS" && isPreflightPath(new URL(request.url).pathname)) {
      return Promise.resolve(preflightResponse(request))
    }
    return this.service.fetch(request)
  }

  async reset(): Promise<void> {
    await this.service.reset()
    this.state.ensureSeeded()
  }

  /** The addresses this namespace resolves (custom rows first). */
  corpus(): CorpusAddress[] {
    return this.state.corpus()
  }

  private status(operationId: string, status: GoogleStatus, message?: string): Response {
    return json({
      ...EMPTY[operationId],
      ...(message ? { error_message: message } : {}),
      status,
    })
  }

  /** Key check and status-effect faults, before every web-service call. */
  private gate(context: OperationContext): Response | undefined {
    const operationId = context.operation.operationId
    if (operationId === "MapsJavaScriptApi") return undefined
    if (operationId === "ValidateAddress") {
      return this.cloudGate(context, "addressvalidation.googleapis.com")
    }
    if (operationId === "PlacesV1Autocomplete" || operationId === "PlacesV1Details") {
      const denied = this.cloudGate(context, "places.googleapis.com")
      return denied ?? this.placesV1Fault(context)
    }
    const key = text(context.query.key)
    if (!key) return this.status(operationId, "REQUEST_DENIED", MISSING_KEY_MESSAGE)
    const keys = this.state.current().keys
    if (keys.length > 0 && !keys.includes(key)) {
      return this.status(operationId, "REQUEST_DENIED", INVALID_KEY_MESSAGE)
    }
    const forced = faultEffect(context.request, "google_status")
    if (forced !== undefined) {
      const status = (
        typeof forced.status === "string" ? forced.status : "UNKNOWN_ERROR"
      ) as GoogleStatus
      const message =
        typeof forced.error_message === "string" ? forced.error_message : DEFAULT_MESSAGES[status]
      return this.status(operationId, status, message)
    }
    return undefined
  }

  /** Key check for the Google Cloud-style APIs. */
  private cloudGate(context: OperationContext, service: string): Response | undefined {
    const key = text(context.query.key) ?? context.request.headers.get("x-goog-api-key")
    if (!key) {
      return apiError({ code: 403, message: MISSING_API_KEY_MESSAGE, status: "PERMISSION_DENIED" })
    }
    const keys = this.state.current().keys
    if (keys.length > 0 && !keys.includes(key)) {
      return apiError({
        code: 400,
        message: INVALID_API_KEY_MESSAGE,
        status: "INVALID_ARGUMENT",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "API_KEY_INVALID",
            domain: "googleapis.com",
            metadata: { service },
          },
        ],
      })
    }
    return undefined
  }

  private placesV1Fault(context: OperationContext): Response | undefined {
    const forced = faultEffect(context.request, "google_status")
    if (!forced) return undefined
    const message = typeof forced.error_message === "string" ? forced.error_message : undefined
    switch (forced.status) {
      case "ZERO_RESULTS":
        return context.operation.operationId === "PlacesV1Autocomplete"
          ? json({})
          : apiError({ code: 404, message: message ?? "Place not found.", status: "NOT_FOUND" })
      case "OVER_QUERY_LIMIT":
        return apiError({
          code: 429,
          message: message ?? "Quota exceeded.",
          status: "RESOURCE_EXHAUSTED",
        })
      case "REQUEST_DENIED":
        return apiError({
          code: 403,
          message: message ?? "Request denied.",
          status: "PERMISSION_DENIED",
        })
      default:
        return apiError({
          code: 500,
          message: message ?? "An unknown error occurred.",
          status: "INTERNAL",
        })
    }
  }

  private autocompleteV1(context: OperationContext): Response {
    try {
      if (
        context.request.headers.has("x-goog-fieldmask") ||
        context.query.fields !== undefined ||
        context.query.$fields !== undefined
      ) {
        throw new ValidationRequestError("Autocomplete field masks are unsupported.")
      }
      const request = parsePlacesAutocomplete(requestJson(context.body))
      const { input, includedRegionCodes, includedPrimaryTypes, sessionToken } = request
      const matchesRegion = !includedRegionCodes.length || includedRegionCodes.includes("us")
      const matchesType =
        !includedPrimaryTypes.length || includedPrimaryTypes.includes("street_address")
      const places =
        matchesRegion && matchesType
          ? autocomplete(input, this.state.corpus(), { synthesizeMissing: false })
          : []
      const suggestions = places.map((place) => {
        const legacy = prediction(place, input)
        return {
          placePrediction: {
            place: `places/${place.placeId}`,
            placeId: place.placeId,
            text: { text: legacy.description },
            structuredFormat: {
              mainText: { text: legacy.structured_formatting.main_text },
              secondaryText: { text: legacy.structured_formatting.secondary_text },
            },
            types: ["street_address"],
          },
        }
      })
      return this.noted(
        json(suggestions.length ? { suggestions } : {}),
        context,
        places[0],
        sessionToken ?? "",
      )
    } catch (error) {
      if (!(error instanceof ValidationRequestError)) throw error
      return apiError({ code: 400, message: error.message, status: "INVALID_ARGUMENT" })
    }
  }

  private detailsV1(context: OperationContext): Response {
    const mask =
      context.request.headers.get("x-goog-fieldmask") ??
      text(context.query.fields) ??
      text(context.query.$fields)
    const fields = mask?.split(",")
    if (!fields || (mask !== "*" && fields.some((field) => !PLACES_V1_FIELDS.includes(field)))) {
      return apiError({
        code: 400,
        message: "Specify a field mask containing supported Place fields.",
        status: "INVALID_ARGUMENT",
      })
    }
    const place = placeById(context.params.id ?? "", this.state.corpus())
    if (!place) return apiError({ code: 404, message: "Place not found.", status: "NOT_FOUND" })
    const formatOptions = { expandRouteNames: this.state.current().expandRouteNames }
    const result = {
      id: place.placeId,
      name: `places/${place.placeId}`,
      formattedAddress: formattedAddress(place),
      addressComponents: addressComponents(place, formatOptions).map(
        ({ long_name, short_name, types }) => ({
          longText: long_name,
          shortText: short_name,
          types,
        }),
      ),
      location: { latitude: place.lat, longitude: place.lng },
    }
    const body =
      mask === "*"
        ? result
        : Object.fromEntries(Object.entries(result).filter(([field]) => fields.includes(field)))
    return this.noted(json(body), context, place, text(context.query.sessionToken))
  }

  private validate(context: OperationContext): Response {
    let request: ReturnType<typeof parseValidateRequest>
    try {
      request = parseValidateRequest(requestJson(context.body))
    } catch (error) {
      if (!(error instanceof ValidationRequestError)) throw error
      return apiError({ code: 400, message: error.message, status: "INVALID_ARGUMENT" })
    }
    const forced = faultEffect(context.request, "usps_dpv")?.dpvConfirmation
    const dpvOverride = DPV_CODES.includes(forced as DpvConfirmation)
      ? (forced as DpvConfirmation)
      : undefined
    const outcome = validateAddress(request, this.state.corpus(), {
      ...(dpvOverride ? { dpvOverride } : {}),
    })
    // The journal gets the resolved row and the verdict class, never the address itself.
    return annotateResponse(json(outcome.body), {
      ids: {
        ...(outcome.rowId ? { addressRowId: outcome.rowId } : {}),
        verdict: outcome.verdictClass,
      },
    })
  }

  private noted(
    response: Response,
    context: OperationContext,
    place?: Place,
    session = text(context.query.sessiontoken),
  ): Response {
    const ids: Record<string, string> = {}
    if (place) ids.placeId = place.placeId
    // The session token is an opaque UUID, not an address: metadata only.
    if (session) ids.sessionToken = session
    return Object.keys(ids).length > 0 ? annotateResponse(response, { ids }) : response
  }

  private autocomplete(context: OperationContext): Response {
    const input = text(context.query.input)
    if (!input) return this.status("PlaceAutocomplete", "INVALID_REQUEST")
    const components = text(context.query.components)
    if (components !== undefined) {
      const countries = components
        .split("|")
        .map((c) => c.trim().toLowerCase())
        .filter((c) => c.startsWith("country:"))
        .map((c) => c.slice("country:".length))
      if (countries.length > 0 && !countries.includes("us")) {
        return this.noted(json({ predictions: [], status: "ZERO_RESULTS" }), context)
      }
    }
    const types = text(context.query.types)
    let places = autocomplete(input, this.state.corpus())
    if (types === "address") places = places.filter((p) => p.kind === "street_address")
    if (places.length === 0) {
      return this.noted(json({ predictions: [], status: "ZERO_RESULTS" }), context)
    }
    return this.noted(
      json({ predictions: places.map((p) => prediction(p, input)), status: "OK" }),
      context,
      places[0],
    )
  }

  private details(context: OperationContext): Response {
    const placeId = text(context.query.place_id)
    if (!placeId) return this.status("PlaceDetails", "INVALID_REQUEST")
    const fields = text(context.query.fields)
    if (unknownFields(fields).length > 0) {
      return this.status(
        "PlaceDetails",
        "INVALID_REQUEST",
        `Error while parsing 'fields' parameter: Unsupported field name '${unknownFields(fields)[0]}'. `,
      )
    }
    const place = placeById(placeId, this.state.corpus())
    if (!place) return this.noted(this.status("PlaceDetails", "NOT_FOUND"), context)
    const formatOptions = { expandRouteNames: this.state.current().expandRouteNames }
    return this.noted(
      json({
        html_attributions: [],
        result: pickFields(placeResult(place, formatOptions), fields, "all"),
        status: "OK",
      }),
      context,
      place,
    )
  }

  private geocode(context: OperationContext): Response {
    const address = text(context.query.address)
    const placeId = text(context.query.place_id)
    const components = text(context.query.components)
    const zip = components
      ?.split("|")
      .find((c) => c.startsWith("postal_code:"))
      ?.slice("postal_code:".length)
    if (!address && !placeId && !zip) return this.status("Geocode", "INVALID_REQUEST")
    const rows = this.state.corpus()
    const place = placeId
      ? placeById(placeId, rows)
      : address
        ? geocode(address, rows)
        : geocode(zip as string, rows)
    if (!place) return this.noted(json({ results: [], status: "ZERO_RESULTS" }), context)
    const full = placeResult(place, { expandRouteNames: this.state.current().expandRouteNames })
    return this.noted(
      json({
        results: [
          {
            address_components: full.address_components,
            formatted_address: full.formatted_address,
            geometry: geometry(place, true),
            place_id: place.placeId,
            types: full.types,
          },
        ],
        status: "OK",
      }),
      context,
      place,
    )
  }

  private findPlace(context: OperationContext): Response {
    const input = text(context.query.input)
    const inputtype = text(context.query.inputtype)
    if (!input || (inputtype !== "textquery" && inputtype !== "phonenumber")) {
      return this.status("FindPlaceFromText", "INVALID_REQUEST")
    }
    const fields = text(context.query.fields)
    if (unknownFields(fields).length > 0) {
      return this.status(
        "FindPlaceFromText",
        "INVALID_REQUEST",
        `Error while parsing 'fields' parameter: Unsupported field name '${unknownFields(fields)[0]}'. `,
      )
    }
    const place = inputtype === "textquery" ? findPlace(input, this.state.corpus()) : undefined
    if (!place) return this.noted(json({ candidates: [], status: "ZERO_RESULTS" }), context)
    const formatOptions = { expandRouteNames: this.state.current().expandRouteNames }
    return this.noted(
      json({
        candidates: [pickFields(placeResult(place, formatOptions), fields, ["place_id"])],
        status: "OK",
      }),
      context,
      place,
    )
  }

  private script(context: OperationContext): Response {
    const key = text(context.query.key) ?? ""
    const settings = this.state.current()
    const origin = (settings.publicUrl ?? context.url.origin).replace(/\/$/, "")
    const prefix =
      this.publicNamespace === "default"
        ? ""
        : `${this.adminPrefix}/ns/${encodeURIComponent(this.publicNamespace)}`
    const callback = text(context.query.callback) ?? null
    const safeCallback = callback && /^[A-Za-z_$][\w$.]*$/.test(callback) ? callback : null
    const authFailed = !key || (settings.keys.length > 0 && !settings.keys.includes(key))
    return new Response(
      mapsJavaScript({ base: `${origin}${prefix}`, key, authFailed, callback: safeCallback }),
      {
        status: 200,
        headers: { "content-type": "text/javascript; charset=UTF-8", ...CORS },
      },
    )
  }
}

export type { GoogleMapsRuntime, GoogleMapsRuntimeOptions } from "./runtime.js"
export { createRuntime, GOOGLE_MAPS_PRESETS } from "./runtime.js"
/** Normalized form used for address matching (lowercase, alphanumerics, single spaces). */
export { normalize }
