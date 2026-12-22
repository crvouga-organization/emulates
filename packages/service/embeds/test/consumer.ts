import { inflateSync } from "node:zlib"

export type EmbedTransport = (request: Request) => Promise<Response>

export type LoadedImage = {
  status: number
  contentType: string
  corsOrigin: string | null
  width: number | null
  height: number | null
  bytes: Uint8Array
  text: string | null
  pngValid?: boolean
}

export type SimulatedIframe = {
  src: string
  title: string
  width: string
  height: string
  style: Record<string, string>
  attributes: Record<string, string>
  contentWindow: Record<string, never>
  setAttribute(name: string, value: string): void
}

export type LoadedWidget = {
  scriptStatus: number
  iframeStatus: number | null
  iframe: SimulatedIframe | null
  insertedInto: "target" | "afterScript" | "body" | null
  postedMessages: Array<{ data: unknown; targetOrigin: string }>
}

const readUint32BE = (bytes: Uint8Array, offset: number): number =>
  (((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0)) >>>
  0

export const parsePngMetadata = (
  bytes: Uint8Array,
): { valid: boolean; width: number; height: number; decompressedBytes: number } => {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10]
  if (bytes.length < 33 || !signature.every((b, i) => bytes[i] === b)) {
    return { valid: false, width: 0, height: 0, decompressedBytes: 0 }
  }
  const ihdrType = new TextDecoder().decode(bytes.subarray(12, 16))
  if (ihdrType !== "IHDR") {
    return { valid: false, width: 0, height: 0, decompressedBytes: 0 }
  }
  const width = readUint32BE(bytes, 16)
  const height = readUint32BE(bytes, 20)

  // Walk chunks to find IDAT and IEND and verify zlib payload inflates cleanly
  let offset = 8
  let idatData: Uint8Array | null = null
  let sawIend = false
  while (offset + 12 <= bytes.length) {
    const length = readUint32BE(bytes, offset)
    const type = new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8))
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > bytes.length) break
    if (type === "IDAT") {
      idatData = bytes.subarray(dataStart, dataEnd)
    } else if (type === "IEND") {
      sawIend = true
      break
    }
    offset = dataEnd + 4
  }
  if (!idatData || !sawIend) {
    return { valid: false, width, height, decompressedBytes: 0 }
  }
  const inflated = inflateSync(idatData)
  const expectedBytes = height * (1 + width * 3)
  return {
    valid: inflated.byteLength === expectedBytes,
    width,
    height,
    decompressedBytes: inflated.byteLength,
  }
}

export const parseSvgDimensions = (
  svg: string,
): { width: number | null; height: number | null } => {
  const widthMatch = /\bwidth="(\d+)"/.exec(svg)
  const heightMatch = /\bheight="(\d+)"/.exec(svg)
  return {
    width: widthMatch ? Number(widthMatch[1]) : null,
    height: heightMatch ? Number(heightMatch[1]) : null,
  }
}

/**
 * Consumer helper simulating a browser page loading third-party `<img>`, `<iframe>`,
 * and `<script>` embeds routed to the emulator.
 */
export class EmbedPageConsumer {
  constructor(
    private readonly baseUrl: string,
    private readonly transport: EmbedTransport = (request) => fetch(request),
  ) {}

  private makeRequest(
    path: string,
    options?: { host?: string; method?: string; headers?: Record<string, string> },
  ): Request {
    const url = /^https?:\/\//i.test(path)
      ? path
      : `${this.baseUrl.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`
    const headers = new Headers(options?.headers)
    if (options?.host) headers.set("host", options.host)
    return new Request(url, { method: options?.method ?? "GET", headers })
  }

  async loadImage(path: string, options?: { host?: string }): Promise<LoadedImage> {
    const response = await this.transport(this.makeRequest(path, options))
    const contentType = response.headers.get("content-type") ?? ""
    const corsOrigin = response.headers.get("access-control-allow-origin")
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (response.status !== 200) {
      return {
        status: response.status,
        contentType,
        corsOrigin,
        width: null,
        height: null,
        bytes,
        text: new TextDecoder().decode(bytes),
      }
    }
    if (contentType.includes("image/png")) {
      const meta = parsePngMetadata(bytes)
      return {
        status: response.status,
        contentType,
        corsOrigin,
        width: meta.width,
        height: meta.height,
        bytes,
        text: null,
        pngValid: meta.valid,
      }
    }
    const text = new TextDecoder().decode(bytes)
    const dims = parseSvgDimensions(text)
    return {
      status: response.status,
      contentType,
      corsOrigin,
      width: dims.width,
      height: dims.height,
      bytes,
      text,
    }
  }

  /**
   * Fetch an iframe HTML document and execute its inline `<script>` to observe
   * the `window.parent.postMessage(payload, origin)` call.
   */
  async loadIframe(
    path: string,
    options?: { host?: string },
  ): Promise<{
    status: number
    contentType: string
    html: string
    postedMessages: Array<{ data: unknown; targetOrigin: string }>
  }> {
    const response = await this.transport(this.makeRequest(path, options))
    const contentType = response.headers.get("content-type") ?? ""
    const html = await response.text()
    const postedMessages: Array<{ data: unknown; targetOrigin: string }> = []
    if (response.status === 200) {
      const scriptMatch = /<script>([\s\S]*?)<\/script>/i.exec(html)
      if (scriptMatch?.[1]) {
        const fakeWindow = {
          parent: {
            postMessage(data: unknown, targetOrigin: string) {
              postedMessages.push({ data, targetOrigin })
            },
          },
          addEventListener(_event: string, _fn: () => void) {
            // readyState is "complete" so notify() already ran synchronously.
          },
        }
        const fakeDocument = {
          readyState: "complete",
          addEventListener(_event: string, _fn: () => void) {},
        }
        const runner = new Function("window", "document", scriptMatch[1])
        runner(fakeWindow, fakeDocument)
      }
    }
    return { status: response.status, contentType, html, postedMessages }
  }

  /**
   * Fetch a loader `<script>`, execute it against a minimal DOM harness, load the
   * injected iframe URL, and forward the iframe's `postMessage` back to the host page's
   * `message` listener to verify automatic iframe resizing.
   */
  async loadScriptWidget(
    scriptPath: string,
    options?: { host?: string; hasTargetSelector?: string },
  ): Promise<LoadedWidget> {
    const scriptUrl = /^https?:\/\//i.test(scriptPath)
      ? scriptPath
      : `${this.baseUrl.replace(/\/$/, "")}${scriptPath.startsWith("/") ? scriptPath : `/${scriptPath}`}`
    const scriptRes = await this.transport(this.makeRequest(scriptPath, options))
    if (scriptRes.status !== 200) {
      return {
        scriptStatus: scriptRes.status,
        iframeStatus: null,
        iframe: null,
        insertedInto: null,
        postedMessages: [],
      }
    }
    const scriptBody = await scriptRes.text()

    let createdIframe: SimulatedIframe | null = null
    let insertedInto: "target" | "afterScript" | "body" | null = null
    const messageListeners: Array<(event: { data: unknown; source?: unknown }) => void> = []

    const fakeWindow = {
      location: { href: scriptUrl },
      addEventListener(event: string, listener: (e: { data: unknown; source?: unknown }) => void) {
        if (event === "message") messageListeners.push(listener)
      },
    }

    const fakeDocument = {
      currentScript: {
        src: scriptUrl,
        nextSibling: null,
        parentNode: {
          insertBefore(node: SimulatedIframe) {
            createdIframe = node
            insertedInto = "afterScript"
          },
        },
      },
      body: {
        appendChild(node: SimulatedIframe) {
          createdIframe = node
          insertedInto = "body"
        },
      },
      querySelector(selector: string) {
        if (options?.hasTargetSelector && selector === options.hasTargetSelector) {
          return {
            appendChild(node: SimulatedIframe) {
              createdIframe = node
              insertedInto = "target"
            },
          }
        }
        return null
      },
      createElement(tag: string): SimulatedIframe {
        if (tag !== "iframe") throw new Error(`unexpected tag ${tag}`)
        const node: SimulatedIframe = {
          src: "",
          title: "",
          width: "",
          height: "",
          style: {},
          attributes: {},
          contentWindow: {},
          setAttribute(name: string, value: string) {
            this.attributes[name] = value
          },
        }
        return node
      },
    }

    const runner = new Function("window", "document", scriptBody)
    runner(fakeWindow, fakeDocument)

    const iframe = createdIframe as SimulatedIframe | null
    if (!iframe) {
      return {
        scriptStatus: scriptRes.status,
        iframeStatus: null,
        iframe: null,
        insertedInto,
        postedMessages: [],
      }
    }

    const iframeRes = await this.loadIframe(iframe.src, {
      ...(options?.host ? { host: options.host } : {}),
    })
    for (const msg of iframeRes.postedMessages) {
      for (const listener of messageListeners) {
        listener({ data: msg.data, source: iframe.contentWindow })
      }
    }

    return {
      scriptStatus: scriptRes.status,
      iframeStatus: iframeRes.status,
      iframe,
      insertedInto,
      postedMessages: iframeRes.postedMessages,
    }
  }
}
