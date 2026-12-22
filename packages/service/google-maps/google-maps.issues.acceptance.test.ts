import { describe, expect, test } from "bun:test"
import { createRuntime, PHOENIX_DEMO_ADDRESS } from "./src/index.js"
import { type Fetch, fakeWindow, loadGoogleMapsScript } from "./test/consumer.js"

const BASE = "http://maps.mock"
const KEY = "issues-test-key"

// ---------------------------------------------------------------------------------------------
// Minimal DOM mock for exercising the Maps JS Autocomplete widget in Bun

type Listener = (event: FakeDomEvent) => void
type FakeDomEvent = {
  type: string
  key?: string
  defaultPrevented: boolean
  preventDefault(): void
}

class FakeClassList {
  private readonly set = new Set<string>()
  constructor(private readonly el: FakeElement) {}
  syncFrom(className: string) {
    this.set.clear()
    for (const c of className.split(/\s+/).filter(Boolean)) this.set.add(c)
  }
  contains(name: string) {
    return this.set.has(name)
  }
  toggle(name: string, force?: boolean) {
    const add = force === undefined ? !this.set.has(name) : force
    if (add) this.set.add(name)
    else this.set.delete(name)
    this.el._rawClassName = [...this.set].join(" ")
    return add
  }
}

class FakeElement {
  tagName: string
  _rawClassName = ""
  classList: FakeClassList
  style: Record<string, string> = {}
  value = ""
  textContent = ""
  parentNode: FakeElement | null = null
  childNodes: FakeElement[] = []
  ownerDocument: FakeDocument
  private readonly listeners = new Map<string, Listener[]>()

  constructor(tagName: string, doc: FakeDocument) {
    this.tagName = tagName.toUpperCase()
    this.ownerDocument = doc
    this.classList = new FakeClassList(this)
  }

  get className() {
    return this._rawClassName
  }
  set className(v: string) {
    this._rawClassName = v
    this.classList.syncFrom(v)
  }

  get firstChild(): FakeElement | null {
    return this.childNodes[0] ?? null
  }

  get fullText(): string {
    if (this.childNodes.length === 0) return this.textContent
    return this.childNodes.map((c) => c.fullText).join("")
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) {
      this.childNodes.splice(idx, 1)
      child.parentNode = null
    }
    return child
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.childNodes) child.parentNode = null
    this.childNodes = []
    for (const node of nodes) this.appendChild(node)
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  dispatch(type: string, init: { key?: string } = {}): FakeDomEvent {
    const ev: FakeDomEvent = {
      type,
      ...(init.key !== undefined ? { key: init.key } : {}),
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true
      },
    }
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev)
    return ev
  }

  queryAllByClass(cls: string): FakeElement[] {
    const out: FakeElement[] = []
    for (const child of this.childNodes) {
      if (child.classList.contains(cls)) out.push(child)
      out.push(...child.queryAllByClass(cls))
    }
    return out
  }
}

class FakeDocument {
  body: FakeElement
  constructor() {
    this.body = new FakeElement("body", this)
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this)
  }
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

const loadShim = async (
  send: Fetch,
  doc?: FakeDocument,
  key = KEY,
  // biome-ignore lint/suspicious/noExplicitAny: shim attaches dynamic google.maps globals onto window
): Promise<{ win: Record<string, any>; maps: any }> => {
  const win = fakeWindow(send) as Record<string, unknown>
  if (doc) win.document = doc
  await loadGoogleMapsScript(win as ReturnType<typeof fakeWindow>, send, BASE, key)
  // biome-ignore lint/suspicious/noExplicitAny: dynamic shim namespace
  return { win, maps: (win.google as any).maps }
}

// ---------------------------------------------------------------------------------------------
// #1318: CORS preflight on Places API (New) and Maps endpoints

describe("#1318: browser CORS preflight on Places API (New)", () => {
  test("OPTIONS /v1/places:autocomplete returns 200 with Google-like CORS headers", async () => {
    const runtime = createRuntime({ settings: { keys: [KEY] } })
    const res = await runtime.fetch(
      new Request(`${BASE}/v1/places:autocomplete`, {
        method: "OPTIONS",
        headers: {
          origin: "https://app.test",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      }),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.test")
    expect(res.headers.get("access-control-allow-methods")).toBe(
      "DELETE,GET,HEAD,OPTIONS,PATCH,POST,PUT",
    )
    expect(res.headers.get("access-control-allow-headers")).toBe("content-type")
    expect(res.headers.get("access-control-max-age")).toBe("3600")
  })

  test("allows X-Goog-Api-Key and X-Goog-FieldMask on preflight without requiring an API key", async () => {
    const runtime = createRuntime({ settings: { keys: [KEY] } })
    const res = await runtime.fetch(
      new Request(`${BASE}/v1/places/ChIJtest`, {
        method: "OPTIONS",
        headers: {
          origin: "https://app.test",
          "access-control-request-method": "GET",
          "access-control-request-headers": "x-goog-api-key, x-goog-fieldmask, content-type",
        },
      }),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.test")
    expect(res.headers.get("access-control-allow-headers")).toBe(
      "x-goog-api-key, x-goog-fieldmask, content-type",
    )

    // Without Origin or Access-Control-Request-Headers, defaults still allow Google headers.
    const bare = await runtime.fetch(
      new Request(`${BASE}/v1/places:autocomplete`, { method: "OPTIONS" }),
    )
    expect(bare.status).toBe(200)
    expect(bare.headers.get("access-control-allow-origin")).toBe("*")
    expect(bare.headers.get("access-control-allow-headers")).toContain("x-goog-api-key")
    expect(bare.headers.get("access-control-allow-headers")).toContain("x-goog-fieldmask")

    // Unknown paths still answer 404.
    const missing = await runtime.fetch(
      new Request(`${BASE}/does-not-exist`, { method: "OPTIONS" }),
    )
    expect(missing.status).toBe(404)
  })
})

// ---------------------------------------------------------------------------------------------
// #1310: Nested place fields such as geometry.location / geometry/location

describe("#1310: nested place fields in REST and Maps JS shim", () => {
  test("Place Details accepts geometry.location and geometry/location and returns only requested parts", async () => {
    const runtime = createRuntime()
    const auto = (await (
      await runtime.fetch(
        new Request(`${BASE}/maps/api/place/autocomplete/json?input=1625%20N%20Central&key=${KEY}`),
      )
    ).json()) as { predictions: { place_id: string }[] }
    const id = auto.predictions[0]?.place_id as string

    for (const fields of [
      "geometry.location,formatted_address",
      "geometry/location,formatted_address",
    ]) {
      const res = await runtime.fetch(
        new Request(
          `${BASE}/maps/api/place/details/json?place_id=${id}&fields=${encodeURIComponent(fields)}&key=${KEY}`,
        ),
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        status: string
        result: { formatted_address?: string; geometry?: Record<string, unknown> }
      }
      expect(body.status).toBe("OK")
      expect(Object.keys(body.result).sort()).toEqual(["formatted_address", "geometry"])
      expect(Object.keys(body.result.geometry ?? {})).toEqual(["location"])
      expect(body.result.geometry?.location).toEqual({
        lat: PHOENIX_DEMO_ADDRESS.lat,
        lng: PHOENIX_DEMO_ADDRESS.lng,
      })
    }

    // Viewport-only nested field
    const vpRes = (await (
      await runtime.fetch(
        new Request(
          `${BASE}/maps/api/place/details/json?place_id=${id}&fields=geometry/viewport&key=${KEY}`,
        ),
      )
    ).json()) as { status: string; result: { geometry: Record<string, unknown> } }
    expect(vpRes.status).toBe("OK")
    expect(Object.keys(vpRes.result.geometry)).toEqual(["viewport"])

    // Unknown nested field is still INVALID_REQUEST
    const bad = (await (
      await runtime.fetch(
        new Request(
          `${BASE}/maps/api/place/details/json?place_id=${id}&fields=geometry.bogus&key=${KEY}`,
        ),
      )
    ).json()) as { status: string; error_message: string }
    expect(bad.status).toBe("INVALID_REQUEST")
    expect(bad.error_message).toContain("geometry.bogus")

    // FindPlaceFromText also honours nested geometry.location
    const find = (await (
      await runtime.fetch(
        new Request(
          `${BASE}/maps/api/place/findplacefromtext/json?input=1625%20N%20Central&inputtype=textquery&fields=geometry.location&key=${KEY}`,
        ),
      )
    ).json()) as { status: string; candidates: { geometry: Record<string, unknown> }[] }
    expect(find.status).toBe("OK")
    expect(Object.keys(find.candidates[0]?.geometry ?? {})).toEqual(["location"])
  })

  test("Maps JS shim translates dot-path fields and wraps partial geometry", async () => {
    const runtime = createRuntime()
    const seenUrls: string[] = []
    const send: Fetch = (req) => {
      seenUrls.push(req.url)
      return runtime.fetch(req)
    }
    const { maps } = await loadShim(send)
    const ac = new maps.places.AutocompleteService()
    const { predictions } = await ac.getPlacePredictions({ input: "1625 N Central" })
    const placeId = predictions[0].place_id

    const ps = new maps.places.PlacesService()
    const locOnly = await ps.getDetails({
      placeId,
      fields: ["geometry.location", "formatted_address"],
    })
    expect(seenUrls.some((u) => u.includes("fields=geometry%2Flocation%2Cformatted_address"))).toBe(
      true,
    )
    expect(locOnly.formatted_address).toBe("1625 N Central Ave, Phoenix, AZ 85004, USA")
    expect(locOnly.geometry.location.lat()).toBe(PHOENIX_DEMO_ADDRESS.lat)
    expect(locOnly.geometry.location.lng()).toBe(PHOENIX_DEMO_ADDRESS.lng)
    expect(locOnly.geometry.viewport).toBeUndefined()

    const vpOnly = await ps.getDetails({ placeId, fields: ["geometry.viewport"] })
    expect(vpOnly.geometry.location).toBeUndefined()
    expect(vpOnly.geometry.viewport.getSouthWest().lat()).toBeLessThan(PHOENIX_DEMO_ADDRESS.lat)
    expect(vpOnly.geometry.viewport.getNorthEast().lat()).toBeGreaterThan(PHOENIX_DEMO_ADDRESS.lat)
  })
})

// ---------------------------------------------------------------------------------------------
// #1327: Optionally expand abbreviated route names in long_name

describe("#1327: optional route name expansion in long_name / v1 longText", () => {
  test("without expandRouteNames, long_name matches short_name as before", async () => {
    const runtime = createRuntime()
    const auto = (await (
      await runtime.fetch(
        new Request(`${BASE}/maps/api/place/autocomplete/json?input=1625%20N%20Central&key=${KEY}`),
      )
    ).json()) as { predictions: { place_id: string }[] }
    const id = auto.predictions[0]?.place_id as string

    const details = (await (
      await runtime.fetch(
        new Request(`${BASE}/maps/api/place/details/json?place_id=${id}&key=${KEY}`),
      )
    ).json()) as {
      result: { address_components: { long_name: string; short_name: string; types: string[] }[] }
    }
    const route = details.result.address_components.find((c) => c.types.includes("route"))
    expect(route).toEqual({
      long_name: "N Central Ave",
      short_name: "N Central Ave",
      types: ["route"],
    })
  })

  test("with expandRouteNames: true, directions and street types expand in legacy and v1", async () => {
    const runtime = createRuntime({ expandRouteNames: true })
    const detailsFor = async (query: string) => {
      const auto = (await (
        await runtime.fetch(
          new Request(
            `${BASE}/maps/api/place/autocomplete/json?input=${encodeURIComponent(query)}&key=${KEY}`,
          ),
        )
      ).json()) as { predictions: { place_id: string }[] }
      const id = auto.predictions[0]?.place_id as string
      const legacy = (await (
        await runtime.fetch(
          new Request(`${BASE}/maps/api/place/details/json?place_id=${id}&key=${KEY}`),
        )
      ).json()) as {
        result: { address_components: { long_name: string; short_name: string; types: string[] }[] }
      }
      const v1 = (await (
        await runtime.fetch(
          new Request(`${BASE}/v1/places/${id}`, {
            headers: { "X-Goog-Api-Key": KEY, "X-Goog-FieldMask": "addressComponents" },
          }),
        )
      ).json()) as {
        addressComponents: { longText: string; shortText: string; types: string[] }[]
      }
      return {
        legacyRoute: legacy.result.address_components.find((c) => c.types.includes("route")),
        v1Route: v1.addressComponents.find((c) => c.types.includes("route")),
      }
    }

    const central = await detailsFor("1625 N Central")
    expect(central.legacyRoute).toEqual({
      long_name: "North Central Avenue",
      short_name: "N Central Ave",
      types: ["route"],
    })
    expect(central.v1Route).toEqual({
      longText: "North Central Avenue",
      shortText: "N Central Ave",
      types: ["route"],
    })

    // Trailing directional + street type
    const penn = await detailsFor("1350 Pennsylvania Ave NW")
    expect(penn.legacyRoute?.long_name).toBe("Pennsylvania Avenue Northwest")
    expect(penn.legacyRoute?.short_name).toBe("Pennsylvania Ave NW")

    // Middle initial is preserved, trailing street type expanded
    const ray = await detailsFor("400 Robert D Ray Dr")
    expect(ray.legacyRoute?.long_name).toBe("Robert D Ray Drive")
    expect(ray.legacyRoute?.short_name).toBe("Robert D Ray Dr")
  })

  test("corpus row with explicit long_name wins over automatic expansion", async () => {
    const runtime = createRuntime({
      expandRouteNames: true,
      corpus: [
        {
          ...PHOENIX_DEMO_ADDRESS,
          id: "custom-long",
          line1: "1625 N Central Ave",
          long_name: "North Central Parkway Custom",
        },
      ],
    })
    const auto = (await (
      await runtime.fetch(
        new Request(`${BASE}/maps/api/place/autocomplete/json?input=1625%20N%20Central&key=${KEY}`),
      )
    ).json()) as { predictions: { place_id: string }[] }
    const id = auto.predictions[0]?.place_id as string

    const details = (await (
      await runtime.fetch(
        new Request(`${BASE}/maps/api/place/details/json?place_id=${id}&key=${KEY}`),
      )
    ).json()) as {
      result: { address_components: { long_name: string; short_name: string; types: string[] }[] }
    }
    const route = details.result.address_components.find((c) => c.types.includes("route"))
    expect(route).toEqual({
      long_name: "North Central Parkway Custom",
      short_name: "N Central Ave",
      types: ["route"],
    })

    // Also works when added via PUT /__admin/corpus and toggled via PUT /__admin/settings
    const runtime2 = createRuntime()
    const putCorpus = await runtime2.fetch(
      new Request(`${BASE}/__admin/corpus`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          addresses: [
            {
              line1: "100 E Oak St",
              city: "Austin",
              state: "TX",
              zip: "78701",
              long_name: "East Oak Boulevard",
            },
          ],
        }),
      }),
    )
    expect(putCorpus.status).toBe(200)
    const putSettings = await runtime2.fetch(
      new Request(`${BASE}/__admin/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expandRouteNames: true }),
      }),
    )
    expect(putSettings.status).toBe(200)
    const auto2 = (await (
      await runtime2.fetch(
        new Request(`${BASE}/maps/api/place/autocomplete/json?input=100%20E%20Oak&key=${KEY}`),
      )
    ).json()) as { predictions: { place_id: string }[] }
    const id2 = auto2.predictions[0]?.place_id as string
    const det2 = (await (
      await runtime2.fetch(
        new Request(`${BASE}/maps/api/place/details/json?place_id=${id2}&key=${KEY}`),
      )
    ).json()) as {
      result: { address_components: { long_name: string; short_name: string; types: string[] }[] }
    }
    expect(det2.result.address_components.find((c) => c.types.includes("route"))).toEqual({
      long_name: "East Oak Boulevard",
      short_name: "E Oak St",
      types: ["route"],
    })
  })
})

// ---------------------------------------------------------------------------------------------
// #1326: google.maps.event and Circle in the Maps JavaScript shim

describe("#1326: google.maps.event and Circle in the Maps JS shim", () => {
  test("event addListener, addListenerOnce, removeListener, clearListeners, clearInstanceListeners, trigger", async () => {
    const runtime = createRuntime()
    const { maps } = await loadShim((req) => runtime.fetch(req))
    const instance = {}
    const calls: string[] = []

    const h1 = maps.event.addListener(instance, "place_changed", (arg: string) =>
      calls.push(`a:${arg}`),
    )
    maps.event.addListenerOnce(instance, "place_changed", (arg: string) =>
      calls.push(`once:${arg}`),
    )
    maps.event.addListener(instance, "other", () => calls.push("other"))

    maps.event.trigger(instance, "place_changed", "1")
    expect(calls).toEqual(["a:1", "once:1"])

    maps.event.trigger(instance, "place_changed", "2")
    expect(calls).toEqual(["a:1", "once:1", "a:2"])

    maps.event.removeListener(h1)
    maps.event.trigger(instance, "place_changed", "3")
    expect(calls).toEqual(["a:1", "once:1", "a:2"])

    // clearListeners only clears that event
    maps.event.addListener(instance, "place_changed", () => calls.push("b"))
    maps.event.clearListeners(instance, "place_changed")
    maps.event.trigger(instance, "place_changed")
    maps.event.trigger(instance, "other")
    expect(calls).toEqual(["a:1", "once:1", "a:2", "other"])

    // clearInstanceListeners removes all listeners on instance
    maps.event.clearInstanceListeners(instance)
    maps.event.trigger(instance, "other")
    expect(calls).toEqual(["a:1", "once:1", "a:2", "other"])
  })

  test("Circle accepts center/radius and getBounds() returns a LatLngBounds around it", async () => {
    const runtime = createRuntime()
    const { maps } = await loadShim((req) => runtime.fetch(req))
    const center = { lat: 33.4665, lng: -112.0738 }
    const circle = new maps.Circle({ center, radius: 10_000 })

    expect(circle.getCenter()).toBeInstanceOf(maps.LatLng)
    expect(circle.getCenter().lat()).toBe(center.lat)
    expect(circle.getCenter().lng()).toBe(center.lng)
    expect(circle.getRadius()).toBe(10_000)

    const bounds = circle.getBounds()
    expect(bounds).toBeInstanceOf(maps.LatLngBounds)
    expect(bounds.getSouthWest().lat()).toBeLessThan(center.lat)
    expect(bounds.getNorthEast().lat()).toBeGreaterThan(center.lat)
    expect(bounds.getSouthWest().lng()).toBeLessThan(center.lng)
    expect(bounds.getNorthEast().lng()).toBeGreaterThan(center.lng)

    const mapsLib = await maps.importLibrary("maps")
    expect(mapsLib.Circle).toBe(maps.Circle)
    const coreLib = await maps.importLibrary("core")
    expect(coreLib.event).toBe(maps.event)
  })
})

// ---------------------------------------------------------------------------------------------
// #1309: places.Autocomplete widget in the Maps JavaScript shim

describe("#1309: google.maps.places.Autocomplete widget", () => {
  test("typing lists up to five .pac-item rows; clicking selects, sets input, fires place_changed once", async () => {
    const runtime = createRuntime({
      corpus: Array.from({ length: 6 }, (_, i) => ({
        ...PHOENIX_DEMO_ADDRESS,
        id: `ac-${i}`,
        line1: `${1625 + i} N Central Ave`,
      })),
    })
    const doc = new FakeDocument()
    const wrapper = doc.createElement("div")
    const input = doc.createElement("input")
    wrapper.appendChild(input)
    doc.body.appendChild(wrapper)

    const { maps } = await loadShim((req) => runtime.fetch(req), doc)
    const ac = new maps.places.Autocomplete(input, {
      types: ["address"],
      componentRestrictions: { country: "us" },
      fields: ["address_components", "formatted_address", "geometry.location", "place_id"],
    })

    let fired = 0
    const listener = ac.addListener("place_changed", () => {
      fired += 1
    })

    input.value = "N Central"
    input.dispatch("input")
    await flush()

    const [container] = wrapper.queryAllByClass("pac-container")
    expect(container).toBeDefined()
    expect(container?.style.display).not.toBe("none")
    const items = container?.queryAllByClass("pac-item") ?? []
    expect(items).toHaveLength(5)
    expect(items[0]?.fullText).toContain("1625 N Central Ave")

    // mousedown followed by click fires place_changed only once
    items[0]?.dispatch("mousedown")
    items[0]?.dispatch("click")
    await flush()

    expect(fired).toBe(1)
    expect(container?.style.display).toBe("none")
    expect(input.value).toBe("1625 N Central Ave, Phoenix, AZ 85004, USA")
    const place = ac.getPlace()
    expect(place.formatted_address).toBe("1625 N Central Ave, Phoenix, AZ 85004, USA")
    expect(place.place_id).toMatch(/^ChIJ/)
    expect(place.address_components).toBeInstanceOf(Array)
    expect(place.geometry.location.lat()).toBe(PHOENIX_DEMO_ADDRESS.lat)
    expect(place.geometry.viewport).toBeUndefined()

    // remove() unsubscribes
    listener.remove()
    maps.event.trigger(ac, "place_changed")
    expect(fired).toBe(1)
  })

  test("keyboard ArrowDown/ArrowUp/Enter selects the highlighted row", async () => {
    const runtime = createRuntime()
    const doc = new FakeDocument()
    const input = doc.createElement("input")
    doc.body.appendChild(input)

    const { maps } = await loadShim((req) => runtime.fetch(req), doc)
    const ac = new maps.places.Autocomplete(input, {
      fields: ["formatted_address", "place_id"],
    })
    let fired = 0
    ac.addListener("place_changed", () => {
      fired += 1
    })

    input.value = "Phoenix"
    input.dispatch("input")
    await flush()

    const [container] = doc.body.queryAllByClass("pac-container")
    const items = container?.queryAllByClass("pac-item") ?? []
    expect(items.length).toBeGreaterThanOrEqual(2)

    input.dispatch("keydown", { key: "ArrowDown" })
    expect(items[0]?.classList.contains("pac-item-selected")).toBe(true)
    input.dispatch("keydown", { key: "ArrowDown" })
    expect(items[1]?.classList.contains("pac-item-selected")).toBe(true)
    input.dispatch("keydown", { key: "ArrowUp" })
    expect(items[0]?.classList.contains("pac-item-selected")).toBe(true)

    const enterEv = input.dispatch("keydown", { key: "Enter" })
    expect(enterEv.defaultPrevented).toBe(true)
    await flush()

    expect(fired).toBe(1)
    expect(ac.getPlace().formatted_address).toBe("1625 N Central Ave, Phoenix, AZ 85004, USA")
    expect(container?.style.display).toBe("none")
  })

  test("stale answer never replaces newer list, and late answer after blur never reopens list", async () => {
    const runtime = createRuntime()
    const deferred: Array<{ url: string; release: () => void }> = []
    const send: Fetch = (req) => {
      if (req.url.includes("/maps/api/place/autocomplete/json")) {
        return new Promise<Response>((resolve) => {
          deferred.push({
            url: req.url,
            release: () => {
              runtime.fetch(req).then(resolve)
            },
          })
        })
      }
      return runtime.fetch(req)
    }

    const doc = new FakeDocument()
    const input = doc.createElement("input")
    doc.body.appendChild(input)
    const { maps } = await loadShim(send, doc)
    new maps.places.Autocomplete(input)

    // First typing: "Phoenix"
    input.value = "Phoenix"
    input.dispatch("input")
    // Second typing: "Denver" (before first answers)
    input.value = "Denver"
    input.dispatch("input")
    expect(deferred).toHaveLength(2)

    // Newer ("Denver") resolves first
    deferred[1]?.release()
    await flush()
    const [container] = doc.body.queryAllByClass("pac-container")
    expect(container?.queryAllByClass("pac-item")[0]?.fullText).toContain("Bannock St")

    // Older ("Phoenix") resolves late -> must NOT overwrite Denver
    deferred[0]?.release()
    await flush()
    expect(container?.queryAllByClass("pac-item")[0]?.fullText).toContain("Bannock St")

    // Now type again, blur before response arrives, then release response -> list stays closed
    input.value = "Seattle"
    input.dispatch("input")
    expect(deferred).toHaveLength(3)
    input.dispatch("blur")
    expect(container?.style.display).toBe("none")

    deferred[2]?.release()
    await flush()
    expect(container?.style.display).toBe("none")
    expect(container?.queryAllByClass("pac-item")).toHaveLength(0)
  })

  test("componentRestrictions, empty/no-match clearing, setters, and autocomplete_over_query_limit", async () => {
    const runtime = createRuntime()
    const doc = new FakeDocument()
    const input = doc.createElement("input")
    doc.body.appendChild(input)

    const { maps } = await loadShim((req) => runtime.fetch(req), doc)
    const ac = new maps.places.Autocomplete(input, { componentRestrictions: { country: "us" } })
    const [container] = doc.body.queryAllByClass("pac-container")

    // Non-US restriction filters out US corpus
    ac.setComponentRestrictions({ country: "ca" })
    input.value = "1625 N Central"
    input.dispatch("input")
    await flush()
    expect(container?.style.display).toBe("none")

    // Restore US restriction via setOptions
    ac.setOptions({ componentRestrictions: { country: "us" }, types: ["address"] })
    ac.setFields(["place_id"])
    ac.setBounds(
      new maps.Circle({ center: { lat: 33.46, lng: -112.07 }, radius: 5000 }).getBounds(),
    )
    input.value = "1625 N Central"
    input.dispatch("input")
    await flush()
    expect(container?.queryAllByClass("pac-item")).toHaveLength(1)

    // Clearing input hides list
    input.value = ""
    input.dispatch("input")
    await flush()
    expect(container?.style.display).toBe("none")

    // Unmatched text hides list
    input.value = "zzqx nowhere"
    input.dispatch("input")
    await flush()
    expect(container?.style.display).toBe("none")

    // autocomplete_over_query_limit hides list without throwing
    runtime.applyPreset("autocomplete_over_query_limit", "default", { count: 1 })
    input.value = "1625 N Central"
    input.dispatch("input")
    await flush()
    expect(container?.style.display).toBe("none")
    expect(container?.queryAllByClass("pac-item")).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------------------------
// #1328: AutocompleteSuggestion, PlacePrediction, and Place in the Maps JavaScript shim

describe("#1328: AutocompleteSuggestion and Place in the Maps JS shim", () => {
  test("suggestions lead to the same place as REST API and forward sessionToken to request log", async () => {
    const runtime = createRuntime()
    const { maps } = await loadShim((req) => runtime.fetch(req))
    const placesLib = await maps.importLibrary("places")

    const token = new placesLib.AutocompleteSessionToken()
    const { suggestions } = await placesLib.AutocompleteSuggestion.fetchAutocompleteSuggestions({
      input: "1625 N Central",
      sessionToken: token,
    })

    expect(suggestions).toHaveLength(1)
    const pred = suggestions[0].placePrediction
    expect(pred).toBeInstanceOf(placesLib.PlacePrediction)
    expect(pred.placeId).toMatch(/^ChIJ/)
    expect(pred.text.text).toBe("1625 N Central Ave, Phoenix, AZ, USA")
    expect(pred.mainText.text).toBe("1625 N Central Ave")
    expect(pred.secondaryText.text).toBe("Phoenix, AZ, USA")

    // Compare against REST API
    const restRes = (await (
      await runtime.fetch(
        new Request(`${BASE}/v1/places:autocomplete`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Goog-Api-Key": KEY },
          body: JSON.stringify({ input: "1625 N Central" }),
        }),
      )
    ).json()) as { suggestions: { placePrediction: { placeId: string } }[] }
    expect(pred.placeId).toBe(restRes.suggestions[0]?.placePrediction.placeId)

    const place = pred.toPlace()
    expect(place).toBeInstanceOf(placesLib.Place)
    const { place: fetched } = await place.fetchFields({
      fields: ["addressComponents", "formattedAddress", "location"],
    })
    expect(fetched).toBe(place)
    expect(place.formattedAddress).toBe("1625 N Central Ave, Phoenix, AZ 85004, USA")
    expect(place.location).toBeInstanceOf(maps.LatLng)
    expect(place.location.lat()).toBe(PHOENIX_DEMO_ADDRESS.lat)
    expect(place.location.lng()).toBe(PHOENIX_DEMO_ADDRESS.lng)
    expect(place.addressComponents).toEqual(
      expect.arrayContaining([
        { longText: "1625", shortText: "1625", types: ["street_number"] },
        { longText: "N Central Ave", shortText: "N Central Ave", types: ["route"] },
      ]),
    )

    // Session token was recorded in the request log for both v1 calls
    const logRes = (await (
      await runtime.fetch(new Request(`${BASE}/__admin/requests`))
    ).json()) as { requests: { operationId?: string; ids?: Record<string, string> }[] }
    const v1Auto = logRes.requests.find(
      (e) => e.operationId === "PlacesV1Autocomplete" && e.ids?.sessionToken === String(token),
    )
    const v1Det = logRes.requests.find(
      (e) => e.operationId === "PlacesV1Details" && e.ids?.sessionToken === String(token),
    )
    expect(v1Auto).toBeDefined()
    expect(v1Det).toBeDefined()
  })

  test("unknown field rejects fetchFields, and fault presets reject promises", async () => {
    const runtime = createRuntime()
    const { maps } = await loadShim((req) => runtime.fetch(req))
    const { suggestions } = await maps.places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
      input: "1625 N Central",
    })
    const placeId = suggestions[0].placePrediction.placeId

    const place = new maps.places.Place({ id: placeId })
    await expect(place.fetchFields({ fields: ["notAValidField"] })).rejects.toThrow()

    // Fault preset on autocomplete
    runtime.applyPreset("autocomplete_over_query_limit", "default", { count: 1 })
    await expect(
      maps.places.AutocompleteSuggestion.fetchAutocompleteSuggestions({ input: "1625 N Central" }),
    ).rejects.toThrow(/RESOURCE_EXHAUSTED/)

    // Fault preset on details
    runtime.applyPreset("over_query_limit", "default", { count: 1 })
    await expect(place.fetchFields({ fields: ["formattedAddress"] })).rejects.toThrow(
      /RESOURCE_EXHAUSTED/,
    )
  })
})
