/**
 * The HTML document around every page emulates serves as a string: an emulator's sign-in,
 * consent or pairing page, an inspector, a report, a harness. One function, so every one of them
 * has the same head (charset, viewport, color scheme, title suffix, the puzzle piece favicon), the same
 * stylesheet, the same theme switch and the same way of starting a prebuilt client bundle.
 *
 * Framework-free and DOM-free: it runs in any runtime, on the request path, and pulls in neither
 * React nor the stylesheet. The caller passes the markup (`renderPage` from
 * `@crvouga/emulates-ui/react/server` renders it with React) and the CSS (`EMULATES_CSS`
 * from `@crvouga/emulates-ui/styles`, or a URL the page links to).
 */
import { EMULATES, MARK_FONT_FAMILY } from "./brand.js"
import { THEME_SCRIPT } from "./theme-preference.js"

export type DocumentTheme = "system" | "light" | "dark"

/** A prebuilt browser bundle (see packages/ui/scripts/bundle.ts) and how to start it. */
export type DocumentScript = {
  /** The trusted bundle's source: the string `scripts/bundle.ts` emits. */
  source: string
  /**
   * The global function the bundle defines that starts the page, called as
   * `call(document.getElementById(rootId), props)` once the bundle has run. Example:
   * `"EmulatesOAuth.mountConsent"`.
   */
  call: string
  /** JSON-serializable; it is embedded in the page, so never put a secret here. */
  props?: unknown
}

export type DocumentOptions = {
  /** The page's own title; " · emulates" is appended. */
  title: string
  /**
   * Trusted HTML for the root element: server-rendered HTML, which works without JavaScript (forms
   * post natively). A `script` hydrates it, or renders into an empty root.
   */
  body?: string
  /** The trusted stylesheet: `EMULATES_CSS` inlined, or `{ href }` to link a served copy. */
  css: string | { href: string }
  /** Extra trusted markup for `<head>` (meta tags, a page-specific `<style>`). */
  head?: string
  script?: DocumentScript
  /** Default "system": follows the visitor's light or dark preference. */
  theme?: DocumentTheme
  /**
   * With theme "system", apply the light or dark choice the visitor made with `ThemeSwitch` (or on
   * the docs site) before first paint. Adds a small inline script (it carries `nonce`).
   */
  rememberTheme?: boolean
  lang?: string
  /** The root element's id. Default "root". */
  rootId?: string
  /** A Content-Security-Policy nonce for the inline `<style>` and `<script>` elements. */
  nonce?: string
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

/** Escape text for an HTML text node or a quoted attribute. */
export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char)

/**
 * A value as a JavaScript expression that is safe inside `<script>`: JSON with `<` escaped, so
 * no `</script>` or `<!--` in the data can end the element early. Also escapes U+2028/2029.
 */
export const scriptJson = (value: unknown): string =>
  (JSON.stringify(value ?? null) ?? "null")
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")

/** A JavaScript source that is safe inside `<script>`: no `</script` can end the element. */
export const scriptSource = (source: string): string => source.replace(/<\/script/gi, "<\\/script")

/** The puzzle piece, as a favicon that needs no request. */
export const MARK_FAVICON = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><text x="32" y="53" text-anchor="middle" font-size="54" font-family='${MARK_FONT_FAMILY}'>${EMULATES.icon}</text></svg>`,
)}`

const CALL = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/

// Only use for pre-rendered fragments, never for text or attribute values.
class TrustedMarkup {
  constructor(readonly html: string) {}
}

/** Escape every substitution by default, including newly added attributes. */
function html(parts: TemplateStringsArray, ...values: (string | TrustedMarkup)[]): string {
  let output = parts[0] ?? ""
  for (const [index, value] of values.entries()) {
    output += value instanceof TrustedMarkup ? value.html : escapeHtml(value)
    output += parts[index + 1]
  }
  return output
}

/** A complete `<!doctype html>` document for an emulates page. */
export function renderDocument(options: DocumentOptions): string {
  const rootId = options.rootId ?? "root"
  const nonce = options.nonce ? ` nonce="${escapeHtml(options.nonce)}"` : ""
  const theme = options.theme ?? "system"
  if (theme !== "system" && theme !== "light" && theme !== "dark")
    throw new TypeError("renderDocument: invalid theme")
  // `data-theme` pins light or dark for the whole page, overlays included (they render into
  // <body>); without it the tokens follow the system preference.
  const themeAttr =
    theme === "dark"
      ? ' data-theme="dark" class="dark"'
      : theme === "light"
        ? ' data-theme="light" class="light"'
        : ""
  const colorScheme = theme === "dark" ? "dark" : theme === "light" ? "light" : "light dark"
  const css =
    typeof options.css === "string"
      ? `<style${nonce}>${options.css.replace(/<\/style/gi, "<\\/style")}</style>`
      : `<link rel="stylesheet" href="${escapeHtml(options.css.href)}">`
  const remember =
    options.rememberTheme && theme === "system" ? `<script${nonce}>${THEME_SCRIPT}</script>` : ""
  let script = ""
  if (options.script) {
    const { call, source, props } = options.script
    if (!CALL.test(call))
      throw new Error(`renderDocument: script.call must be a global name, got ${call}`)
    script = `<script${nonce}>${scriptSource(source)}\n;${call}(document.getElementById(${scriptJson(rootId)}), ${scriptJson(props)});</script>`
  }
  const styles = new TrustedMarkup(css)
  const head = new TrustedMarkup(options.head ?? "")
  const body = new TrustedMarkup(options.body ?? "")
  const scripts = new TrustedMarkup(script)
  return html`<!doctype html><html lang="${options.lang ?? "en"}"${new TrustedMarkup(themeAttr)}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="${colorScheme}"><title>${options.title} · ${EMULATES.name}</title><link rel="icon" href="${MARK_FAVICON}">${new TrustedMarkup(remember)}${styles}${head}</head><body><div id="${rootId}" data-emulates-root>${body}</div>${scripts}</body></html>`
}
