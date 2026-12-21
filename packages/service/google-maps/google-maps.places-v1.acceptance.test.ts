import { describe, expect, test } from "bun:test"
import { createRuntime, PHOENIX_DEMO_ADDRESS } from "./src/index.js"

const base = "http://maps.mock"
const key = "places-v1-test"
const sessionToken = "places-v1-test-session"

const harness = () => {
  const runtime = createRuntime({
    settings: { keys: [key] },
    corpus: Array.from({ length: 6 }, (_, index) => ({
      ...PHOENIX_DEMO_ADDRESS,
      id: `central-${index}`,
      line1: `${1625 + index} N Central Ave`,
    })),
  })
  const autocomplete = (input: string, filters: Record<string, unknown> = {}, apiKey = key) =>
    runtime.fetch(
      new Request(`${base}/v1/places:autocomplete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Goog-Api-Key": apiKey },
        body: JSON.stringify({
          input,
          sessionToken,
          includedRegionCodes: ["us"],
          includedPrimaryTypes: ["street_address", "premise", "subpremise"],
          ...filters,
        }),
      }),
    )
  const details = (id: string, mask?: string, apiKey = key) =>
    runtime.fetch(
      new Request(`${base}/v1/places/${id}?sessionToken=${sessionToken}`, {
        headers: { "X-Goog-Api-Key": apiKey, ...(mask ? { "X-Goog-FieldMask": mask } : {}) },
      }),
    )
  return { autocomplete, details, runtime }
}

describe("Places API (New) v1 address selection", () => {
  test("returns up to five selectable address predictions", async () => {
    const { autocomplete } = harness()
    const response = await autocomplete("N Central")
    expect(response.status).toBe(200)
    const { suggestions } = await response.json()
    expect(suggestions).toHaveLength(5)
    expect(
      new Set(
        suggestions.map((s: { placePrediction: { placeId: string } }) => s.placePrediction.placeId),
      ).size,
    ).toBe(5)
    expect(suggestions[0].placePrediction).toMatchObject({
      placeId: expect.stringMatching(/^ChIJ/),
      text: { text: "1625 N Central Ave, Phoenix, AZ, USA" },
      structuredFormat: {
        mainText: { text: "1625 N Central Ave" },
        secondaryText: { text: "Phoenix, AZ, USA" },
      },
    })
  })

  test("selects an address with the same session token and returns only masked components", async () => {
    const { autocomplete, details } = harness()
    const prediction = await autocomplete("1625 N Central")
    expect(prediction.status).toBe(200)
    const { suggestions } = await prediction.json()
    const response = await details(suggestions[0].placePrediction.placeId, "addressComponents")
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(Object.keys(body)).toEqual(["addressComponents"])
    expect(body.addressComponents).toEqual(
      expect.arrayContaining([
        { longText: "1625", shortText: "1625", types: ["street_number"] },
        { longText: "N Central Ave", shortText: "N Central Ave", types: ["route"] },
        { longText: "Phoenix", shortText: "Phoenix", types: ["locality", "political"] },
        {
          longText: "Arizona",
          shortText: "AZ",
          types: ["administrative_area_level_1", "political"],
        },
        { longText: "85004", shortText: "85004", types: ["postal_code"] },
      ]),
    )
  })

  test("returns a JSON error for a missing field mask or a refused API key", async () => {
    const { autocomplete, details } = harness()
    for (const response of await Promise.all([
      details("unused"),
      details("unused", "addressComponents", "refused"),
      autocomplete("N Central", {}, "refused"),
    ])) {
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: { code: 400, status: "INVALID_ARGUMENT" },
      })
    }
  })

  test("reuses the autocomplete quota preset with a v1 error envelope", async () => {
    const { autocomplete, runtime } = harness()
    const configured = await runtime.fetch(
      new Request(`${base}/__admin/faults`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preset: "autocomplete_over_query_limit" }),
      }),
    )
    expect(configured.ok).toBe(true)
    const response = await autocomplete("N Central")
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({
      error: { code: 429, status: "RESOURCE_EXHAUSTED" },
    })
  })

  test("returns no predictions for a missing address or a filter that excludes the corpus", async () => {
    const { autocomplete } = harness()
    for (const response of await Promise.all([
      autocomplete("987 Imaginary Lane Phoenix"),
      autocomplete("N Central", { includedRegionCodes: ["ca"] }),
      autocomplete("N Central", { includedPrimaryTypes: ["subpremise"] }),
    ])) {
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({})
    }
  })
})
