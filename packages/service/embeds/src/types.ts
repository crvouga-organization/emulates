export type EmbedKind = "image" | "iframe" | "script"

export type ImageFormat = "svg" | "png"

export type EmbedDefinition = {
  id: string
  host: string | null
  path: string
  kind: EmbedKind
  width: number
  height: number
  text: string
  format: ImageFormat
  backgroundColor: string
  borderColor: string
  textColor: string
  message: Record<string, unknown> | null
  targetOrigin: string
  iframeSrc: string | null
  targetSelector: string | null
  resizeSelector: string | null
  messageType: string | null
  messageTypeKey: string
  heightKey: string
}

export type EmbedInput = {
  host?: string | null
  path: string
  kind: EmbedKind
  width?: number
  height?: number
  text?: string
  format?: ImageFormat
  backgroundColor?: string
  borderColor?: string
  textColor?: string
  message?: Record<string, unknown> | null
  targetOrigin?: string
  iframeSrc?: string | null
  iframePath?: string | null
  targetSelector?: string | null
  /** Size this frame, which the page already has, and insert none. */
  resizeSelector?: string | null
  messageType?: string | null
  /** The message field compared with `messageType`. Default `type`. */
  messageTypeKey?: string
  heightKey?: string
}

export type EmbedRequestRecord = {
  id: string
  timestamp: string
  method: string
  host: string
  path: string
  query: string
  status: number
  matched: boolean
  embedId: string | null
  kind: EmbedKind | null
  contentType: string
}

export type EmbedsSettings = {
  seedDefaults?: boolean
  embeds?: readonly EmbedInput[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/
const MAX_PNG_DIMENSION = 2048
const MAX_DIMENSION = 8192

export const normalizeHost = (host: string | null | undefined): string | null => {
  if (host === null || host === undefined) return null
  const trimmed = host.trim()
  if (!trimmed) return null
  // Strip port if present (keep IPv6 brackets intact if any)
  const withoutPort = trimmed.startsWith("[")
    ? trimmed.replace(/\]:\d+$/, "]")
    : trimmed.replace(/:\d+$/, "")
  return withoutPort.toLowerCase()
}

export const normalizePath = (rawPath: string): string => {
  const trimmed = rawPath.trim()
  if (!trimmed) throw new Error("embed.path must be a non-empty string")
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? ""
  if (!withoutQuery) throw new Error("embed.path must be a non-empty string")
  const withSlash = withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`
  return withSlash.replace(/\/{2,}/g, "/")
}

export const embedStorageKey = (host: string | null, path: string): string => {
  const normalizedHost = normalizeHost(host)
  const normalizedPath = normalizePath(path)
  return normalizedHost ? `${normalizedHost}${normalizedPath}` : normalizedPath
}

const parsePositiveInt = (value: unknown, field: string, max: number): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${field} must be an integer between 1 and ${max}`)
  }
  return value
}

const parseColor = (value: unknown, field: string, fallback: string): string => {
  if (value === undefined) return fallback
  if (typeof value !== "string" || !HEX_COLOR.test(value)) {
    throw new Error(`${field} must be a 6-digit hex color like #f8fafc`)
  }
  return value.toLowerCase()
}

export const parseEmbedInput = (raw: unknown, prefix = "embed"): EmbedDefinition => {
  if (!isRecord(raw)) throw new Error(`${prefix} must be an object`)
  if (typeof raw.path !== "string" || !raw.path.trim()) {
    throw new Error(`${prefix}.path must be a non-empty string`)
  }
  const path = normalizePath(raw.path)

  let host: string | null = null
  if (raw.host !== undefined && raw.host !== null) {
    if (typeof raw.host !== "string") {
      throw new Error(`${prefix}.host must be a string or null`)
    }
    host = normalizeHost(raw.host)
  }

  if (raw.kind !== "image" && raw.kind !== "iframe" && raw.kind !== "script") {
    throw new Error(`${prefix}.kind must be "image", "iframe", or "script"`)
  }
  const kind: EmbedKind = raw.kind

  let format: ImageFormat = path.toLowerCase().endsWith(".png") ? "png" : "svg"
  if (raw.format !== undefined) {
    if (raw.format !== "svg" && raw.format !== "png") {
      throw new Error(`${prefix}.format must be "svg" or "png"`)
    }
    format = raw.format
  }

  const maxDim = kind === "image" && format === "png" ? MAX_PNG_DIMENSION : MAX_DIMENSION
  const defaultWidth = kind === "image" ? 160 : 320
  const defaultHeight = kind === "image" ? 48 : 240
  const width =
    raw.width === undefined ? defaultWidth : parsePositiveInt(raw.width, `${prefix}.width`, maxDim)
  const height =
    raw.height === undefined
      ? defaultHeight
      : parsePositiveInt(raw.height, `${prefix}.height`, maxDim)

  let text = kind === "image" ? "Verified Badge" : "Embed Widget"
  if (raw.text !== undefined) {
    if (typeof raw.text !== "string") {
      throw new Error(`${prefix}.text must be a string`)
    }
    text = raw.text
  }

  const backgroundColor = parseColor(raw.backgroundColor, `${prefix}.backgroundColor`, "#f8fafc")
  const borderColor = parseColor(raw.borderColor, `${prefix}.borderColor`, "#94a3b8")
  const textColor = parseColor(raw.textColor, `${prefix}.textColor`, "#0f172a")

  let message: Record<string, unknown> | null =
    kind === "iframe" ? { type: "RESIZE_HEIGHT", height } : null
  if (raw.message !== undefined) {
    if (raw.message === null) {
      message = null
    } else if (isRecord(raw.message)) {
      message = { ...raw.message }
    } else {
      throw new Error(`${prefix}.message must be an object or null`)
    }
  }

  let targetOrigin = "*"
  if (raw.targetOrigin !== undefined) {
    if (typeof raw.targetOrigin !== "string" || !raw.targetOrigin.trim()) {
      throw new Error(`${prefix}.targetOrigin must be a non-empty string`)
    }
    targetOrigin = raw.targetOrigin.trim()
  }

  const rawIframeSrc = raw.iframeSrc ?? raw.iframePath
  let iframeSrc: string | null = kind === "script" ? "/embed/widget.html" : null
  if (rawIframeSrc !== undefined) {
    if (rawIframeSrc === null) {
      iframeSrc = null
    } else if (typeof rawIframeSrc === "string" && rawIframeSrc.trim()) {
      iframeSrc = rawIframeSrc.trim()
    } else {
      throw new Error(`${prefix}.iframeSrc must be a non-empty string or null`)
    }
  }

  let targetSelector: string | null = null
  if (raw.targetSelector !== undefined) {
    if (raw.targetSelector === null) {
      targetSelector = null
    } else if (typeof raw.targetSelector === "string" && raw.targetSelector.trim()) {
      targetSelector = raw.targetSelector.trim()
    } else {
      throw new Error(`${prefix}.targetSelector must be a non-empty string or null`)
    }
  }

  let resizeSelector: string | null = null
  if (raw.resizeSelector !== undefined && raw.resizeSelector !== null) {
    if (typeof raw.resizeSelector !== "string" || !raw.resizeSelector.trim()) {
      throw new Error(`${prefix}.resizeSelector must be a non-empty string or null`)
    }
    if (kind !== "script") {
      throw new Error(`${prefix}.resizeSelector needs kind "script"`)
    }
    if (targetSelector !== null) {
      throw new Error(`${prefix}.resizeSelector inserts no iframe, so omit targetSelector`)
    }
    resizeSelector = raw.resizeSelector.trim()
  }

  let messageType: string | null = kind === "script" ? "RESIZE_HEIGHT" : null
  if (raw.messageType !== undefined) {
    if (raw.messageType === null) {
      messageType = null
    } else if (typeof raw.messageType === "string" && raw.messageType.trim()) {
      messageType = raw.messageType.trim()
    } else {
      throw new Error(`${prefix}.messageType must be a non-empty string or null`)
    }
  }

  let messageTypeKey = "type"
  if (raw.messageTypeKey !== undefined) {
    if (typeof raw.messageTypeKey !== "string" || !raw.messageTypeKey.trim()) {
      throw new Error(`${prefix}.messageTypeKey must be a non-empty string`)
    }
    messageTypeKey = raw.messageTypeKey.trim()
  }

  let heightKey = "height"
  if (raw.heightKey !== undefined) {
    if (typeof raw.heightKey !== "string" || !raw.heightKey.trim()) {
      throw new Error(`${prefix}.heightKey must be a non-empty string`)
    }
    heightKey = raw.heightKey.trim()
  }

  return {
    id: embedStorageKey(host, path),
    host,
    path,
    kind,
    width,
    height,
    text,
    format,
    backgroundColor,
    borderColor,
    textColor,
    message,
    targetOrigin,
    iframeSrc,
    targetSelector,
    resizeSelector,
    messageType,
    messageTypeKey,
    heightKey,
  }
}

/** Validate a boot settings payload (`--settings` / `EMULATES_SETTINGS` / fleet config). */
export const parseBootSettings = (raw: unknown): EmbedsSettings => {
  if (!isRecord(raw)) throw new Error("settings must be a JSON object")
  const parsed: EmbedsSettings = {}
  if (raw.seedDefaults !== undefined) {
    if (typeof raw.seedDefaults !== "boolean") {
      throw new Error("settings.seedDefaults must be a boolean")
    }
    parsed.seedDefaults = raw.seedDefaults
  }
  if (raw.embeds !== undefined) {
    if (!Array.isArray(raw.embeds)) {
      throw new Error("settings.embeds must be an array")
    }
    parsed.embeds = raw.embeds.map((item, index) => {
      // Validate each embed eagerly so bad fields are named at boot time.
      parseEmbedInput(item, `settings.embeds[${index}]`)
      return item as EmbedInput
    })
  }
  return parsed
}

export const DEFAULT_EMBEDS: readonly EmbedInput[] = [
  {
    path: "/badge.svg",
    kind: "image",
    format: "svg",
    width: 160,
    height: 48,
    text: "Verified Badge",
  },
  {
    path: "/embed/badge.svg",
    kind: "image",
    format: "svg",
    width: 160,
    height: 48,
    text: "Verified Badge",
  },
  {
    path: "/embed/badge.png",
    kind: "image",
    format: "png",
    width: 160,
    height: 48,
    text: "Verified Badge",
  },
  {
    path: "/embed/widget.html",
    kind: "iframe",
    width: 320,
    height: 240,
    text: "Embed Widget",
    message: { type: "RESIZE_HEIGHT", height: 240 },
  },
  {
    path: "/embed/widget.js",
    kind: "script",
    width: 320,
    height: 240,
    text: "Embed Widget",
    iframeSrc: "/embed/widget.html",
    messageType: "RESIZE_HEIGHT",
    heightKey: "height",
  },
]
