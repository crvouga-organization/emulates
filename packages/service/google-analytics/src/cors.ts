/**
 * Browser CORS preflight and response headers for Google Analytics / gtag / Google Ads endpoints.
 *
 * Browser `fetch` and `navigator.sendBeacon` requests send an `Origin` header and expect
 * `Access-Control-Allow-Origin` (echoing `Origin` with `Access-Control-Allow-Credentials: true`
 * when present, or `*` otherwise).
 */

const normalizePath = (pathname: string): string => {
  let end = pathname.length
  while (end > 1 && pathname.charCodeAt(end - 1) === 47) end -= 1
  return end === pathname.length ? pathname : pathname.slice(0, end)
}

/** Strip an optional `/__admin/ns/<namespace>` prefix so CORS matching sees the vendor path. */
export const stripNamespacePrefix = (pathname: string, adminPrefix = "/__admin"): string => {
  const nsPrefix = `${adminPrefix}/ns/`
  if (!pathname.startsWith(nsPrefix)) return normalizePath(pathname)
  const rest = pathname.slice(nsPrefix.length)
  const slash = rest.indexOf("/")
  return slash === -1 ? "/" : normalizePath(rest.slice(slash))
}

/** Allowed methods for a Google Analytics / Google Ads vendor path, or `undefined`. */
export const corsMethodsFor = (pathname: string): string | undefined => {
  const path = normalizePath(pathname)
  if (path === "/gtag/js") return "GET,OPTIONS,HEAD"
  if (path === "/g/collect") return "GET,POST,OPTIONS"
  if (path === "/mp/collect" || path === "/debug/mp/collect") return "POST,OPTIONS"
  if (path.startsWith("/pagead/viewthroughconversion/") || path.startsWith("/pagead/conversion/")) {
    return "GET,OPTIONS"
  }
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

/** Answer a browser CORS preflight (`OPTIONS`) for known vendor routes, or `undefined`. */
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
  return new Response(null, { status: 204, headers })
}

/** Clone `response` with CORS headers when `pathname` is a vendor route. */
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
