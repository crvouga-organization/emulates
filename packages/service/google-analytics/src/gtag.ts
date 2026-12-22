/**
 * Generates the executable `gtag.js` browser shim served at `GET /gtag/js?id=...`.
 *
 * Processes `window.dataLayer` commands (`js`, `config`, `event`, `set`, `consent`),
 * honors `_ga` and `_gl` cookies/query parameters, respects denied consent by never
 * writing cookies while transmitting `gcs`/`gcd` consent state, carries `gclid` onto
 * GA4 and Google Ads conversion hits, encodes `items`, `value`, `currency`, `ep.*`,
 * `epn.*`, and dispatches GA4 hits to `/g/collect` and Google Ads conversions to
 * `/pagead/viewthroughconversion/{id}/`.
 */
export const buildGtagScript = (baseUrl: string, initialId?: string): string => {
  let end = baseUrl.length
  while (end > 0 && baseUrl.charCodeAt(end - 1) === 47) end -= 1
  const safeBase = JSON.stringify(end === baseUrl.length ? baseUrl : baseUrl.slice(0, end))
  const safeId = JSON.stringify(initialId ?? "")

  return `(function () {
  var BASE_URL = ${safeBase};
  var SCRIPT_ID = ${safeId};
  var w = typeof window !== "undefined" ? window : globalThis;
  var d = w.document || (typeof document !== "undefined" ? document : null);
  var loc = w.location || (d && d.location) || { href: "", search: "" };

  w.dataLayer = w.dataLayer || [];
  if (typeof w.gtag !== "function") {
    w.gtag = function gtag() {
      w.dataLayer.push(arguments);
    };
  }

  function decodeBase64Url(raw) {
    try {
      var cleaned = String(raw).replace(/\\./g, "=").replace(/-/g, "+").replace(/_/g, "/");
      var pad = cleaned.length % 4 === 0 ? "" : "====".slice(cleaned.length % 4);
      var fn = w.atob || (typeof atob === "function" ? atob : null);
      return fn ? fn(cleaned + pad) : null;
    } catch (_) {
      return null;
    }
  }

  function parseGaValue(raw) {
    if (!raw) return null;
    var trimmed = String(raw).trim();
    if (!trimmed) return null;
    var gaMatch = /^GA\\d+\\.\\d+\\.(.+)$/.exec(trimmed);
    if (gaMatch) return gaMatch[1];
    var verMatch = /^\\d+\\.(\\d+\\.\\d+)$/.exec(trimmed);
    if (verMatch) return verMatch[1];
    return trimmed;
  }

  function parseGlValue(raw) {
    if (!raw) return null;
    var parts = String(raw).trim().split("*");
    var idx = parts.indexOf("_ga");
    if (idx === -1 || idx + 1 >= parts.length) return null;
    var encoded = parts[idx + 1];
    if (!encoded) return null;
    if (/^(?:GA\\d+\\.\\d+\\.)?\\d+\\.\\d+$/.test(encoded)) return parseGaValue(encoded);
    var decoded = decodeBase64Url(encoded);
    if (decoded && /^[\\x20-\\x7e]+$/.test(decoded)) return parseGaValue(decoded);
    return parseGaValue(encoded);
  }

  function readCookie(name) {
    if (!d || typeof d.cookie !== "string" || !d.cookie) return null;
    var pairs = d.cookie.split(";");
    for (var i = 0; i < pairs.length; i++) {
      var part = pairs[i].trim();
      var eq = part.indexOf("=");
      if (eq === -1) continue;
      if (part.slice(0, eq).trim() === name) {
        return decodeURIComponent(part.slice(eq + 1).trim());
      }
    }
    return null;
  }

  function getSearchParam(name) {
    try {
      var search = loc && loc.search ? loc.search : "";
      if (!search && loc && loc.href) {
        search = new URL(loc.href).search;
      }
      if (!search) return null;
      return new URLSearchParams(search).get(name);
    } catch (_) {
      return null;
    }
  }

  function resolveInitialClientId() {
    var fromGlParam = parseGlValue(getSearchParam("_gl"));
    if (fromGlParam) return fromGlParam;
    var fromGaParam = parseGaValue(getSearchParam("_ga"));
    if (fromGaParam) return fromGaParam;
    var fromGlCookie = parseGlValue(readCookie("_gl"));
    if (fromGlCookie) return fromGlCookie;
    var fromGaCookie = parseGaValue(readCookie("_ga"));
    if (fromGaCookie) return fromGaCookie;
    return Math.floor(Math.random() * 2147483647) + "." + Math.floor(Date.now() / 1000);
  }

  function resolveInitialGclid() {
    var fromUrl = getSearchParam("gclid");
    if (fromUrl) return fromUrl;
    var gclAw = readCookie("_gcl_aw");
    if (gclAw) {
      var parts = gclAw.split(".");
      if (parts.length >= 3) return parts.slice(2).join(".");
    }
    return null;
  }

  var state = w.__emulatesGtagState;
  if (!state) {
    state = {
      baseUrl: BASE_URL,
      configs: Object.create(null),
      defaults: Object.create(null),
      consent: {
        ad_storage: "granted",
        analytics_storage: "granted",
        ad_user_data: "granted",
        ad_personalization: "granted"
      },
      clientId: resolveInitialClientId(),
      sessionId: String(Math.floor(Date.now() / 1000)),
      gclid: resolveInitialGclid(),
      processed: 0
    };
    w.__emulatesGtagState = state;
  } else {
    state.baseUrl = BASE_URL;
  }

  function maybeWriteCookies() {
    if (!d) return;
    if (state.consent.analytics_storage !== "denied") {
      if (!readCookie("_ga")) {
        d.cookie = "_ga=GA1.1." + state.clientId + "; path=/";
      }
    }
    if (state.gclid && state.consent.ad_storage !== "denied") {
      if (!readCookie("_gcl_aw")) {
        d.cookie = "_gcl_aw=GCL." + Math.floor(Date.now() / 1000) + "." + state.gclid + "; path=/";
      }
    }
  }

  function computeGcs() {
    var ad = state.consent.ad_storage === "denied" ? "0" : "1";
    var analytics = state.consent.analytics_storage === "denied" ? "0" : "1";
    return "G1" + ad + analytics;
  }

  function computeGcd() {
    function code(v) { return v === "denied" ? "p" : "r"; }
    return (
      "13" +
      code(state.consent.ad_storage) +
      "3" +
      code(state.consent.analytics_storage) +
      "3" +
      code(state.consent.ad_user_data) +
      "3" +
      code(state.consent.ad_personalization) +
      "5"
    );
  }

  var ITEM_KEY_TO_PREFIX = {
    item_id: "id",
    item_name: "nm",
    affiliation: "af",
    coupon: "cp",
    discount: "ds",
    index: "lp",
    item_brand: "br",
    item_category: "ca",
    item_category2: "c2",
    item_category3: "c3",
    item_category4: "c4",
    item_category5: "c5",
    item_list_id: "li",
    item_list_name: "ln",
    item_variant: "va",
    location_id: "lo",
    price: "pr",
    quantity: "qt"
  };

  function encodeItem(item) {
    if (!item || typeof item !== "object") return "";
    var parts = [];
    var customIdx = 0;
    var keys = Object.keys(item);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var v = item[k];
      if (v === undefined || v === null) continue;
      var prefix = ITEM_KEY_TO_PREFIX[k];
      if (prefix) {
        parts.push(prefix + String(v));
      } else {
        parts.push("k" + customIdx + String(k));
        parts.push("v" + customIdx + String(v));
        customIdx++;
      }
    }
    return parts.join("~");
  }

  function dispatchPost(url) {
    var fetchFn = w.fetch || (typeof fetch === "function" ? fetch : null);
    if (fetchFn) {
      try {
        fetchFn(url, { method: "POST", keepalive: true });
        return;
      } catch (_) {}
    }
    var nav = w.navigator || (typeof navigator !== "undefined" ? navigator : null);
    if (nav && typeof nav.sendBeacon === "function") {
      nav.sendBeacon(url);
    }
  }

  function dispatchGet(url) {
    var fetchFn = w.fetch || (typeof fetch === "function" ? fetch : null);
    if (fetchFn) {
      try {
        fetchFn(url, { method: "GET", keepalive: true });
        return;
      } catch (_) {}
    }
    if (typeof w.Image === "function") {
      var img = new w.Image();
      img.src = url;
    }
  }

  function sendGa4Hit(measurementId, eventName, params) {
    var q = new URLSearchParams();
    q.set("v", "2");
    q.set("tid", measurementId);
    q.set("cid", state.clientId);
    q.set("sid", state.sessionId);
    q.set("en", eventName);
    var pageLocation = (params && params.page_location) || (loc && loc.href) || "";
    if (pageLocation) q.set("dl", String(pageLocation));
    var pageTitle = (params && params.page_title) || (d && d.title) || "";
    if (pageTitle) q.set("dt", String(pageTitle));
    q.set("gcs", computeGcs());
    q.set("gcd", computeGcd());
    var gclid = (params && params.gclid) || state.gclid;
    if (gclid) q.set("gclid", String(gclid));

    var merged = Object.assign({}, state.defaults, state.configs[measurementId] || {}, params || {});
    if (merged.currency !== undefined && merged.currency !== null) {
      q.set("cu", String(merged.currency));
    }
    if (Array.isArray(merged.items)) {
      for (var i = 0; i < merged.items.length; i++) {
        var encoded = encodeItem(merged.items[i]);
        if (encoded) q.set("pr" + (i + 1), encoded);
      }
    }

    var skip = {
      send_to: true,
      send_page_view: true,
      items: true,
      page_location: true,
      page_title: true,
      gclid: true,
      transport_type: true
    };
    var keys = Object.keys(merged);
    for (var j = 0; j < keys.length; j++) {
      var key = keys[j];
      if (skip[key]) continue;
      var val = merged[key];
      if (val === undefined || val === null || typeof val === "object") continue;
      if (typeof val === "number" && isFinite(val)) {
        q.set("epn." + key, String(val));
      } else {
        q.set("ep." + key, String(val));
      }
    }

    dispatchPost(state.baseUrl + "/g/collect?" + q.toString());
  }

  function sendAdsConversion(target, params) {
    var slash = target.indexOf("/");
    var rawId = slash === -1 ? target : target.slice(0, slash);
    var label = slash === -1 ? (params && params.label) : target.slice(slash + 1);
    var conversionId = rawId.replace(/^AW-/, "");
    var q = new URLSearchParams();
    if (label) q.set("label", String(label));
    if (params && params.value !== undefined && params.value !== null) {
      q.set("value", String(params.value));
    }
    var currency = params && (params.currency || params.currency_code);
    if (currency) q.set("currency_code", String(currency));
    if (params && params.transaction_id) q.set("oid", String(params.transaction_id));
    var gclid = (params && params.gclid) || state.gclid;
    if (gclid) q.set("gclid", String(gclid));
    if (loc && loc.href) q.set("url", String(loc.href));
    q.set("gcs", computeGcs());
    q.set("gcd", computeGcd());
    dispatchGet(
      state.baseUrl + "/pagead/viewthroughconversion/" + encodeURIComponent(conversionId) + "/?" + q.toString()
    );
  }

  function processCommand(entry) {
    if (!entry) return;
    var args = Array.prototype.slice.call(entry);
    var cmd = args[0];
    if (cmd === "consent") {
      var mode = args[1];
      var settings = args[2];
      if ((mode === "default" || mode === "update") && settings && typeof settings === "object") {
        var cKeys = ["ad_storage", "analytics_storage", "ad_user_data", "ad_personalization"];
        for (var i = 0; i < cKeys.length; i++) {
          var ck = cKeys[i];
          if (settings[ck] === "granted" || settings[ck] === "denied") {
            state.consent[ck] = settings[ck];
          }
        }
        maybeWriteCookies();
      }
      return;
    }
    if (cmd === "set") {
      if (typeof args[1] === "string") {
        state.defaults[args[1]] = args[2];
      } else if (args[1] && typeof args[1] === "object") {
        Object.assign(state.defaults, args[1]);
      }
      return;
    }
    if (cmd === "config") {
      var targetId = String(args[1] || "");
      var cfg = args[2] && typeof args[2] === "object" ? args[2] : {};
      if (!targetId) return;
      state.configs[targetId] = Object.assign({}, state.configs[targetId] || {}, cfg);
      maybeWriteCookies();
      if (!/^AW-/i.test(targetId) && cfg.send_page_view !== false) {
        sendGa4Hit(targetId, "page_view", cfg);
      }
      return;
    }
    if (cmd === "event") {
      var eventName = String(args[1] || "");
      var params = args[2] && typeof args[2] === "object" ? args[2] : {};
      if (!eventName) return;
      maybeWriteCookies();
      var targets = [];
      if (params.send_to) {
        targets = Array.isArray(params.send_to) ? params.send_to : [params.send_to];
      } else {
        var configured = Object.keys(state.configs);
        for (var k = 0; k < configured.length; k++) {
          var tid = configured[k];
          if (/^AW-/i.test(tid)) {
            if (eventName === "conversion") targets.push(tid);
          } else {
            targets.push(tid);
          }
        }
        if (targets.length === 0 && SCRIPT_ID) {
          targets.push(SCRIPT_ID);
        }
      }
      for (var t = 0; t < targets.length; t++) {
        var target = String(targets[t]);
        if (/^AW-/i.test(target)) {
          sendAdsConversion(target, params);
        } else {
          sendGa4Hit(target, eventName, params);
        }
      }
    }
  }

  for (var idx = state.processed; idx < w.dataLayer.length; idx++) {
    processCommand(w.dataLayer[idx]);
    state.processed = idx + 1;
  }

  if (!w.dataLayer.__emulatesWrapped) {
    var origPush = w.dataLayer.push.bind(w.dataLayer);
    w.dataLayer.push = function () {
      var res = origPush.apply(w.dataLayer, arguments);
      for (var i = state.processed; i < w.dataLayer.length; i++) {
        processCommand(w.dataLayer[i]);
        state.processed = i + 1;
      }
      return res;
    };
    w.dataLayer.__emulatesWrapped = true;
  }
})();
`
}
