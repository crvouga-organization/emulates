import type {
  ConsentEntry,
  ConsentState,
  Container,
  ContainerInput,
  DataLayerPush,
  TagFire,
} from "../src/index.js"

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type SimulatedElement = {
  tagName: string
  attributes: Record<string, string>
  innerHTML: string
  children: SimulatedElement[]
  setAttribute(name: string, value: string): void
  appendChild(child: SimulatedElement): SimulatedElement
}

export type SimulatedDocument = {
  readyState: "loading" | "interactive" | "complete"
  body: SimulatedElement
  head: SimulatedElement
  listeners: Record<string, Array<() => void>>
  createElement(tagName: string): SimulatedElement
  addEventListener(type: string, listener: () => void): void
  dispatchEvent(type: string): void
}

export type GtmWindowInstance = {
  containerId: string
  dataLayerName: string
  loaded: boolean
  pushes: Array<{
    containerId: string
    dataLayerName: string
    sequence: number
    payload: unknown
    event: string | null
    firedTags: string[]
    hadCallback: boolean
  }>
  firedTags: Array<{
    tagId: string
    tagName: string
    tagType: string
    triggerId: string
    event: string | null
    payload?: Record<string, unknown>
  }>
  consent: {
    defaults: ConsentState[]
    updates: ConsentState[]
    current: ConsentState
  }
  dataLayer: {
    name: string
    get(key: string): unknown
    set(key: string, value: unknown): void
    reset(): void
  }
  flush(): Promise<void>
}

export type SimulatedWindow = Record<string, unknown> & {
  fetch: FetchLike
  google_tag_manager?: Record<string, GtmWindowInstance>
  listeners: Record<string, Array<() => void>>
  addEventListener(type: string, listener: () => void): void
  dispatchEvent(type: string): void
}

const createElement = (tagName: string): SimulatedElement => ({
  tagName: tagName.toUpperCase(),
  attributes: {},
  innerHTML: "",
  children: [],
  setAttribute(name: string, value: string) {
    this.attributes[name] = value
  },
  appendChild(child: SimulatedElement) {
    this.children.push(child)
    return child
  },
})

export const createSimulatedBrowser = (
  fetcher: FetchLike,
  options: { readyState?: "loading" | "interactive" | "complete" } = {},
): { window: SimulatedWindow; document: SimulatedDocument } => {
  const docListeners: Record<string, Array<() => void>> = {}
  const winListeners: Record<string, Array<() => void>> = {}
  const document: SimulatedDocument = {
    readyState: options.readyState ?? "complete",
    body: createElement("body"),
    head: createElement("head"),
    listeners: docListeners,
    createElement,
    addEventListener(type: string, listener: () => void) {
      docListeners[type] = docListeners[type] ?? []
      docListeners[type].push(listener)
    },
    dispatchEvent(type: string) {
      for (const listener of docListeners[type] ?? []) listener()
    },
  }
  const window: SimulatedWindow = {
    fetch: fetcher,
    listeners: winListeners,
    addEventListener(type: string, listener: () => void) {
      winListeners[type] = winListeners[type] ?? []
      winListeners[type].push(listener)
    },
    dispatchEvent(type: string) {
      for (const listener of winListeners[type] ?? []) listener()
    },
  }
  return { window, document }
}

/**
 * Consumer client mirroring a web application loading Google Tag Manager (`gtm.js` / `ns.html`)
 * plus test helpers for inspecting recorded pushes, consent state, and tag fires.
 */
export class GtmConsumer {
  readonly baseUrl: string
  private readonly fetcher: FetchLike
  private readonly defaultHeaders: Record<string, string>

  constructor(
    baseUrl: string,
    fetcher: FetchLike = (input, init) => fetch(input, init),
    defaultHeaders: Record<string, string> = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, "")
    this.fetcher = fetcher
    this.defaultHeaders = defaultHeaders
  }

  private request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(this.defaultHeaders)
    if (init.headers) {
      for (const [k, v] of new Headers(init.headers)) headers.set(k, v)
    }
    return this.fetcher(`${this.baseUrl}${path}`, { ...init, headers })
  }

  async fetchContainerScript(id: string, dataLayerName?: string): Promise<Response> {
    const params = new URLSearchParams({ id })
    if (dataLayerName) params.set("l", dataLayerName)
    return this.request(`/gtm.js?${params.toString()}`)
  }

  async fetchNoScriptFrame(id: string): Promise<Response> {
    const params = new URLSearchParams({ id })
    return this.request(`/ns.html?${params.toString()}`)
  }

  /**
   * Fetches `/gtm.js` and executes it inside the given simulated browser environment,
   * returning the HTTP response status and body.
   */
  async loadContainerInBrowser(
    browser: { window: SimulatedWindow; document: SimulatedDocument },
    id: string,
    options: { dataLayerName?: string; pushSnippetStart?: boolean } = {},
  ): Promise<{ status: number; script: string }> {
    const dlName = options.dataLayerName ?? "dataLayer"
    if (options.pushSnippetStart) {
      const existing = (browser.window[dlName] as unknown[] | undefined) ?? []
      browser.window[dlName] = existing
      existing.push({ "gtm.start": Date.now(), event: "gtm.js" })
    }
    const response = await this.fetchContainerScript(id, options.dataLayerName)
    const script = await response.text()
    if (response.status === 200) {
      const runner = new Function("window", "document", "fetch", script)
      runner(browser.window, browser.document, browser.window.fetch)
    }
    return { status: response.status, script }
  }

  async upsertContainer(container: ContainerInput): Promise<Container> {
    const response = await this.request("/__admin/containers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(container),
    })
    if (!response.ok) {
      throw new Error(`Failed to upsert container: ${response.status} ${await response.text()}`)
    }
    return (await response.json()) as Container
  }

  async readPushes(filter?: { containerId?: string; event?: string }): Promise<DataLayerPush[]> {
    const params = new URLSearchParams()
    if (filter?.containerId) params.set("containerId", filter.containerId)
    if (filter?.event) params.set("event", filter.event)
    const qs = params.toString()
    const response = await this.request(`/__admin/pushes${qs ? `?${qs}` : ""}`)
    const data = (await response.json()) as { pushes: DataLayerPush[] }
    return data.pushes
  }

  async readConsent(
    containerId?: string,
  ): Promise<{ entries: ConsentEntry[]; current: ConsentState }> {
    const qs = containerId ? `?containerId=${encodeURIComponent(containerId)}` : ""
    const response = await this.request(`/__admin/consent${qs}`)
    return (await response.json()) as { entries: ConsentEntry[]; current: ConsentState }
  }

  async readTagFires(filter?: { containerId?: string; tagId?: string }): Promise<TagFire[]> {
    const params = new URLSearchParams()
    if (filter?.containerId) params.set("containerId", filter.containerId)
    if (filter?.tagId) params.set("tagId", filter.tagId)
    const qs = params.toString()
    const response = await this.request(`/__admin/tag-fires${qs ? `?${qs}` : ""}`)
    const data = (await response.json()) as { tagFires: TagFire[] }
    return data.tagFires
  }
}
