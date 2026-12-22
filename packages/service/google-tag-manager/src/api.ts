import {
  ADMIN_PREFIX,
  type APIOptions,
  annotateResponse,
  bootSqlite,
  Collection,
  createService,
  DEFAULT_NAMESPACE,
  defineOperations,
  IdSequence,
  resolveAdminPrefix,
} from "@crvouga/emulates-service"
import { document, type SupportedOperationId } from "./generated/openapi.js"
import { renderContainerScript, renderNoScriptHtml, sanitizeDataLayerName } from "./script.js"
import {
  type ConsentEntry,
  type ConsentState,
  type Container,
  type ContainerInput,
  type DataLayerPush,
  type DataLayerPushInput,
  DEFAULT_CONTAINERS,
  type Tag,
  type TagFire,
  type Trigger,
} from "./types.js"

export const GOOGLE_TAG_MANAGER_NAMESPACE = "google-tag-manager"

export type GoogleTagManagerAPIOptions = APIOptions & {
  /** Initial containers to seed in this namespace (defaults to `DEFAULT_CONTAINERS`). */
  containers?: readonly ContainerInput[]
  /** Reserved admin prefix used to build the script's push-reporting beacon URL. */
  adminPrefix?: string
  /** Public namespace name (used to attach `?namespace=` on the beacon URL when non-default). */
  publicNamespace?: string
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "cache-control": "no-store",
}

const notFoundText = (message: string) =>
  new Response(message, {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      ...CORS_HEADERS,
    },
  })

const normalizeTrigger = (trigger: Trigger): Trigger => {
  if (!trigger.id || typeof trigger.id !== "string") {
    throw new Error("trigger.id must be a non-empty string")
  }
  if (
    trigger.type !== "page_view" &&
    trigger.type !== "history_change" &&
    trigger.type !== "custom_event"
  ) {
    throw new Error(`unsupported trigger.type: ${String(trigger.type)}`)
  }
  if (
    trigger.type === "custom_event" &&
    (typeof trigger.eventName !== "string" || !trigger.eventName)
  ) {
    throw new Error("custom_event trigger requires a non-empty eventName")
  }
  return {
    id: trigger.id,
    type: trigger.type,
    ...(trigger.eventName !== undefined ? { eventName: trigger.eventName } : {}),
  }
}

const normalizeTag = (tag: Tag): Tag => {
  if (!tag.id || typeof tag.id !== "string") {
    throw new Error("tag.id must be a non-empty string")
  }
  if (tag.type !== "custom_html" && tag.type !== "ga4_event") {
    throw new Error(`unsupported tag.type: ${String(tag.type)}`)
  }
  return {
    id: tag.id,
    name: tag.name || tag.id,
    type: tag.type,
    triggerIds: Array.isArray(tag.triggerIds) ? tag.triggerIds.map(String) : [],
    ...(tag.html !== undefined ? { html: String(tag.html) } : {}),
    ...(tag.measurementId !== undefined ? { measurementId: String(tag.measurementId) } : {}),
    ...(tag.eventName !== undefined ? { eventName: String(tag.eventName) } : {}),
    ...(tag.parameters !== undefined ? { parameters: { ...tag.parameters } } : {}),
    ...(tag.firingOption !== undefined ? { firingOption: tag.firingOption } : {}),
  }
}

export class GoogleTagManagerAPI {
  readonly containers: Collection<Container>
  readonly pushes: Collection<DataLayerPush>
  readonly consents: Collection<ConsentEntry>
  readonly tagFires: Collection<TagFire>
  private readonly ids: IdSequence
  private readonly now: () => number
  private readonly initialContainers: readonly ContainerInput[]
  private readonly adminPrefix: string
  private readonly publicNamespace: string
  private readonly service: ReturnType<typeof createService>

  constructor(options: GoogleTagManagerAPIOptions = {}) {
    const sqlite = bootSqlite(options.sqlite)
    const namespace = options.namespace ?? GOOGLE_TAG_MANAGER_NAMESPACE
    this.now = options.now ?? (() => Date.now())
    this.initialContainers = options.containers ?? DEFAULT_CONTAINERS
    this.adminPrefix = resolveAdminPrefix(options.adminPrefix ?? ADMIN_PREFIX)
    this.publicNamespace = options.publicNamespace ?? DEFAULT_NAMESPACE
    this.ids = new IdSequence(sqlite, namespace)
    this.containers = new Collection<Container>(sqlite, namespace, "containers")
    this.pushes = new Collection<DataLayerPush>(sqlite, namespace, "pushes")
    this.consents = new Collection<ConsentEntry>(sqlite, namespace, "consents")
    this.tagFires = new Collection<TagFire>(sqlite, namespace, "tagFires")

    this.seedInitialContainers()

    this.service = createService({
      document,
      sqlite,
      namespace,
      now: this.now,
      notFound: () => notFoundText("Not found"),
      onError: () =>
        new Response("Internal error", {
          status: 500,
          headers: { "content-type": "text/plain; charset=utf-8", ...CORS_HEADERS },
        }),
      handlers: defineOperations<SupportedOperationId>({
        GetContainerScript: ({ request }) => {
          const url = new URL(request.url)
          const id = url.searchParams.get("id")?.trim() ?? ""
          if (!id) return notFoundText("Container not found")
          const container = this.containers.get(id)
          if (!container) return notFoundText(`Container ${id} not found`)
          const dataLayerName = sanitizeDataLayerName(url.searchParams.get("l"))
          const beaconUrl = this.buildBeaconUrl(url.origin)
          const js = renderContainerScript(container, { dataLayerName, beaconUrl })
          return annotateResponse(
            new Response(js, {
              status: 200,
              headers: {
                "content-type": "application/javascript; charset=utf-8",
                ...CORS_HEADERS,
              },
            }),
            { ids: { container: container.id } },
          )
        },
        GetNoScriptFrame: ({ request }) => {
          const url = new URL(request.url)
          const id = url.searchParams.get("id")?.trim() ?? ""
          if (!id) return notFoundText("Container not found")
          const container = this.containers.get(id)
          if (!container) return notFoundText(`Container ${id} not found`)
          const html = renderNoScriptHtml(container)
          return annotateResponse(
            new Response(html, {
              status: 200,
              headers: {
                "content-type": "text/html; charset=utf-8",
                ...CORS_HEADERS,
              },
            }),
            { ids: { container: container.id } },
          )
        },
      }),
    })
  }

  private buildBeaconUrl(origin: string): string {
    const base = `${origin}${this.adminPrefix}/pushes`
    if (this.publicNamespace && this.publicNamespace !== DEFAULT_NAMESPACE) {
      return `${base}?namespace=${encodeURIComponent(this.publicNamespace)}`
    }
    return base
  }

  private seedInitialContainers(): void {
    if (this.containers.count() > 0) return
    for (const input of this.initialContainers) {
      this.upsertContainer(input)
    }
  }

  listContainers(): Container[] {
    return this.containers.list({ order: "oldest" }).map(({ value }) => value)
  }

  getContainer(id: string): Container | undefined {
    return this.containers.get(id)
  }

  upsertContainer(input: ContainerInput): Container {
    const id = input.id?.trim()
    if (!id) throw new Error("container id is required")
    const existing = this.containers.get(id)
    const timestamp = this.now()
    const container: Container = {
      id,
      name: input.name?.trim() || existing?.name || id,
      triggers: (input.triggers ?? existing?.triggers ?? []).map(normalizeTrigger),
      tags: (input.tags ?? existing?.tags ?? []).map(normalizeTag),
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    }
    if (existing) {
      this.containers.update(id, container)
    } else {
      this.containers.insert(id, container)
    }
    return container
  }

  deleteContainer(id: string): boolean {
    return this.containers.delete(id)
  }

  recordPush(input: DataLayerPushInput): DataLayerPush {
    const containerId = input.containerId?.trim()
    if (!containerId) throw new Error("containerId is required")
    const timestamp = this.now()
    const id = this.ids.next("push")
    const sequence =
      typeof input.sequence === "number" && Number.isFinite(input.sequence)
        ? input.sequence
        : this.pushes.count() + 1
    const push: DataLayerPush = {
      id,
      containerId,
      dataLayerName: sanitizeDataLayerName(input.dataLayerName),
      sequence,
      payload: input.payload,
      event: typeof input.event === "string" ? input.event : null,
      firedTags: Array.isArray(input.firedTags) ? input.firedTags.map(String) : [],
      hadCallback: Boolean(input.hadCallback),
      timestamp,
    }
    this.pushes.insert(id, push)

    if (
      input.consent &&
      (input.consent.command === "default" || input.consent.command === "update")
    ) {
      const consentId = this.ids.next("consent")
      this.consents.insert(consentId, {
        id: consentId,
        containerId,
        command: input.consent.command,
        settings: { ...input.consent.settings },
        timestamp,
      })
    }

    if (Array.isArray(input.tagFires)) {
      for (const fire of input.tagFires) {
        const fireId = this.ids.next("fire")
        this.tagFires.insert(fireId, {
          id: fireId,
          containerId,
          tagId: String(fire.tagId),
          tagName: String(fire.tagName),
          tagType: fire.tagType,
          triggerId: String(fire.triggerId),
          event: typeof fire.event === "string" ? fire.event : push.event,
          ...(fire.payload !== undefined ? { payload: fire.payload } : {}),
          timestamp,
        })
      }
    }

    return push
  }

  listPushes(filter?: { containerId?: string; event?: string }): DataLayerPush[] {
    return this.pushes
      .list({
        order: "oldest",
        where: (row) => {
          if (filter?.containerId && row.containerId !== filter.containerId) return false
          if (filter?.event && row.event !== filter.event) return false
          return true
        },
      })
      .map(({ value }) => value)
  }

  clearPushes(): void {
    for (const { id } of this.pushes.list()) this.pushes.delete(id)
    for (const { id } of this.consents.list()) this.consents.delete(id)
    for (const { id } of this.tagFires.list()) this.tagFires.delete(id)
  }

  listConsents(containerId?: string): ConsentEntry[] {
    return this.consents
      .list({
        order: "oldest",
        where: (row) => (!containerId ? true : row.containerId === containerId),
      })
      .map(({ value }) => value)
  }

  currentConsentState(containerId?: string): ConsentState {
    const entries = this.listConsents(containerId)
    const defaults: ConsentState = {}
    const updates: ConsentState = {}
    for (const entry of entries) {
      if (entry.command === "default") {
        Object.assign(defaults, entry.settings)
      } else {
        Object.assign(updates, entry.settings)
      }
    }
    return { ...defaults, ...updates }
  }

  listTagFires(filter?: { containerId?: string; tagId?: string }): TagFire[] {
    return this.tagFires
      .list({
        order: "oldest",
        where: (row) => {
          if (filter?.containerId && row.containerId !== filter.containerId) return false
          if (filter?.tagId && row.tagId !== filter.tagId) return false
          return true
        },
      })
      .map(({ value }) => value)
  }

  fetch(request: Request): Promise<Response> {
    return this.service.fetch(request)
  }

  async reset(): Promise<void> {
    await this.service.reset()
    this.seedInitialContainers()
  }
}
