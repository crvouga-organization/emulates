import type { vercelPlugin } from "@crvouga/emulates-http-provider"

type RegisterArgs = Parameters<typeof vercelPlugin.register>
type HonoApp = RegisterArgs[0]
type ProviderStore = RegisterArgs[1]

const ANALYTICS_EVENTS_KEY = "vercel:analytics:events"
const SPEED_INSIGHTS_VITALS_KEY = "vercel:speed-insights:vitals"
const ANALYTICS_SEQ_KEY = "vercel:analytics:seq"

export type VercelAnalyticsRecord = {
  id: string
  type: "pageview" | "event"
  url: string | null
  path: string | null
  route: string | null
  referrer: string | null
  name: string | null
  data: Record<string, unknown> | null
  sdkName: string | null
  sdkVersion: string | null
  timestamp: number
  receivedAt: number
  raw: Record<string, unknown>
}

export type VercelSpeedInsightsRecord = {
  id: string
  dsn: string | null
  metricId: string | null
  name: string | null
  value: number | null
  page: string | null
  href: string | null
  route: string | null
  speed: string | null
  sdkName: string | null
  sdkVersion: string | null
  timestamp: number
  receivedAt: number
  raw: Record<string, unknown>
}

export type VercelAnalyticsFilter = {
  type?: "pageview" | "event"
  name?: string
  path?: string
  since?: number
}

export type VercelSpeedInsightsFilter = {
  name?: string
  page?: string
  since?: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const asString = (value: unknown): string | null => (typeof value === "string" ? value : null)

const asNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

const extractPath = (url: string | null, explicitPath: string | null): string | null => {
  if (explicitPath !== null) return explicitPath
  if (!url) return null
  if (url.startsWith("/")) return url
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}`
  } catch {
    return null
  }
}

const extractEventData = (body: Record<string, unknown>): Record<string, unknown> | null => {
  if (isRecord(body.ed)) return body.ed
  if (typeof body.ed === "string") {
    try {
      const parsed: unknown = JSON.parse(body.ed)
      if (isRecord(parsed)) return parsed
    } catch {
      return null
    }
  }
  if (isRecord(body.data)) return body.data
  return null
}

const nextId = (store: ProviderStore, prefix: "va" | "si"): string => {
  const next = (store.getData<number>(ANALYTICS_SEQ_KEY) ?? 0) + 1
  store.setData(ANALYTICS_SEQ_KEY, next)
  return `${prefix}_${next}`
}

const normalizeAnalyticsRecord = (
  store: ProviderStore,
  type: "pageview" | "event",
  body: Record<string, unknown>,
): VercelAnalyticsRecord => {
  const now = store.now()
  const url = asString(body.o) ?? asString(body.url)
  const path = extractPath(url, asString(body.path) ?? asString(body.p))
  return {
    id: nextId(store, "va"),
    type,
    url,
    path,
    route: asString(body.dp) ?? asString(body.route),
    referrer: asString(body.r) ?? asString(body.referrer),
    name: type === "event" ? (asString(body.en) ?? asString(body.name)) : null,
    data: type === "event" ? extractEventData(body) : null,
    sdkName: asString(body.sdkn) ?? asString(body.sdkName),
    sdkVersion: asString(body.sv) ?? asString(body.sdkVersion),
    timestamp: asNumber(body.ts) ?? now,
    receivedAt: now,
    raw: body,
  }
}

const normalizeSpeedInsightsRecord = (
  store: ProviderStore,
  body: Record<string, unknown>,
): VercelSpeedInsightsRecord => {
  const now = store.now()
  const href = asString(body.href) ?? asString(body.url) ?? asString(body.o)
  const route = asString(body.route) ?? asString(body.dp) ?? asString(body.page)
  const page = asString(body.page) ?? extractPath(href, route)
  return {
    id: nextId(store, "si"),
    dsn: asString(body.dsn),
    metricId: asString(body.id),
    name: asString(body.event_name) ?? asString(body.name) ?? asString(body.type),
    value: asNumber(body.value),
    page,
    href,
    route,
    speed: asString(body.speed),
    sdkName: asString(body.sdkn) ?? asString(body.sdkName),
    sdkVersion: asString(body.sv) ?? asString(body.sdkVersion),
    timestamp: asNumber(body.ts) ?? now,
    receivedAt: now,
    raw: body,
  }
}

export const WEB_ANALYTICS_SCRIPT = `(function () {
  if (typeof window === "undefined") return;
  if (window.__vercelAnalyticsInitialized) return;
  window.__vercelAnalyticsInitialized = true;

  var script = typeof document !== "undefined" ? document.currentScript : null;
  var dataset = (script && script.dataset) || {};
  var endpoint = dataset.endpoint;
  if (!endpoint) {
    if (script && script.src) {
      endpoint = script.src.replace(/\\/script\\.js(?:\\?.*)?$/, "");
    } else {
      endpoint = "/_vercel/insights";
    }
  }
  endpoint = endpoint.replace(/\\/+$/, "");

  var disableAutoTrack =
    dataset.disableAutoTrack === "1" ||
    dataset.disableAutoTrack === "true" ||
    dataset.disableAutoTrack === "";
  var sdkn = dataset.sdkn || undefined;
  var sdkv = dataset.sdkv || undefined;
  var beforeSend = null;
  var lastTrackedUrl = null;

  function resolveUrl(input) {
    var base = window.location ? window.location.href : "http://localhost/";
    if (!input) return base;
    if (typeof input === "string") {
      try {
        return new URL(input, base).toString();
      } catch (_) {
        return input;
      }
    }
    if (typeof input === "object") {
      if (typeof input.url === "string") return resolveUrl(input.url);
      if (typeof input.path === "string") return resolveUrl(input.path);
    }
    return base;
  }

  function sendBeacon(kind, payload) {
    var body = JSON.stringify(payload);
    var target = endpoint + "/" + kind;
    if (typeof window.fetch === "function") {
      try {
        window.fetch(target, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: body,
          keepalive: true,
        });
        return;
      } catch (_) {}
    }
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      try {
        navigator.sendBeacon(target, body);
      } catch (_) {}
    }
  }

  function applyBeforeSend(type, url) {
    var event = { type: type, url: url };
    if (typeof beforeSend === "function") {
      try {
        var result = beforeSend(event);
        if (!result) return null;
        return result;
      } catch (_) {
        return null;
      }
    }
    return event;
  }

  function trackPageview(options, isAuto) {
    var url = resolveUrl(options);
    if (isAuto && url === lastTrackedUrl) return;
    lastTrackedUrl = url;
    var checked = applyBeforeSend("pageview", url);
    if (!checked) return;
    var payload = {
      o: checked.url || url,
      ts: Date.now(),
    };
    if (typeof document !== "undefined" && document.referrer) payload.r = document.referrer;
    if (options && typeof options === "object" && typeof options.route === "string") {
      payload.dp = options.route;
    }
    if (sdkn) payload.sdkn = sdkn;
    if (sdkv) payload.sv = sdkv;
    sendBeacon("view", payload);
  }

  function trackEvent(options) {
    if (!options || typeof options !== "object" || typeof options.name !== "string") return;
    var url = resolveUrl(options);
    var checked = applyBeforeSend("event", url);
    if (!checked) return;
    var payload = {
      o: checked.url || url,
      en: options.name,
      ts: Date.now(),
    };
    if (options.data && typeof options.data === "object") {
      payload.ed = options.data;
    }
    if (typeof document !== "undefined" && document.referrer) payload.r = document.referrer;
    if (sdkn) payload.sdkn = sdkn;
    if (sdkv) payload.sv = sdkv;
    sendBeacon("event", payload);
  }

  function dispatch(command, payload) {
    if (command === "beforeSend" && typeof payload === "function") {
      beforeSend = payload;
      return;
    }
    if (command === "pageview") {
      trackPageview(payload, false);
      return;
    }
    if (command === "event") {
      trackEvent(payload);
    }
  }

  var queue = Array.isArray(window.vaq) ? window.vaq.slice() : [];
  window.va = dispatch;
  window.vaq = [];

  for (var i = 0; i < queue.length; i++) {
    var entry = queue[i];
    if (entry && entry[0] === "beforeSend") {
      dispatch(entry[0], entry[1]);
    }
  }

  if (!disableAutoTrack) {
    trackPageview(undefined, true);
    if (typeof window.history !== "undefined" && typeof window.history.pushState === "function") {
      var originalPushState = window.history.pushState;
      window.history.pushState = function () {
        var result = originalPushState.apply(this, arguments);
        trackPageview(undefined, true);
        return result;
      };
    }
    if (typeof window.addEventListener === "function") {
      window.addEventListener("popstate", function () {
        trackPageview(undefined, true);
      });
    }
  }

  for (var j = 0; j < queue.length; j++) {
    var item = queue[j];
    if (item && item[0] !== "beforeSend") {
      dispatch(item[0], item[1]);
    }
  }
})();
`

export const SPEED_INSIGHTS_SCRIPT = `(function () {
  if (typeof window === "undefined") return;
  if (window.__vercelSpeedInsightsInitialized) return;
  window.__vercelSpeedInsightsInitialized = true;

  var script = typeof document !== "undefined" ? document.currentScript : null;
  var dataset = (script && script.dataset) || {};
  var endpoint = dataset.endpoint;
  if (!endpoint) {
    if (script && script.src) {
      endpoint = script.src.replace(/\\/script\\.js(?:\\?.*)?$/, "");
    } else {
      endpoint = "/_vercel/speed-insights";
    }
  }
  endpoint = endpoint.replace(/\\/+$/, "");

  var dsn = dataset.dsn || undefined;
  var sdkn = dataset.sdkn || undefined;
  var sdkv = dataset.sdkv || undefined;
  var currentRoute = dataset.route || undefined;
  var beforeSend = null;
  var metricSeq = 0;

  function currentHref() {
    return window.location ? window.location.href : "http://localhost/";
  }

  function currentPath() {
    if (window.location && typeof window.location.pathname === "string") {
      return window.location.pathname;
    }
    return "/";
  }

  function sendVital(metric) {
    if (!metric || typeof metric !== "object") return;
    var url = typeof metric.href === "string" ? metric.href : currentHref();
    var route = typeof metric.route === "string" ? metric.route : currentRoute || currentPath();
    var event = { type: "vitals", url: url, route: route };
    if (typeof beforeSend === "function") {
      try {
        var checked = beforeSend(event);
        if (!checked) return;
        if (typeof checked.url === "string") url = checked.url;
        if (typeof checked.route === "string") route = checked.route;
      } catch (_) {
        return;
      }
    }
    metricSeq += 1;
    var payload = {
      id: typeof metric.id === "string" ? metric.id : "v1-" + metricSeq,
      event_name: metric.event_name || metric.name || "TTFB",
      value: typeof metric.value === "number" ? metric.value : 0,
      href: url,
      page: typeof metric.page === "string" ? metric.page : route,
      route: route,
      ts: Date.now(),
    };
    if (dsn) payload.dsn = dsn;
    if (typeof metric.speed === "string") payload.speed = metric.speed;
    if (sdkn) payload.sdkn = sdkn;
    if (sdkv) payload.sv = sdkv;

    var body = JSON.stringify(payload);
    var target = endpoint + "/vitals";
    if (typeof window.fetch === "function") {
      try {
        window.fetch(target, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: body,
          keepalive: true,
        });
        return;
      } catch (_) {}
    }
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      try {
        navigator.sendBeacon(target, body);
      } catch (_) {}
    }
  }

  function dispatch(command, payload) {
    if (command === "beforeSend" && typeof payload === "function") {
      beforeSend = payload;
      return;
    }
    if (command === "route") {
      if (typeof payload === "string") {
        currentRoute = payload;
      } else if (payload && typeof payload === "object") {
        currentRoute = payload.route || payload.path || currentRoute;
      }
      return;
    }
    if (command === "vital" || command === "vitals") {
      sendVital(payload);
    }
  }

  var queue = Array.isArray(window.siq) ? window.siq.slice() : [];
  window.si = dispatch;
  window.siq = [];

  for (var i = 0; i < queue.length; i++) {
    var entry = queue[i];
    if (entry && entry[0] === "beforeSend") {
      dispatch(entry[0], entry[1]);
    }
  }

  for (var j = 0; j < queue.length; j++) {
    var item = queue[j];
    if (item && item[0] !== "beforeSend") {
      dispatch(item[0], item[1]);
    }
  }

  try {
    if (typeof performance !== "undefined" && typeof performance.getEntriesByType === "function") {
      var nav = performance.getEntriesByType("navigation");
      if (nav && nav[0] && typeof nav[0].responseStart === "number") {
        sendVital({ event_name: "TTFB", value: nav[0].responseStart });
      }
    }
  } catch (_) {}

  try {
    if (typeof PerformanceObserver === "function") {
      var observer = new PerformanceObserver(function (list) {
        var entries = list.getEntries();
        for (var k = 0; k < entries.length; k++) {
          var perfEntry = entries[k];
          if (perfEntry.entryType === "largest-contentful-paint") {
            sendVital({ event_name: "LCP", value: perfEntry.startTime });
          } else if (perfEntry.entryType === "paint" && perfEntry.name === "first-contentful-paint") {
            sendVital({ event_name: "FCP", value: perfEntry.startTime });
          } else if (perfEntry.entryType === "layout-shift" && !perfEntry.hadRecentInput) {
            sendVital({ event_name: "CLS", value: perfEntry.value });
          }
        }
      });
      observer.observe({ entryTypes: ["largest-contentful-paint", "paint", "layout-shift"] });
    }
  } catch (_) {}
})();
`

const parseJsonBody = async (
  readText: () => Promise<string>,
): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> => {
  const raw = await readText()
  if (!raw.trim()) return { ok: false, message: "Request body is empty" }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false, message: "Request body must be valid JSON" }
  }
}

export function registerVercelAnalyticsRoutes(app: HonoApp, store: ProviderStore): void {
  app.get("/_vercel/insights/script.js", (c) => {
    c.header("content-type", "application/javascript; charset=utf-8")
    c.header("cache-control", "public, max-age=0, must-revalidate")
    return c.body(WEB_ANALYTICS_SCRIPT, 200)
  })

  app.get("/_vercel/speed-insights/script.js", (c) => {
    c.header("content-type", "application/javascript; charset=utf-8")
    c.header("cache-control", "public, max-age=0, must-revalidate")
    return c.body(SPEED_INSIGHTS_SCRIPT, 200)
  })

  const recordAnalytics =
    (type: "pageview" | "event") => async (c: Parameters<Parameters<HonoApp["post"]>[1]>[0]) => {
      const parsed = await parseJsonBody(() => c.req.text())
      if (!parsed.ok) {
        return c.json({ error: { code: "invalid_json", message: parsed.message } }, 400)
      }
      if (!isRecord(parsed.value)) {
        return c.json(
          { error: { code: "invalid_payload", message: "Expected a JSON object" } },
          400,
        )
      }
      const existing = store.getData<VercelAnalyticsRecord[]>(ANALYTICS_EVENTS_KEY) ?? []
      const record = normalizeAnalyticsRecord(store, type, parsed.value)
      store.setData(ANALYTICS_EVENTS_KEY, [...existing, record])
      return c.text("OK", 200)
    }

  app.post("/_vercel/insights/view", recordAnalytics("pageview"))
  app.post("/_vercel/insights/event", recordAnalytics("event"))

  app.post("/_vercel/speed-insights/vitals", async (c) => {
    const parsed = await parseJsonBody(() => c.req.text())
    if (!parsed.ok) {
      return c.json({ error: { code: "invalid_json", message: parsed.message } }, 400)
    }
    let items: unknown[]
    if (Array.isArray(parsed.value)) {
      items = parsed.value
    } else if (isRecord(parsed.value) && Array.isArray(parsed.value.vitals)) {
      items = parsed.value.vitals
    } else if (isRecord(parsed.value)) {
      items = [parsed.value]
    } else {
      return c.json(
        {
          error: { code: "invalid_payload", message: "Expected a vital object or array of vitals" },
        },
        400,
      )
    }
    if (items.length === 0 || !items.every(isRecord)) {
      return c.json(
        { error: { code: "invalid_payload", message: "Each vital entry must be a JSON object" } },
        400,
      )
    }
    const existing = store.getData<VercelSpeedInsightsRecord[]>(SPEED_INSIGHTS_VITALS_KEY) ?? []
    const next = items.map((item) => normalizeSpeedInsightsRecord(store, item))
    store.setData(SPEED_INSIGHTS_VITALS_KEY, [...existing, ...next])
    return c.text("OK", 200)
  })
}

export function listVercelAnalyticsEvents(
  store: ProviderStore,
  filter: VercelAnalyticsFilter = {},
): VercelAnalyticsRecord[] {
  store.begin()
  const events = store.getData<VercelAnalyticsRecord[]>(ANALYTICS_EVENTS_KEY) ?? []
  return events.filter((event) => {
    if (filter.type && event.type !== filter.type) return false
    if (filter.name !== undefined && event.name !== filter.name) return false
    if (filter.path !== undefined && event.path !== filter.path) return false
    if (filter.since !== undefined && event.receivedAt < filter.since) return false
    return true
  })
}

export function clearVercelAnalyticsEvents(store: ProviderStore): number {
  store.begin()
  const existing = store.getData<VercelAnalyticsRecord[]>(ANALYTICS_EVENTS_KEY) ?? []
  store.setData(ANALYTICS_EVENTS_KEY, [])
  store.flush()
  return existing.length
}

export function listVercelSpeedInsightsVitals(
  store: ProviderStore,
  filter: VercelSpeedInsightsFilter = {},
): VercelSpeedInsightsRecord[] {
  store.begin()
  const vitals = store.getData<VercelSpeedInsightsRecord[]>(SPEED_INSIGHTS_VITALS_KEY) ?? []
  return vitals.filter((vital) => {
    if (filter.name !== undefined && vital.name !== filter.name) return false
    if (filter.page !== undefined && vital.page !== filter.page && vital.route !== filter.page) {
      return false
    }
    if (filter.since !== undefined && vital.receivedAt < filter.since) return false
    return true
  })
}

export function clearVercelSpeedInsightsVitals(store: ProviderStore): number {
  store.begin()
  const existing = store.getData<VercelSpeedInsightsRecord[]>(SPEED_INSIGHTS_VITALS_KEY) ?? []
  store.setData(SPEED_INSIGHTS_VITALS_KEY, [])
  store.flush()
  return existing.length
}
