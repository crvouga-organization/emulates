/**
 * Static security headers, CSP rules, and redirects for the Cloudflare Workers Static Assets docs
 * build (`dist/_headers` and `dist/_redirects`), plus build-time `<meta>` CSP rewriting.
 */

import { IDENTITY, REPO_GUIDES } from "./content.ts"
import { guideSlug } from "./guides.ts"

/** Headers every docs response carries alongside Content-Security-Policy. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  // The UI catalog at /storybook/ frames the site's own pages; no other origin may.
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
}

/**
 * Framing policy enforced via the HTTP response header in `_headers`. Browsers ignore
 * `frame-ancestors` in `<meta http-equiv="content-security-policy">`, so it is delivered here
 * while each HTML page carries its own build-hashed `script-src` policy in `<meta>`.
 */
export const FRAME_ANCESTORS_CSP = "frame-ancestors 'self'"

/**
 * Directives every page's `<meta>` CSP adds to the `script-src` and `style-src` Astro hashes per
 * page. `frame-ancestors` stays in the HTTP header (`FRAME_ANCESTORS_CSP`) above.
 */
export const PAGE_CSP_DIRECTIVES = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-src 'none'",
] as const

/** Where the UI catalog (sites/storybook) is published inside the site. */
export const STORYBOOK_PATH = "/storybook"

/**
 * The UI catalog's policy. Storybook's manager and preview run inline and generated scripts, and
 * each story draws an emulator page in a same-origin frame (srcdoc) that inherits this policy and
 * runs that page's own inline scripts and styles. Nothing on these pages reads input from a URL.
 */
export const STORYBOOK_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline' https:",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data: https:",
  "connect-src 'self'",
  "frame-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join("; ")

const GITHUB_DOCS = `${IDENTITY.home}/blob/main/docs`

/** Permanent redirects emitted to `dist/_redirects` (and configured in Astro for dev). */
export const DOCS_REDIRECTS: Readonly<Record<string, string>> = {
  "/docs/infrastructure-mocks": `${GITHUB_DOCS}/INFRASTRUCTURE_EMULATORS.md`,
  "/docs/infrastructure-mocks.md": `${GITHUB_DOCS}/INFRASTRUCTURE_EMULATORS.md`,
  "/docs/emulates-testcontainers-localstack": "/docs/why",
  "/docs/emulates-testcontainers-localstack.md": "/docs/why.md",
  "/why": "/docs/why",
  "/tour": "/docs",
  // Maintainer notes are read on GitHub.
  ...Object.fromEntries(
    REPO_GUIDES.flatMap((file) => {
      const to = `${GITHUB_DOCS}/${file}.md`
      return [
        [`/docs/${guideSlug(file)}`, to],
        [`/docs/${guideSlug(file)}.md`, to],
      ]
    }),
  ),
  // Category pages live at /categories/<slug>; the bare prefix is the catalog.
  "/categories": "/services",
}

/**
 * Live examples (emulator UIs, the admin UI, the notifications harness, the example app) add
 * their own `<style>` elements at runtime, which no build-time hash can cover, and a hash in
 * `style-src` makes browsers ignore `'unsafe-inline'`. So `style-src` drops Astro's hashes and
 * allows inline styles; `script-src` keeps its hashes.
 */
export function allowRuntimeStyles(csp: string): string {
  return csp.replace(/(^|;)\s*style-src\s[^;]*/g, "$1 style-src 'self' 'unsafe-inline'").trim()
}

const META_CSP_RE =
  /(<meta\b[^>]*\bhttp-equiv=["']content-security-policy["'][^>]*\bcontent=)(?:"([^"]*)"|'([^']*)')/i

/** Extract a page's `<meta http-equiv="content-security-policy">` value, if present. */
export function extractMetaCsp(html: string): string | undefined {
  const match = META_CSP_RE.exec(html)
  return match?.[2] ?? match?.[3]
}

/** Rewrite a prerendered page's `<meta>` CSP to allow runtime `<style>` tags while keeping script hashes. */
export function rewriteMetaCsp(html: string, connectOrigin?: string): string {
  return html.replace(
    META_CSP_RE,
    (_full, prefix: string, doubleQuoted: string | undefined, singleQuoted: string | undefined) => {
      const quote = doubleQuoted !== undefined ? '"' : "'"
      const content = doubleQuoted ?? singleQuoted ?? ""
      const policy = allowRuntimeStyles(content)
      // Only /fleet may reach the fleet management API.
      const result = connectOrigin
        ? policy.replace("connect-src 'self'", `connect-src 'self' ${connectOrigin}`)
        : policy
      return `${prefix}${quote}${result}${quote}`
    },
  )
}

/** Cloudflare Workers Static Assets `_headers` file. */
export function renderHeadersFile(): string {
  const globalHeaders = [
    ...Object.entries(SECURITY_HEADERS).map(([name, value]) => `  ${name}: ${value}`),
    `  Content-Security-Policy: ${FRAME_ANCESTORS_CSP}`,
  ].join("\n")
  const storybookRule = (pattern: string) =>
    `${pattern}\n  ! Content-Security-Policy\n  Content-Security-Policy: ${STORYBOOK_CSP}`
  return [
    `/*\n${globalHeaders}`,
    "/_astro/*\n  Cache-Control: public, max-age=31536000, immutable",
    "/tcp/*\n  Cache-Control: public, max-age=31536000, immutable",
    storybookRule(STORYBOOK_PATH),
    storybookRule(`${STORYBOOK_PATH}/*`),
    "/health.json\n  Cache-Control: no-store",
  ]
    .join("\n\n")
    .concat("\n")
}

/** Cloudflare Workers Static Assets `_redirects` file. */
export function renderRedirectsFile(): string {
  return Object.entries(DOCS_REDIRECTS)
    .map(([from, to]) => `${from} ${to} 301`)
    .join("\n")
    .concat("\n")
}

/** Match a Cloudflare `_headers` file against a request pathname (exact and `/*` splat rules). */
export function matchHeadersFile(contents: string, url: string): Record<string, string> {
  const path = (url.split(/[?#]/, 1)[0] ?? "/") || "/"
  const headers = new Map<string, { name: string; value: string }>()
  let active = false
  for (const rawLine of contents.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    if (!/^\s/.test(rawLine)) {
      active = matchesPattern(trimmed, path)
      continue
    }
    if (!active) continue
    if (trimmed.startsWith("!")) {
      headers.delete(trimmed.slice(1).trim().toLowerCase())
      continue
    }
    const colon = trimmed.indexOf(":")
    if (colon === -1) continue
    const name = trimmed.slice(0, colon).trim()
    const value = trimmed.slice(colon + 1).trim()
    const key = name.toLowerCase()
    const existing = headers.get(key)
    headers.set(key, { name, value: existing ? `${existing.value}, ${value}` : value })
  }
  return Object.fromEntries([...headers.values()].map(({ name, value }) => [name, value]))
}

function matchesPattern(pattern: string, path: string): boolean {
  if (pattern === "/*") return true
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1)
    return path.startsWith(prefix)
  }
  return path === pattern
}
