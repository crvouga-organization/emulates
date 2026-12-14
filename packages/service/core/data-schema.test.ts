import { expect, test } from "bun:test"
import { upgradeSnapshot } from "./src/data-schema.js"
import { createRuntime } from "./src/index.js"

const seed = {
  format: "mockingbird.snapshot/v1",
  records: [
    { collection: "notes", id: "a", value: { extra: { future: true } } },
    { collection: "notes", id: "b", raw: "plain" },
  ],
} as const
const open = () =>
  createRuntime({
    name: "fixture",
    create: () => ({ fetch: async () => new Response("ok"), reset: async () => {} }),
  })

test("minimal handwritten seeds keep order, raw text, opaque values and synthesized counters", () => {
  const runtime = open()
  const point = runtime.fleetImport("default", seed)
  const saved = runtime.fleetExport(point)
  expect(saved).toMatchObject({
    schemaVersion: 1,
    service: "fixture",
    records: [
      { ...seed.records[0], seq: 1 },
      { ...seed.records[1], seq: 2 },
    ],
    sequences: [{ name: "notes", kind: "collection", value: 2 }],
  })
  expect(runtime.fleetExport(runtime.fleetImport("default", saved))).toEqual(saved)
  expect(seed).not.toHaveProperty("schemaVersion")
})

test("ordered migrations retry from immutable input, advance once and refuse newer data on rollback", () => {
  const original = structuredClone(seed)
  const failed = () =>
    upgradeSnapshot("fixture", seed, {
      current: 2,
      steps: [
        (doc) => {
          doc.records.pop()
          throw Error("failed migration")
        },
      ],
    })
  expect(failed).toThrow("failed migration")
  expect(failed).toThrow("failed migration")
  expect(seed).toEqual(original)
  const upgrade = (input: unknown) =>
    upgradeSnapshot("fixture", input, {
      current: 3,
      steps: [(doc) => ({ ...doc, seed: 12 }), (doc) => ({ ...doc, virtualTime: doc.seed === 12 })],
    })
  const next = upgrade(seed)
  expect(next).toMatchObject({ schemaVersion: 3, virtualTime: true, seed: 12 })
  expect(upgrade(next)).toEqual(next)
  expect(upgrade(seed)).toEqual(next)
  expect(() => upgradeSnapshot("fixture", next)).toThrow("schema")
  expect(() => upgradeSnapshot("fixture", seed, { current: 2, steps: [] })).toThrow("schema")
  expect(() =>
    upgradeSnapshot("fixture", seed, {
      current: 2,
      steps: [(doc) => ({ ...doc, service: "other" })],
    }),
  ).toThrow("identity")
})

test("invalid metadata and unknown semantics never become an importable checkpoint", () => {
  const runtime = open()
  const seq = { name: "notes", kind: "collection", value: 2 }
  for (const delta of [
    ...[null, 0, -1, 1.1, "1", 2, Number.MAX_SAFE_INTEGER + 1].map((schemaVersion) => ({
      schemaVersion,
    })),
    { format: "future" },
    { service: "other" },
    { future: true },
    { rng: null },
    { clock: { now: 1, frozen: true, future: true } },
    { records: [{ ...seed.records[0], future: true }] },
    { sequences: [seq, seq] },
  ]) {
    const doc = { ...seed, ...delta }
    expect(() => runtime.fleetImport("default", doc)).toThrow()
  }
})
