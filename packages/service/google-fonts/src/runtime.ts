import {
  type AdminRoutes,
  createRuntime as createServiceRuntime,
  type FaultPreset,
  type RuntimeOptions,
  type ServiceRuntime,
} from "@crvouga/emulates-service"
import { GOOGLE_FONTS_NAMESPACE, GoogleFontsAPI } from "./api.js"
import type { FontFamilyInput, GoogleFontsSettings } from "./catalog.js"
import { document } from "./generated/openapi.js"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const json = (status: number, body: unknown): Response => Response.json(body, { status })
const adminError = (status: number, message: string): Response => json(status, { error: message })

/**
 * Delay and failure presets for testing fallback fonts and network degradation.
 * Apply with `POST /__admin/faults {"preset": "<name>"}` or `runtime.applyPreset("<name>")`.
 */
export const GOOGLE_FONTS_PRESETS: Record<string, FaultPreset> = {
  slow_fonts: {
    description: "Delay WOFF2 font file responses by 500ms to test font-display fallback behavior",
    rules: [{ operationId: "GetFontFile", delay: 500 }],
  },
  slow_stylesheet: {
    description: "Delay CSS2 and CSS v1 stylesheet responses by 500ms",
    rules: [
      { operationId: "GetCss2", delay: 500 },
      { operationId: "GetCss", delay: 500 },
    ],
  },
  font_unavailable: {
    description: "Answer 503 for WOFF2 font files so the page falls back to system fonts",
    rules: [
      {
        operationId: "GetFontFile",
        status: 503,
        body: "Font file temporarily unavailable",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      },
    ],
  },
  stylesheet_unavailable: {
    description: "Answer 503 for CSS2 and CSS v1 stylesheets so fallback fonts render",
    rules: [
      {
        operationId: "GetCss2",
        status: 503,
        body: "Google Fonts stylesheet temporarily unavailable",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      },
      {
        operationId: "GetCss",
        status: 503,
        body: "Google Fonts stylesheet temporarily unavailable",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      },
    ],
  },
  font_timeout: {
    description: "Drop the connection on WOFF2 font downloads",
    rules: [{ operationId: "GetFontFile", drop: true }],
  },
  rate_limited: {
    description: "Return 429 Too Many Requests on stylesheet and font file requests",
    rules: [
      {
        operationId: "GetCss2",
        status: 429,
        body: "Too Many Requests",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
          "retry-after": "1",
        },
      },
      {
        operationId: "GetCss",
        status: 429,
        body: "Too Many Requests",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
          "retry-after": "1",
        },
      },
      {
        operationId: "GetFontFile",
        status: 429,
        body: "Too Many Requests",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
          "retry-after": "1",
        },
      },
    ],
  },
}

/** Validate a boot settings payload (`--settings` / `EMULATES_SETTINGS` / fleet config). */
export const parseBootSettings = (raw: unknown): Partial<GoogleFontsSettings> => {
  if (!isRecord(raw)) throw new Error("settings must be a JSON object")
  const patch: Partial<GoogleFontsSettings> = {}
  if (raw.allowStandIns !== undefined) {
    if (typeof raw.allowStandIns !== "boolean") {
      throw new Error("settings.allowStandIns must be a boolean")
    }
    patch.allowStandIns = raw.allowStandIns
  }
  if (raw.staticBaseUrl !== undefined) {
    if (raw.staticBaseUrl !== null && typeof raw.staticBaseUrl !== "string") {
      throw new Error("settings.staticBaseUrl must be a string or null")
    }
    patch.staticBaseUrl = raw.staticBaseUrl
  }
  return patch
}

const adminRoutes = (runtime: ServiceRuntime<GoogleFontsAPI>): AdminRoutes => ({
  "GET /settings": ({ namespace }) => json(200, runtime.instance(namespace).currentSettings()),
  "PUT /settings": ({ body, namespace }) => {
    try {
      const patch = parseBootSettings(body)
      return json(200, runtime.instance(namespace).updateSettings(patch))
    } catch (error) {
      return adminError(400, (error as Error).message)
    }
  },
  "GET /families": ({ namespace }) =>
    json(200, { families: runtime.instance(namespace).listFamilies() }),
  "POST /families": ({ body, namespace }) => {
    if (!isRecord(body) || typeof body.name !== "string" || !body.name.trim()) {
      return adminError(400, "name is required")
    }
    const input: FontFamilyInput = {
      name: body.name,
      ...(typeof body.version === "string" ? { version: body.version } : {}),
      ...(Array.isArray(body.weights)
        ? { weights: body.weights.map(Number).filter((n) => Number.isFinite(n)) }
        : {}),
      ...(typeof body.minWeight === "number" ? { minWeight: body.minWeight } : {}),
      ...(typeof body.maxWeight === "number" ? { maxWeight: body.maxWeight } : {}),
      ...(typeof body.italic === "boolean" ? { italic: body.italic } : {}),
      ...(typeof body.variable === "boolean" ? { variable: body.variable } : {}),
      ...(Array.isArray(body.subsets) ? { subsets: body.subsets.map(String) } : {}),
    }
    try {
      const created = runtime.instance(namespace).upsertFamily(input)
      return json(201, created)
    } catch (error) {
      return adminError(400, (error as Error).message)
    }
  },
  "DELETE /families/:slug": ({ namespace, params }) => {
    const slug = params.slug ?? ""
    const removed = runtime.instance(namespace).removeFamily(slug)
    return removed ? json(200, { deleted: true, slug }) : adminError(404, "family not found")
  },
})

export type GoogleFontsRuntime = ServiceRuntime<GoogleFontsAPI>

export type GoogleFontsRuntimeOptions = Pick<
  RuntimeOptions<GoogleFontsAPI>,
  "sqlite" | "clock" | "seed" | "adminPrefix" | "adminKey" | "adminControls" | "onLog"
> & {
  settings?: Partial<GoogleFontsSettings>
  families?: readonly FontFamilyInput[]
}

export const createRuntime = ({
  settings,
  families,
  ...options
}: GoogleFontsRuntimeOptions = {}): GoogleFontsRuntime =>
  createServiceRuntime<GoogleFontsAPI>({
    ...options,
    name: GOOGLE_FONTS_NAMESPACE,
    document,
    state: [{ name: "families" }, { name: "settings" }],
    presets: GOOGLE_FONTS_PRESETS,
    admin: adminRoutes,
    create: ({ sqlite, namespace, clock }) =>
      new GoogleFontsAPI({
        sqlite,
        namespace,
        now: clock.now,
        ...(settings ? { settings } : {}),
        ...(families ? { families } : {}),
      }),
  })
