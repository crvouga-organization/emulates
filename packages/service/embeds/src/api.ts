import {
  type APIOptions,
  annotateResponse,
  bootSqlite,
  Collection,
  createService,
  defineOperations,
  IdSequence,
} from "@crvouga/emulates-service"
import { document, type SupportedOperationId } from "./generated/openapi.js"
import { renderEmbed } from "./render.js"
import {
  DEFAULT_EMBEDS,
  type EmbedDefinition,
  type EmbedInput,
  type EmbedRequestRecord,
  type EmbedsSettings,
  embedStorageKey,
  normalizeHost,
  normalizePath,
  parseEmbedInput,
} from "./types.js"

export const EMBEDS_NAMESPACE = "embeds"

export type EmbedsAPIOptions = APIOptions & {
  settings?: EmbedsSettings
  embeds?: readonly EmbedInput[]
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "cross-origin-resource-policy": "cross-origin",
}

const requestHost = (request: Request, url: URL): string => {
  const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim()
  const raw = forwarded || request.headers.get("host") || url.host || url.hostname
  return normalizeHost(raw) ?? ""
}

export class EmbedsAPI {
  readonly embeds: Collection<EmbedDefinition>
  readonly requests: Collection<EmbedRequestRecord>
  private readonly ids: IdSequence
  private readonly seedDefaults: boolean
  private readonly initialEmbeds: readonly EmbedInput[]
  private readonly service: ReturnType<typeof createService>

  constructor(options: EmbedsAPIOptions = {}) {
    const sqlite = bootSqlite(options.sqlite)
    const namespace = options.namespace ?? EMBEDS_NAMESPACE
    this.seedDefaults = options.settings?.seedDefaults ?? true
    this.initialEmbeds = [...(options.settings?.embeds ?? []), ...(options.embeds ?? [])]
    this.ids = new IdSequence(sqlite, namespace)
    this.embeds = new Collection(sqlite, namespace, "embeds")
    this.requests = new Collection(sqlite, namespace, "embed_requests")

    this.seedInitialState()

    const handleAsset = (method: "GET" | "HEAD") => {
      return ({ request, url, now }: { request: Request; url: URL; now: () => number }) => {
        const host = requestHost(request, url)
        const path = normalizePath(url.pathname)
        const embed = this.resolveEmbed(host, path)

        if (!embed) {
          const contentType = "text/plain; charset=utf-8"
          const id = this.recordRequest({
            timestamp: new Date(now()).toISOString(),
            method,
            host,
            path,
            query: url.search,
            status: 404,
            matched: false,
            embedId: null,
            kind: null,
            contentType,
          })
          return annotateResponse(
            new Response(method === "HEAD" ? null : `Embed not configured for ${path}\n`, {
              status: 404,
              headers: {
                "content-type": contentType,
                ...CORS_HEADERS,
              },
            }),
            { ids: { request: id } },
          )
        }

        const rendered = renderEmbed(embed)
        const id = this.recordRequest({
          timestamp: new Date(now()).toISOString(),
          method,
          host,
          path,
          query: url.search,
          status: 200,
          matched: true,
          embedId: embed.id,
          kind: embed.kind,
          contentType: rendered.contentType,
        })
        const bytes =
          typeof rendered.body === "string"
            ? new TextEncoder().encode(rendered.body)
            : rendered.body
        return annotateResponse(
          new Response(method === "HEAD" ? null : bytes.slice(), {
            status: 200,
            headers: {
              "content-type": rendered.contentType,
              "content-length": String(bytes.byteLength),
              "cache-control": "no-store",
              ...CORS_HEADERS,
            },
          }),
          { ids: { embed: embed.id, request: id } },
        )
      }
    }

    this.service = createService({
      document,
      sqlite,
      namespace,
      now: options.now,
      notFound: (request) => {
        const url = new URL(request.url)
        return new Response(`Embed not configured for ${url.pathname}\n`, {
          status: 404,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            ...CORS_HEADERS,
          },
        })
      },
      onError: () =>
        new Response("Internal embed emulator error\n", {
          status: 500,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            ...CORS_HEADERS,
          },
        }),
      handlers: defineOperations<SupportedOperationId>({
        GetEmbed: handleAsset("GET"),
        HeadEmbed: handleAsset("HEAD"),
        OptionsEmbed: () =>
          new Response(null, {
            status: 204,
            headers: {
              ...CORS_HEADERS,
              "access-control-allow-methods": "GET, HEAD, OPTIONS",
              "access-control-allow-headers": "*",
              "access-control-max-age": "86400",
            },
          }),
      }),
    })
  }

  private seedInitialState(): void {
    if (this.embeds.count() > 0) return
    if (this.seedDefaults) {
      for (const item of DEFAULT_EMBEDS) {
        this.upsertEmbed(item)
      }
    }
    for (const item of this.initialEmbeds) {
      this.upsertEmbed(item)
    }
  }

  private recordRequest(record: Omit<EmbedRequestRecord, "id">): string {
    const id = this.ids.next("req")
    this.requests.insert(id, { id, ...record })
    return id
  }

  resolveEmbed(host: string | null, path: string): EmbedDefinition | undefined {
    const normalizedPath = normalizePath(path)
    const normalizedHost = normalizeHost(host)
    if (normalizedHost) {
      const exact = this.embeds.get(embedStorageKey(normalizedHost, normalizedPath))
      if (exact) return exact
    }
    return this.embeds.get(embedStorageKey(null, normalizedPath))
  }

  listEmbeds(): EmbedDefinition[] {
    return this.embeds.list({ order: "oldest" }).map((entry) => entry.value)
  }

  upsertEmbed(input: EmbedInput | unknown): EmbedDefinition {
    const def = parseEmbedInput(input)
    this.embeds.insert(def.id, def)
    return def
  }

  upsertEmbeds(inputs: readonly (EmbedInput | unknown)[], replace = false): EmbedDefinition[] {
    const parsed = inputs.map((item, index) => parseEmbedInput(item, `embeds[${index}]`))
    if (replace) this.clearEmbeds()
    for (const def of parsed) {
      this.embeds.insert(def.id, def)
    }
    return this.listEmbeds()
  }

  removeEmbed(path: string, host?: string | null): boolean {
    const key = embedStorageKey(host ?? null, path)
    if (!this.embeds.get(key)) return false
    this.embeds.delete(key)
    return true
  }

  clearEmbeds(): number {
    const existing = this.embeds.list()
    for (const item of existing) {
      this.embeds.delete(item.id)
    }
    return existing.length
  }

  listRequests(filter?: { host?: string | null; path?: string | null }): EmbedRequestRecord[] {
    const normalizedHost = filter?.host ? normalizeHost(filter.host) : null
    const normalizedPath = filter?.path ? normalizePath(filter.path) : null
    return this.requests
      .list({ order: "oldest" })
      .map((entry) => entry.value)
      .filter((entry) => {
        if (normalizedHost && entry.host !== normalizedHost) return false
        if (normalizedPath && entry.path !== normalizedPath) return false
        return true
      })
  }

  clearRequests(): number {
    const existing = this.requests.list()
    for (const item of existing) {
      this.requests.delete(item.id)
    }
    return existing.length
  }

  fetch(request: Request): Promise<Response> {
    return this.service.fetch(request)
  }

  async reset(): Promise<void> {
    await this.service.reset()
    this.seedInitialState()
  }
}
