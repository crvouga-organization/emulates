/**
 * The Maps JavaScript API shim served at `GET /maps/api/js`: `google.maps.places.*` and
 * `google.maps.Geocoder`, backed by this mock's own REST endpoints (same corpus, same faults,
 * same namespace), in the callback shapes and status enums the real script uses.
 */
export type ShimOptions = {
  /** Origin (plus any `/__admin/ns/<name>` prefix) the shim's `fetch` calls go to. */
  base: string
  key: string
  /** The key was refused: the shim calls `window.gm_authFailure()` once loaded. */
  authFailed: boolean
  /** `&callback=` from the script URL, called once `google.maps` is ready. */
  callback: string | null
}

/** JSON embedded in a `<script>` body, with `<` escaped so `</script>` cannot close it. */
const embed = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c")

export const mapsJavaScript = (
  options: ShimOptions,
): string => `/* emulates Google Maps JavaScript API shim (places, geocoder) */
(function () {
  var BASE = ${embed(options.base)};
  var KEY = ${embed(options.key)};
  var AUTH_FAILED = ${options.authFailed ? "true" : "false"};
  var CALLBACK = ${embed(options.callback)};
  var w = typeof window !== "undefined" ? window : globalThis;
  var doFetch = (w.fetch && w.fetch.bind(w)) || fetch;

  function request(path, params) {
    var parts = [];
    for (var name in params) {
      var value = params[name];
      if (value === undefined || value === null || value === "") continue;
      parts.push(encodeURIComponent(name) + "=" + encodeURIComponent(String(value)));
    }
    parts.push("key=" + encodeURIComponent(KEY));
    return doFetch(BASE + path + "?" + parts.join("&")).then(
      function (response) {
        if (!response.ok) return { status: "UNKNOWN_ERROR" };
        return response.json().then(null, function () { return { status: "UNKNOWN_ERROR" }; });
      },
      function () { return { status: "UNKNOWN_ERROR" }; }
    );
  }

  function requestV1(method, path, body, extraHeaders, endpoint) {
    var headers = { "X-Goog-Api-Key": KEY };
    if (extraHeaders) {
      for (var h in extraHeaders) {
        if (extraHeaders[h] !== undefined && extraHeaders[h] !== null && extraHeaders[h] !== "") {
          headers[h] = extraHeaders[h];
        }
      }
    }
    var init = { method: method, headers: headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    return doFetch(BASE + path, init).then(function (response) {
      return response.json().then(
        function (data) {
          if (!response.ok) {
            var err = (data && data.error) || {};
            throw MapsRequestError(err.status || ("HTTP_" + response.status), endpoint, err.message);
          }
          return data;
        },
        function () {
          if (!response.ok) throw MapsRequestError("HTTP_" + response.status, endpoint);
          throw MapsRequestError("UNKNOWN_ERROR", endpoint);
        }
      );
    });
  }

  function LatLng(lat, lng) { this._lat = Number(lat); this._lng = Number(lng); }
  LatLng.prototype.lat = function () { return this._lat; };
  LatLng.prototype.lng = function () { return this._lng; };
  LatLng.prototype.toJSON = function () { return { lat: this._lat, lng: this._lng }; };
  LatLng.prototype.toString = function () { return "(" + this._lat + ", " + this._lng + ")"; };
  LatLng.prototype.equals = function (other) { return !!other && other.lat() === this._lat && other.lng() === this._lng; };

  function toLatLng(value) {
    if (!value) return null;
    if (value instanceof LatLng) return value;
    if (typeof value.lat === "function" && typeof value.lng === "function") {
      return new LatLng(value.lat(), value.lng());
    }
    return new LatLng(value.lat, value.lng);
  }

  function LatLngBounds(sw, ne) { this._sw = sw; this._ne = ne; }
  LatLngBounds.prototype.getSouthWest = function () { return this._sw; };
  LatLngBounds.prototype.getNorthEast = function () { return this._ne; };
  LatLngBounds.prototype.toJSON = function () {
    return { south: this._sw.lat(), west: this._sw.lng(), north: this._ne.lat(), east: this._ne.lng() };
  };

  function Circle(opts) {
    opts = opts || {};
    this._center = opts.center ? toLatLng(opts.center) : null;
    this._radius = opts.radius !== undefined ? Number(opts.radius) : 0;
  }
  Circle.prototype.getCenter = function () { return this._center; };
  Circle.prototype.setCenter = function (center) { this._center = center ? toLatLng(center) : null; };
  Circle.prototype.getRadius = function () { return this._radius; };
  Circle.prototype.setRadius = function (radius) { this._radius = Number(radius); };
  Circle.prototype.getBounds = function () {
    if (!this._center) return null;
    var lat = this._center.lat();
    var lng = this._center.lng();
    var r = Math.max(0, this._radius);
    var dLat = (r / 6378137) * (180 / Math.PI);
    var cosLat = Math.cos((lat * Math.PI) / 180);
    var dLng = cosLat > 1e-12 ? dLat / cosLat : 180;
    return new LatLngBounds(
      new LatLng(Math.max(-90, lat - dLat), lng - dLng),
      new LatLng(Math.min(90, lat + dLat), lng + dLng)
    );
  };

  var listenerStore = typeof WeakMap === "function" ? new WeakMap() : null;
  function getInstanceMap(instance, create) {
    if (!instance || (typeof instance !== "object" && typeof instance !== "function")) return null;
    if (listenerStore) {
      var map = listenerStore.get(instance);
      if (!map && create) {
        map = Object.create(null);
        listenerStore.set(instance, map);
      }
      return map || null;
    }
    if (!instance.__gm_listeners && create) instance.__gm_listeners = Object.create(null);
    return instance.__gm_listeners || null;
  }

  var event = {
    addListener: function (instance, eventName, handler) {
      var map = getInstanceMap(instance, true);
      var handle = {
        instance: instance,
        eventName: eventName,
        handler: handler,
        remove: function () { event.removeListener(handle); }
      };
      if (map) {
        if (!map[eventName]) map[eventName] = [];
        map[eventName].push(handle);
      }
      return handle;
    },
    addListenerOnce: function (instance, eventName, handler) {
      var handle;
      var once = function () {
        event.removeListener(handle);
        return handler.apply(this, arguments);
      };
      handle = event.addListener(instance, eventName, once);
      return handle;
    },
    removeListener: function (listener) {
      if (!listener) return;
      var map = getInstanceMap(listener.instance, false);
      if (!map || !map[listener.eventName]) return;
      var list = map[listener.eventName];
      var idx = list.indexOf(listener);
      if (idx >= 0) list.splice(idx, 1);
    },
    clearListeners: function (instance, eventName) {
      var map = getInstanceMap(instance, false);
      if (!map) return;
      delete map[eventName];
    },
    clearInstanceListeners: function (instance) {
      if (!instance || (typeof instance !== "object" && typeof instance !== "function")) return;
      if (listenerStore) {
        listenerStore.delete(instance);
      } else {
        delete instance.__gm_listeners;
      }
    },
    trigger: function (instance, eventName) {
      var map = getInstanceMap(instance, false);
      if (!map || !map[eventName]) return;
      var args = Array.prototype.slice.call(arguments, 2);
      var snapshot = map[eventName].slice();
      for (var i = 0; i < snapshot.length; i++) {
        snapshot[i].handler.apply(instance, args);
      }
    }
  };

  function wrapGeometry(g) {
    if (!g) return g;
    var out = {};
    if (g.location) {
      out.location = (typeof g.location.lat === "number" && typeof g.location.lng === "number")
        ? new LatLng(g.location.lat, g.location.lng)
        : g.location;
    }
    if (g.location_type) out.location_type = g.location_type;
    if (g.viewport) {
      out.viewport = (g.viewport.southwest && g.viewport.northeast)
        ? new LatLngBounds(
            new LatLng(g.viewport.southwest.lat, g.viewport.southwest.lng),
            new LatLng(g.viewport.northeast.lat, g.viewport.northeast.lng)
          )
        : g.viewport;
    }
    return out;
  }

  function wrapPlace(p) {
    if (!p) return p;
    var out = {};
    for (var k in p) out[k] = p[k];
    if (p.geometry) out.geometry = wrapGeometry(p.geometry);
    return out;
  }

  var PlacesServiceStatus = {
    OK: "OK", ZERO_RESULTS: "ZERO_RESULTS", INVALID_REQUEST: "INVALID_REQUEST",
    OVER_QUERY_LIMIT: "OVER_QUERY_LIMIT", REQUEST_DENIED: "REQUEST_DENIED",
    UNKNOWN_ERROR: "UNKNOWN_ERROR", NOT_FOUND: "NOT_FOUND"
  };
  var GeocoderStatus = {
    OK: "OK", ZERO_RESULTS: "ZERO_RESULTS", INVALID_REQUEST: "INVALID_REQUEST",
    OVER_QUERY_LIMIT: "OVER_QUERY_LIMIT", REQUEST_DENIED: "REQUEST_DENIED",
    UNKNOWN_ERROR: "UNKNOWN_ERROR", ERROR: "ERROR"
  };

  function MapsRequestError(status, endpoint, message) {
    var error = new Error(message ? (endpoint + ": " + status + ": " + message) : (endpoint + ": " + status));
    error.name = "MapsRequestError";
    error.code = status;
    error.endpoint = endpoint;
    return error;
  }

  /** Call back, or settle the returned promise (rejecting on errors) when there is no callback. */
  function settle(callback, results, status, value, endpoint, okStatuses) {
    if (typeof callback === "function") {
      callback(results, status);
      return value;
    }
    if (okStatuses.indexOf(status) < 0) throw MapsRequestError(status, endpoint);
    return value;
  }

  var tokenSeq = 0;
  function AutocompleteSessionToken() {
    tokenSeq += 1;
    this._id = "mbst-" + tokenSeq + "-" + tokenSeq.toString(36).padStart(8, "0");
  }
  AutocompleteSessionToken.prototype.toString = function () { return this._id; };

  function countries(restrictions) {
    if (!restrictions || !restrictions.country) return undefined;
    var list = [].concat(restrictions.country);
    return list.map(function (c) { return "country:" + String(c).toLowerCase(); }).join("|");
  }

  function fieldList(fields) {
    if (!fields) return undefined;
    return [].concat(fields).map(function (f) { return String(f).split(".").join("/"); }).join(",");
  }

  function AutocompleteService() {}
  AutocompleteService.prototype.getPlacePredictions = function (req, callback) {
    req = req || {};
    return request("/maps/api/place/autocomplete/json", {
      input: req.input,
      sessiontoken: req.sessionToken ? String(req.sessionToken) : undefined,
      types: req.types ? [].concat(req.types).join("|") : undefined,
      components: countries(req.componentRestrictions)
    }).then(function (data) {
      var status = data.status || "UNKNOWN_ERROR";
      var predictions = status === "OK" ? data.predictions : null;
      return settle(callback, predictions, status, { predictions: predictions || [] },
        "PLACES_AUTOCOMPLETE", ["OK", "ZERO_RESULTS"]);
    });
  };

  function PlacesService(attributions) { this._attributions = attributions || null; }
  PlacesService.prototype.getDetails = function (req, callback) {
    req = req || {};
    return request("/maps/api/place/details/json", {
      place_id: req.placeId,
      fields: fieldList(req.fields),
      sessiontoken: req.sessionToken ? String(req.sessionToken) : undefined
    }).then(function (data) {
      var status = data.status || "UNKNOWN_ERROR";
      var place = status === "OK" ? wrapPlace(data.result) : null;
      return settle(callback, place, status, place, "PLACES_GET_PLACE", ["OK"]);
    });
  };
  PlacesService.prototype.findPlaceFromQuery = function (req, callback) {
    req = req || {};
    return request("/maps/api/place/findplacefromtext/json", {
      input: req.query,
      inputtype: "textquery",
      fields: fieldList(req.fields)
    }).then(function (data) {
      var status = data.status || "UNKNOWN_ERROR";
      var results = status === "OK" ? (data.candidates || []).map(wrapPlace) : null;
      return settle(callback, results, status, { results: results || [] },
        "PLACES_FIND_PLACE_FROM_QUERY", ["OK", "ZERO_RESULTS"]);
    });
  };

  function Autocomplete(input, options) {
    var self = this;
    this._input = input;
    this._place = {};
    this._fields = undefined;
    this._types = undefined;
    this._componentRestrictions = undefined;
    this._bounds = undefined;
    this._sessionToken = new AutocompleteSessionToken();
    this._predictions = [];
    this._items = [];
    this._activeIndex = -1;
    this._open = false;
    this._focused = false;
    this._reqSeq = 0;

    if (options) this.setOptions(options);

    var doc = (input && input.ownerDocument) || w.document;
    var container = null;
    if (doc && typeof doc.createElement === "function") {
      container = doc.createElement("div");
      container.className = "pac-container";
      if (container.style) container.style.display = "none";
      var host = (input && input.parentNode) || doc.body;
      if (host && typeof host.appendChild === "function") host.appendChild(container);
    }
    this._container = container;

    function clearItems() {
      self._predictions = [];
      self._items = [];
      self._activeIndex = -1;
      if (container) {
        if (typeof container.replaceChildren === "function") {
          container.replaceChildren();
        } else if (container.childNodes) {
          while (container.firstChild) container.removeChild(container.firstChild);
        } else {
          container.innerHTML = "";
        }
      }
    }

    function hide() {
      self._open = false;
      clearItems();
      if (container && container.style) container.style.display = "none";
    }

    function updateHighlight() {
      for (var i = 0; i < self._items.length; i++) {
        var item = self._items[i];
        var selected = i === self._activeIndex;
        if (item.classList && typeof item.classList.toggle === "function") {
          item.classList.toggle("pac-item-selected", selected);
        } else {
          item.className = selected ? "pac-item pac-item-selected" : "pac-item";
        }
      }
    }

    function selectPrediction(pred) {
      if (!pred) return;
      self._reqSeq += 1;
      hide();
      if (input) input.value = pred.description;
      var token = self._sessionToken;
      self._sessionToken = new AutocompleteSessionToken();
      request("/maps/api/place/details/json", {
        place_id: pred.place_id,
        fields: fieldList(self._fields),
        sessiontoken: String(token)
      }).then(function (data) {
        if (data && data.status === "OK" && data.result) {
          self._place = wrapPlace(data.result);
          if (input && self._place.formatted_address) {
            input.value = self._place.formatted_address;
          }
        } else {
          self._place = { name: pred.description, place_id: pred.place_id };
        }
        event.trigger(self, "place_changed");
      });
    }

    function render(predictions) {
      clearItems();
      if (!container || !doc) return;
      var capped = predictions.slice(0, 5);
      self._predictions = capped;
      for (var i = 0; i < capped.length; i++) {
        (function (pred) {
          var item = doc.createElement("div");
          item.className = "pac-item";
          var main = (pred.structured_formatting && pred.structured_formatting.main_text) || pred.description;
          var second = (pred.structured_formatting && pred.structured_formatting.secondary_text) || "";
          var querySpan = doc.createElement("span");
          querySpan.className = "pac-item-query";
          querySpan.textContent = main;
          item.appendChild(querySpan);
          if (second) {
            var secondSpan = doc.createElement("span");
            secondSpan.textContent = " " + second;
            item.appendChild(secondSpan);
          }
          var picked = false;
          function pick(e) {
            if (e && typeof e.preventDefault === "function") e.preventDefault();
            if (picked) return;
            picked = true;
            selectPrediction(pred);
          }
          if (typeof item.addEventListener === "function") {
            item.addEventListener("mousedown", pick);
            item.addEventListener("click", pick);
          }
          container.appendChild(item);
          self._items.push(item);
        })(capped[i]);
      }
      self._open = capped.length > 0;
      if (container.style) container.style.display = self._open ? "" : "none";
    }

    if (input && typeof input.addEventListener === "function") {
      input.addEventListener("focus", function () {
        self._focused = true;
      });
      input.addEventListener("blur", function () {
        self._focused = false;
        self._reqSeq += 1;
        hide();
      });
      input.addEventListener("input", function () {
        self._focused = true;
        self._reqSeq += 1;
        var mySeq = self._reqSeq;
        var val = String(input.value || "").trim();
        if (!val) {
          hide();
          return;
        }
        request("/maps/api/place/autocomplete/json", {
          input: val,
          sessiontoken: String(self._sessionToken),
          types: self._types ? [].concat(self._types).join("|") : undefined,
          components: countries(self._componentRestrictions)
        }).then(function (data) {
          if (mySeq !== self._reqSeq || !self._focused) return;
          if (!data || data.status !== "OK" || !Array.isArray(data.predictions) || data.predictions.length === 0) {
            hide();
            return;
          }
          render(data.predictions);
        });
      });
      input.addEventListener("keydown", function (e) {
        if (!self._open || self._predictions.length === 0) return;
        var key = e && e.key;
        if (key === "ArrowDown") {
          if (typeof e.preventDefault === "function") e.preventDefault();
          self._activeIndex = (self._activeIndex + 1) % self._predictions.length;
          updateHighlight();
        } else if (key === "ArrowUp") {
          if (typeof e.preventDefault === "function") e.preventDefault();
          self._activeIndex = self._activeIndex <= 0 ? self._predictions.length - 1 : self._activeIndex - 1;
          updateHighlight();
        } else if (key === "Enter") {
          if (self._activeIndex >= 0 && self._activeIndex < self._predictions.length) {
            if (typeof e.preventDefault === "function") e.preventDefault();
            selectPrediction(self._predictions[self._activeIndex]);
          }
        } else if (key === "Escape") {
          hide();
        }
      });
    }
  }
  Autocomplete.prototype.addListener = function (eventName, handler) {
    return event.addListener(this, eventName, handler);
  };
  Autocomplete.prototype.getPlace = function () { return this._place; };
  Autocomplete.prototype.getBounds = function () { return this._bounds; };
  Autocomplete.prototype.setFields = function (fields) { this._fields = fields; };
  Autocomplete.prototype.setTypes = function (types) { this._types = types; };
  Autocomplete.prototype.setComponentRestrictions = function (restrictions) {
    this._componentRestrictions = restrictions;
  };
  Autocomplete.prototype.setBounds = function (bounds) { this._bounds = bounds; };
  Autocomplete.prototype.setOptions = function (options) {
    if (!options) return;
    if ("fields" in options) this._fields = options.fields;
    if ("types" in options) this._types = options.types;
    if ("componentRestrictions" in options) this._componentRestrictions = options.componentRestrictions;
    if ("bounds" in options) this._bounds = options.bounds;
  };

  function FormattableText(raw) {
    this.text = (raw && raw.text) || "";
  }
  FormattableText.prototype.toString = function () { return this.text; };

  function Place(options) {
    options = options || {};
    this.id = options.id ? String(options.id) : "";
    this._sessionToken = options._sessionToken;
  }
  Place.prototype.fetchFields = function (req) {
    var self = this;
    var fields = req && req.fields ? [].concat(req.fields) : [];
    var mask = fields.join(",");
    var query = self._sessionToken
      ? "?sessionToken=" + encodeURIComponent(String(self._sessionToken))
      : "";
    return requestV1(
      "GET",
      "/v1/places/" + encodeURIComponent(self.id) + query,
      undefined,
      mask ? { "X-Goog-FieldMask": mask } : {},
      "PLACES_FETCH_FIELDS"
    ).then(function (data) {
      if (data.id !== undefined) self.id = data.id;
      if (data.name !== undefined) self.name = data.name;
      if (data.formattedAddress !== undefined) self.formattedAddress = data.formattedAddress;
      if (data.addressComponents !== undefined) self.addressComponents = data.addressComponents;
      if (data.location !== undefined) {
        self.location = new LatLng(data.location.latitude, data.location.longitude);
      }
      return { place: self };
    });
  };

  function PlacePrediction(raw, sessionToken) {
    raw = raw || {};
    this.placeId = raw.placeId || "";
    this.text = new FormattableText(raw.text);
    this.mainText = new FormattableText(raw.structuredFormat && raw.structuredFormat.mainText);
    this.secondaryText = new FormattableText(raw.structuredFormat && raw.structuredFormat.secondaryText);
    this.types = raw.types || [];
    this._sessionToken = sessionToken;
  }
  PlacePrediction.prototype.toPlace = function () {
    return new Place({ id: this.placeId, _sessionToken: this._sessionToken });
  };

  function AutocompleteSuggestion() {}
  AutocompleteSuggestion.fetchAutocompleteSuggestions = function (req) {
    req = req || {};
    var body = { input: req.input };
    if (req.sessionToken !== undefined && req.sessionToken !== null) {
      body.sessionToken = String(req.sessionToken);
    }
    if (req.includedRegionCodes !== undefined) body.includedRegionCodes = req.includedRegionCodes;
    if (req.includedPrimaryTypes !== undefined) body.includedPrimaryTypes = req.includedPrimaryTypes;
    return requestV1(
      "POST",
      "/v1/places:autocomplete",
      body,
      { "Content-Type": "application/json" },
      "PLACES_AUTOCOMPLETE_SUGGESTIONS"
    ).then(function (data) {
      var raw = (data && data.suggestions) || [];
      return {
        suggestions: raw.map(function (s) {
          return { placePrediction: new PlacePrediction(s.placePrediction, req.sessionToken) };
        })
      };
    });
  };

  function Geocoder() {}
  Geocoder.prototype.geocode = function (req, callback) {
    req = req || {};
    return request("/maps/api/geocode/json", {
      address: req.address,
      place_id: req.placeId,
      components: req.componentRestrictions && req.componentRestrictions.postalCode
        ? "postal_code:" + req.componentRestrictions.postalCode : undefined
    }).then(function (data) {
      var status = data.status || "ERROR";
      var results = status === "OK" ? (data.results || []).map(wrapPlace) : null;
      return settle(callback, results, status, { results: results || [] }, "GEOCODER_GEOCODE", ["OK"]);
    });
  };

  w.google = w.google || {};
  w.google.maps = {
    version: "emulates",
    LatLng: LatLng,
    LatLngBounds: LatLngBounds,
    Circle: Circle,
    event: event,
    Geocoder: Geocoder,
    GeocoderStatus: GeocoderStatus,
    places: {
      Autocomplete: Autocomplete,
      AutocompleteService: AutocompleteService,
      AutocompleteSessionToken: AutocompleteSessionToken,
      AutocompleteSuggestion: AutocompleteSuggestion,
      Place: Place,
      PlacePrediction: PlacePrediction,
      PlacesService: PlacesService,
      PlacesServiceStatus: PlacesServiceStatus
    },
    importLibrary: function (name) {
      if (name === "places") return Promise.resolve(w.google.maps.places);
      if (name === "geocoding") return Promise.resolve({ Geocoder: Geocoder, GeocoderStatus: GeocoderStatus });
      if (name === "maps") return Promise.resolve({ Circle: Circle, LatLng: LatLng, LatLngBounds: LatLngBounds, event: event });
      if (name === "core") return Promise.resolve({ LatLng: LatLng, LatLngBounds: LatLngBounds, event: event });
      return Promise.resolve({ LatLng: LatLng, LatLngBounds: LatLngBounds, Circle: Circle, event: event });
    }
  };

  if (AUTH_FAILED) {
    setTimeout(function () { if (typeof w.gm_authFailure === "function") w.gm_authFailure(); }, 0);
  }
  if (CALLBACK && typeof w[CALLBACK] === "function") w[CALLBACK]();
})();
`
