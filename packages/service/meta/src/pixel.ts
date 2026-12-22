import type { OperationContext } from "@crvouga/emulates-service"

/** Standard 43-byte 1x1 transparent GIF returned by Meta Pixel `/tr` beacons. */
export const PIXEL_GIF: Uint8Array<ArrayBuffer> = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
  0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
])

export type ParsedPixelBeacon = {
  pixelId: string
  eventName: string
  eventId: string | null
  eventSourceUrl: string | null
  eventTime: number
  customData: Record<string, unknown>
  userData: Record<string, unknown>
  noscript: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const NUMERIC_STRING = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/

const coerceBeaconValue = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw
  if (raw === "true") return true
  if (raw === "false") return false
  if (NUMERIC_STRING.test(raw)) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  if ((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) {
    try {
      return JSON.parse(raw) as unknown
    } catch {
      return raw
    }
  }
  return raw
}

const coerceRecordValues = (record: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    out[key] = isRecord(value) ? coerceRecordValues(value) : coerceBeaconValue(value)
  }
  return out
}

const applyFlatEntries = (
  target: Record<string, unknown>,
  cd: Record<string, unknown>,
  ud: Record<string, unknown>,
  entries: Iterable<[string, unknown]>,
): void => {
  for (const [key, value] of entries) {
    const cdMatch = /^cd\[(.+)\]$/.exec(key)
    if (cdMatch?.[1]) {
      cd[cdMatch[1]] = coerceBeaconValue(value)
      continue
    }
    const udMatch = /^ud\[(.+)\]$/.exec(key)
    if (udMatch?.[1]) {
      ud[udMatch[1]] = coerceBeaconValue(value)
      continue
    }
    if (key === "cd" && isRecord(value)) {
      Object.assign(cd, coerceRecordValues(value))
      continue
    }
    if (key === "ud" && isRecord(value)) {
      Object.assign(ud, coerceRecordValues(value))
      continue
    }
    target[key] = value
  }
}

const stringParam = (params: Record<string, unknown>, key: string): string | null => {
  const value = params[key]
  if (typeof value === "string" && value.length > 0) return value
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return null
}

export const parsePixelBeacon = async (
  context: OperationContext,
  nowMs: number,
): Promise<ParsedPixelBeacon | null> => {
  const params: Record<string, unknown> = {}
  const customData: Record<string, unknown> = {}
  const userData: Record<string, unknown> = {}

  applyFlatEntries(params, customData, userData, Object.entries(context.query))

  if (context.body.kind === "form") {
    applyFlatEntries(params, customData, userData, Object.entries(context.body.value))
  } else if (context.body.kind === "json" && isRecord(context.body.value)) {
    applyFlatEntries(params, customData, userData, Object.entries(context.body.value))
  } else if (context.body.kind === "text" && context.body.value.trim().length > 0) {
    const search = new URLSearchParams(context.body.value)
    applyFlatEntries(params, customData, userData, search.entries())
  } else if (context.body.kind === "bytes" && context.body.value.byteLength > 0) {
    const contentType = context.request.headers.get("content-type") ?? ""
    if (contentType.toLowerCase().includes("multipart/form-data")) {
      try {
        const form = await new Response(new Uint8Array(context.body.value), {
          headers: { "content-type": contentType },
        }).formData()
        const entries: Array<[string, unknown]> = []
        form.forEach((value, key) => {
          if (typeof value === "string") entries.push([key, value])
        })
        applyFlatEntries(params, customData, userData, entries)
      } catch {
        // Ignore malformed multipart payloads and fall back to query params.
      }
    }
  }

  const pixelId = stringParam(params, "id")
  const eventName = stringParam(params, "ev")
  if (!pixelId || !eventName) return null

  const eventId = stringParam(params, "eid")
  const eventSourceUrl = stringParam(params, "dl") ?? context.request.headers.get("referer") ?? null

  const fbp = stringParam(params, "fbp")
  if (fbp) userData.fbp = fbp
  const fbc = stringParam(params, "fbc")
  if (fbc) userData.fbc = fbc

  let eventTime = Math.floor(nowMs / 1000)
  const rawTs = stringParam(params, "ts")
  if (rawTs !== null && /^\d+$/.test(rawTs)) {
    const parsedTs = Number(rawTs)
    if (Number.isFinite(parsedTs) && parsedTs > 0) {
      eventTime = parsedTs >= 1e12 ? Math.floor(parsedTs / 1000) : Math.floor(parsedTs)
    }
  }

  const noscriptRaw = stringParam(params, "noscript")
  const noscript = noscriptRaw === "1" || noscriptRaw === "true"

  return {
    pixelId,
    eventName,
    eventId,
    eventSourceUrl,
    eventTime,
    customData,
    userData,
    noscript,
  }
}

/**
 * Generates the semantic Meta Pixel browser script (`fbevents.js`).
 *
 * Supports the standard Pixel snippet stub (`fbq.queue`), `init`, `track`, `trackCustom`,
 * `trackSingle`, `trackSingleCustom`, and `consent` (`revoke` / `grant`).
 */
export const buildFbeventsScript = (origin: string): string => {
  const endpoint = JSON.stringify(`${origin.replace(/\/$/, "")}/tr`)
  return `(function(root) {
  var endpoint = ${endpoint};
  var existing = root.fbq;
  if (existing && existing._emulatesLoaded) return;
  var pending = existing && Array.isArray(existing.queue) ? existing.queue.slice() : [];
  var pixels = [];
  var consentGranted = true;
  var consentQueue = [];

  function addPixel(id) {
    var key = String(id);
    if (key && pixels.indexOf(key) === -1) pixels.push(key);
  }

  function getDocLocation() {
    if (typeof document !== "undefined" && document && document.location && document.location.href) {
      return document.location.href;
    }
    if (root && root.location && root.location.href) {
      return root.location.href;
    }
    return "";
  }

  function sendBeacon(pixelId, eventName, customData, options) {
    var params = new URLSearchParams();
    params.set("id", String(pixelId));
    params.set("ev", String(eventName));
    var dl = getDocLocation();
    if (dl) params.set("dl", dl);
    if (options && typeof options === "object" && options.eventID !== undefined && options.eventID !== null) {
      params.set("eid", String(options.eventID));
    }
    if (customData && typeof customData === "object") {
      var keys = Object.keys(customData);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var v = customData[k];
        if (v === undefined) continue;
        params.set("cd[" + k + "]", typeof v === "object" && v !== null ? JSON.stringify(v) : String(v));
      }
    }
    var url = endpoint + "?" + params.toString();
    var fetchFn = typeof fetch === "function" ? fetch : (root && typeof root.fetch === "function" ? root.fetch : null);
    if (fetchFn) {
      try {
        var result = fetchFn(url, { method: "GET" });
        if (result && typeof result.catch === "function") result.catch(function() {});
      } catch (_error) {}
    } else if (typeof Image === "function") {
      var img = new Image();
      img.src = url;
    }
  }

  function dispatch(args) {
    var cmd = args[0];
    if (cmd === "consent") {
      var action = args[1];
      if (action === "revoke") {
        consentGranted = false;
      } else if (action === "grant") {
        consentGranted = true;
        var flushed = consentQueue.slice();
        consentQueue.length = 0;
        for (var i = 0; i < flushed.length; i++) {
          dispatch(flushed[i]);
        }
      }
      return;
    }
    if (!consentGranted) {
      consentQueue.push(Array.prototype.slice.call(args));
      return;
    }
    if (cmd === "init") {
      if (args[1] !== undefined && args[1] !== null) addPixel(args[1]);
      return;
    }
    if (cmd === "track" || cmd === "trackCustom") {
      var ev = args[1];
      if (!ev) return;
      for (var j = 0; j < pixels.length; j++) {
        sendBeacon(pixels[j], ev, args[2], args[3]);
      }
      return;
    }
    if (cmd === "trackSingle" || cmd === "trackSingleCustom") {
      var targetPixel = args[1];
      var singleEv = args[2];
      if (!targetPixel || !singleEv) return;
      sendBeacon(targetPixel, singleEv, args[3], args[4]);
      return;
    }
  }

  function callMethod() {
    dispatch(arguments);
  }

  var fn = typeof existing === "function" ? existing : function() {
    return fn.callMethod ? fn.callMethod.apply(fn, arguments) : fn.queue.push(arguments);
  };
  fn.callMethod = callMethod;
  fn.push = fn;
  fn.loaded = true;
  fn.version = fn.version || "2.0";
  fn.queue = [];
  fn._emulatesLoaded = true;
  root.fbq = fn;
  if (!root._fbq) root._fbq = fn;

  for (var i = 0; i < pending.length; i++) {
    callMethod.apply(fn, pending[i]);
  }
})(typeof window !== "undefined" ? window : globalThis);
`
}
