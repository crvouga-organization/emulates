import type { Container } from "./types.js"

const SAFE_DATA_LAYER_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/

export const sanitizeDataLayerName = (raw: string | null | undefined): string => {
  if (!raw) return "dataLayer"
  return SAFE_DATA_LAYER_NAME.test(raw) ? raw : "dataLayer"
}

const safeJsonForScript = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("</", "<\\/")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

export type RenderScriptOptions = {
  dataLayerName: string
  beaconUrl: string
}

/**
 * Generates the self-contained web container runtime served by `GET /gtm.js`.
 * Works in browsers as well as simulated `window`/`document` test environments.
 */
export const renderContainerScript = (
  container: Container,
  options: RenderScriptOptions,
): string => {
  const config = {
    containerId: container.id,
    dataLayerName: sanitizeDataLayerName(options.dataLayerName),
    beaconUrl: options.beaconUrl,
    tags: container.tags,
    triggers: container.triggers,
  }

  return `/* Google Tag Manager Web Container (${container.id}) - emulates */
(function(w, d) {
  var cfg = ${safeJsonForScript(config)};
  var id = cfg.containerId;
  var dlName = cfg.dataLayerName;
  var gtmRoot = w.google_tag_manager = w.google_tag_manager || {};
  var dl = w[dlName] = w[dlName] || [];
  var dataModel = Object.create(null);
  var waitingBeacons = [];
  var inFlight = 0;
  var leaving = false;
  var flushResolvers = [];
  var firedOncePerPage = Object.create(null);
  var sequence = 0;
  var processing = false;
  var queue = [];
  var consentDefaults = [];
  var consentUpdates = [];
  var consentDefaultMap = Object.create(null);
  var consentUpdateMap = Object.create(null);
  var consentCurrent = Object.create(null);

  function cloneSafe(value, depth) {
    if (depth > 8) return "[MaxDepth]";
    if (value === null || value === undefined) return value;
    var t = typeof value;
    if (t === "string" || t === "number" || t === "boolean") return value;
    if (t === "function") return undefined;
    if (Array.isArray(value)) {
      var arr = [];
      for (var i = 0; i < value.length; i++) {
        var v = cloneSafe(value[i], depth + 1);
        arr.push(v === undefined ? null : v);
      }
      return arr;
    }
    if (t === "object") {
      if (typeof value.length === "number" && Object.prototype.toString.call(value) === "[object Arguments]") {
        var args = [];
        for (var j = 0; j < value.length; j++) {
          var av = cloneSafe(value[j], depth + 1);
          args.push(av === undefined ? null : av);
        }
        return args;
      }
      var out = {};
      var keys = Object.keys(value);
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        if (key === "eventCallback" || key === "eventTimeout") continue;
        var ov = cloneSafe(value[key], depth + 1);
        if (ov !== undefined) out[key] = ov;
      }
      return out;
    }
    return String(value);
  }

  function recomputeConsent() {
    var next = Object.create(null);
    var dk = Object.keys(consentDefaultMap);
    for (var i = 0; i < dk.length; i++) next[dk[i]] = consentDefaultMap[dk[i]];
    var uk = Object.keys(consentUpdateMap);
    for (var j = 0; j < uk.length; j++) next[uk[j]] = consentUpdateMap[uk[j]];
    consentCurrent = next;
    instance.consent.current = Object.assign({}, next);
  }

  function extractConsent(item) {
    if (!item || typeof item !== "object") return null;
    var isArrayLike = Array.isArray(item) || typeof item.length === "number";
    if (!isArrayLike) return null;
    if (item[0] !== "consent") return null;
    var cmd = item[1];
    if (cmd !== "default" && cmd !== "update") return null;
    var rawSettings = item[2];
    if (!rawSettings || typeof rawSettings !== "object") return null;
    var settings = cloneSafe(rawSettings, 0);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return null;
    return { command: cmd, settings: settings };
  }

  function triggerMatches(trigger, eventName) {
    if (!eventName) return false;
    if (trigger.type === "page_view") return eventName === "gtm.js";
    if (trigger.type === "history_change") return eventName === "gtm.historyChange";
    if (trigger.type === "custom_event") return trigger.eventName === eventName;
    return false;
  }

  function runCustomHtml(tag) {
    var html = typeof tag.html === "string" ? tag.html : "";
    var scriptRe = /<script(?:\\s[^>]*)?>([\\s\\S]*?)<\\/script>/gi;
    var match;
    var remaining = html;
    while ((match = scriptRe.exec(html)) !== null) {
      var code = match[1] || "";
      if (code.trim()) {
        try {
          var fn = new Function("window", "document", "dataLayer", code);
          fn(w, d, dl);
        } catch (_err) {
          // Isolate tag errors so GTM continues executing remaining tags and eventCallback.
        }
      }
      remaining = remaining.replace(match[0], "");
    }
    if (remaining.trim() && d && typeof d.createElement === "function") {
      var target = d.body || d.head || d.documentElement;
      if (target && typeof target.appendChild === "function") {
        try {
          var wrapper = d.createElement("div");
          wrapper.setAttribute && wrapper.setAttribute("data-gtm-tag", tag.id);
          wrapper.innerHTML = remaining;
          target.appendChild(wrapper);
        } catch (_err) {
          // Ignore minimal mock DOM append failures.
        }
      }
    }
  }

  // One request at a time, because the emulator lists pushes in the order they arrive. A page that
  // is leaving sends the rest at once: anything still waiting when it unloads would be lost.
  function sendBeacon(record) {
    if (inFlight > 0 && !leaving) waitingBeacons.push(record);
    else postBeacon(record);
  }

  function postBeacon(record) {
    var fetcher = typeof w.fetch === "function" ? w.fetch : typeof fetch === "function" ? fetch : null;
    if (!fetcher || !cfg.beaconUrl) return;
    inFlight += 1;
    var sent;
    try {
      sent = Promise.resolve(
        fetcher(cfg.beaconUrl, {
          method: "POST",
          headers: { "content-type": "text/plain; charset=utf-8" },
          body: JSON.stringify(record),
          keepalive: true
        })
      );
    } catch (_err) {
      // Never throw from telemetry reporting.
      sent = Promise.resolve();
    }
    sent.then(beaconSettled, beaconSettled);
  }

  function beaconSettled() {
    inFlight -= 1;
    if (inFlight > 0) return;
    if (waitingBeacons.length > 0) {
      postBeacon(waitingBeacons.shift());
      return;
    }
    var resolvers = flushResolvers.splice(0);
    for (var i = 0; i < resolvers.length; i++) resolvers[i]();
  }

  var instance = {
    containerId: id,
    dataLayerName: dlName,
    loaded: true,
    tags: cfg.tags.slice(),
    triggers: cfg.triggers.slice(),
    pushes: [],
    firedTags: [],
    consent: {
      defaults: consentDefaults,
      updates: consentUpdates,
      current: {}
    },
    dataLayer: {
      name: dlName,
      get: function(key) { return dataModel[key]; },
      set: function(key, val) { dataModel[key] = val; },
      reset: function() {
        var keys = Object.keys(dataModel);
        for (var i = 0; i < keys.length; i++) delete dataModel[keys[i]];
      }
    },
    flush: function() {
      return new Promise(function(resolve) {
        if (inFlight === 0) resolve();
        else flushResolvers.push(resolve);
      });
    }
  };
  gtmRoot[id] = instance;
  if (!gtmRoot.dataLayer) gtmRoot.dataLayer = instance.dataLayer;

  function processItem(item) {
    sequence += 1;
    var seq = sequence;
    var eventName = null;
    var callback = null;
    var consent = extractConsent(item);

    if (consent) {
      if (consent.command === "default") {
        consentDefaults.push(consent.settings);
        Object.assign(consentDefaultMap, consent.settings);
      } else {
        consentUpdates.push(consent.settings);
        Object.assign(consentUpdateMap, consent.settings);
      }
      recomputeConsent();
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      if (typeof item.event === "string") eventName = item.event;
      if (typeof item.eventCallback === "function") callback = item.eventCallback;
      var keys = Object.keys(item);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k === "eventCallback" || k === "eventTimeout") continue;
        if (typeof item[k] !== "function") dataModel[k] = item[k];
      }
    }

    var firedTagIds = [];
    var tagFires = [];
    if (eventName) {
      var matchedTriggers = Object.create(null);
      for (var ti = 0; ti < cfg.triggers.length; ti++) {
        var trig = cfg.triggers[ti];
        if (triggerMatches(trig, eventName)) matchedTriggers[trig.id] = trig;
      }
      for (var gi = 0; gi < cfg.tags.length; gi++) {
        var tag = cfg.tags[gi];
        var matchedTriggerId = null;
        var tIds = Array.isArray(tag.triggerIds) ? tag.triggerIds : [];
        for (var mi = 0; mi < tIds.length; mi++) {
          if (matchedTriggers[tIds[mi]]) {
            matchedTriggerId = tIds[mi];
            break;
          }
        }
        if (!matchedTriggerId) continue;
        if (tag.firingOption === "once_per_page" && firedOncePerPage[tag.id]) continue;
        firedOncePerPage[tag.id] = true;

        var firePayload = undefined;
        if (tag.type === "custom_html") {
          runCustomHtml(tag);
          firePayload = { html: tag.html || "" };
        } else if (tag.type === "ga4_event") {
          firePayload = {
            measurementId: tag.measurementId || "",
            eventName: tag.eventName || eventName,
            parameters: Object.assign({}, tag.parameters || {})
          };
        }
        var fireRecord = {
          tagId: tag.id,
          tagName: tag.name,
          tagType: tag.type,
          triggerId: matchedTriggerId,
          event: eventName,
          payload: firePayload
        };
        firedTagIds.push(tag.id);
        tagFires.push(fireRecord);
        instance.firedTags.push(fireRecord);
      }
    }

    var pushRecord = {
      containerId: id,
      dataLayerName: dlName,
      sequence: seq,
      payload: cloneSafe(item, 0),
      event: eventName,
      firedTags: firedTagIds,
      hadCallback: callback !== null
    };
    if (consent) pushRecord.consent = consent;
    if (tagFires.length > 0) pushRecord.tagFires = tagFires;

    instance.pushes.push(pushRecord);
    sendBeacon(pushRecord);

    if (callback) {
      try {
        callback(id);
      } catch (_err) {
        // Isolate user callback errors.
      }
    }
  }

  function drainQueue() {
    if (processing) return;
    processing = true;
    try {
      while (queue.length > 0) {
        var next = queue.shift();
        processItem(next);
      }
    } finally {
      processing = false;
    }
  }

  var existing = dl.slice();
  var hadGtmJs = false;
  for (var ei = 0; ei < existing.length; ei++) {
    var entry = existing[ei];
    if (entry && typeof entry === "object" && entry.event === "gtm.js") hadGtmJs = true;
    queue.push(entry);
  }

  dl.push = function() {
    var len = Array.prototype.push.apply(dl, arguments);
    for (var i = 0; i < arguments.length; i++) queue.push(arguments[i]);
    drainQueue();
    return len;
  };

  drainQueue();

  if (!hadGtmJs) {
    dl.push({ "gtm.start": Date.now(), event: "gtm.js" });
  }

  var domPushed = false;
  var loadPushed = false;
  function pushDom() {
    if (domPushed) return;
    domPushed = true;
    dl.push({ event: "gtm.dom" });
  }
  function pushLoad() {
    if (loadPushed) return;
    loadPushed = true;
    dl.push({ event: "gtm.load" });
  }

  if (d && d.readyState === "loading" && typeof d.addEventListener === "function") {
    d.addEventListener("DOMContentLoaded", pushDom);
  } else {
    pushDom();
  }

  if (d && d.readyState !== "complete" && d.readyState !== undefined && typeof w.addEventListener === "function") {
    w.addEventListener("load", pushLoad);
  } else {
    pushLoad();
  }

  if (typeof w.addEventListener === "function") {
    var onHistory = function() {
      dl.push({ event: "gtm.historyChange" });
    };
    w.addEventListener("popstate", onHistory);
    w.addEventListener("hashchange", onHistory);
    w.addEventListener("pagehide", function() {
      leaving = true;
      while (waitingBeacons.length > 0) postBeacon(waitingBeacons.shift());
    });
    w.addEventListener("pageshow", function() { leaving = false; });
  }
})(typeof window !== "undefined" ? window : globalThis, typeof document !== "undefined" ? document : undefined);
`
}

/**
 * Generates the no-script iframe fallback HTML served by `GET /ns.html`.
 */
export const renderNoScriptHtml = (container: Container): string => {
  const escapedId = escapeHtml(container.id)
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>ns</title>
</head>
<body data-gtm-container="${escapedId}"></body>
</html>
`
}
