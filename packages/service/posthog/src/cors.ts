/**
 * Browser CORS preflight and response headers for PostHog SDK endpoints.
 *
 * Matches live PostHog (`us.i.posthog.com`, verified 2026-12-22): echoes `Origin` with
 * `Access-Control-Allow-Credentials: true`, answers `OPTIONS` with 200, and omits `HEAD` on
 * `/e/`. Also applies to faulted responses so browser tests observe the HTTP error status
 * rather than a CORS failure.
 */

const normalizePath = (pathname: string): string =>
  pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname

/** Strip an optional `/__admin/ns/<namespace>` prefix so CORS matching sees the vendor path. */
export const stripNamespacePrefix = (pathname: string, adminPrefix = "/__admin"): string => {
  const nsPrefix = `${adminPrefix}/ns/`
  if (!pathname.startsWith(nsPrefix)) return normalizePath(pathname)
  const rest = pathname.slice(nsPrefix.length)
  const slash = rest.indexOf("/")
  return slash === -1 ? "/" : normalizePath(rest.slice(slash))
}

/** Allowed methods for a PostHog vendor path, or `undefined` for non-CORS / unknown paths. */
export const corsMethodsFor = (pathname: string): string | undefined => {
  const path = normalizePath(pathname)
  if (path === "/e" || path === "/i/v0/e") return "GET,POST,OPTIONS"
  if (
    path === "/flags" ||
    path === "/decide" ||
    path === "/batch" ||
    path === "/s" ||
    path === "/api/surveys" ||
    path === "/api/web_experiments" ||
    path.startsWith("/array/") ||
    path.startsWith("/static/")
  ) {
    return "GET,POST,OPTIONS,HEAD"
  }
  if (path.startsWith("/api/projects/")) return "GET,POST,PATCH,DELETE,OPTIONS,HEAD"
  return undefined
}

const applyCorsOrigin = (request: Request, headers: Headers): void => {
  const origin = request.headers.get("origin")
  if (origin) {
    headers.set("access-control-allow-origin", origin)
    headers.set("access-control-allow-credentials", "true")
    const vary = headers.get("vary")
    if (!vary) {
      headers.set("vary", "Origin")
    } else if (!vary.split(",").some((part) => part.trim().toLowerCase() === "origin")) {
      headers.set("vary", `${vary}, Origin`)
    }
  } else if (!headers.has("access-control-allow-origin")) {
    headers.set("access-control-allow-origin", "*")
  }
}

/** Answer a browser CORS preflight (`OPTIONS`) for known PostHog routes, or `undefined`. */
export const corsPreflightResponse = (request: Request, pathname: string): Response | undefined => {
  if (request.method !== "OPTIONS") return undefined
  const methods = corsMethodsFor(pathname)
  if (!methods) return undefined
  const headers = new Headers()
  applyCorsOrigin(request, headers)
  headers.set("access-control-allow-methods", methods)
  const requestedHeaders = request.headers.get("access-control-request-headers")
  headers.set(
    "access-control-allow-headers",
    requestedHeaders && requestedHeaders.trim().length > 0 ? requestedHeaders : "content-type",
  )
  return new Response(null, { status: 200, headers })
}

/** Clone `response` with PostHog CORS headers when `pathname` is a PostHog vendor route. */
export const withCorsHeaders = (
  request: Request,
  response: Response,
  pathname: string,
): Response => {
  if (!corsMethodsFor(pathname)) return response
  const headers = new Headers(response.headers)
  applyCorsOrigin(request, headers)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
