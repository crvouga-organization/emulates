import { expect, test } from "bun:test"
import { relayAddresses, sourceKey, sourceOf } from "../src/source.js"

test("IPv4 is one source per address and IPv6 one per /48, whatever the spelling", () => {
  expect(sourceOf("192.0.2.1")).toBe("192.0.2.1")
  expect(sourceOf("::ffff:192.0.2.1")).toBe("192.0.2.1")
  for (const spelling of [
    "2001:db8:5::1",
    "2001:0DB8:0005:ffff:ffff:ffff:ffff:ffff",
    "2001:db8:5::",
    "2001:db8:5:1::2:3",
  ])
    expect(sourceOf(spelling)).toBe("2001:0db8:0005::/48")
  expect(sourceOf("::1")).toBe("0000:0000:0000::/48")
  expect(sourceOf("2001:db8:6::1")).not.toBe(sourceOf("2001:db8:5::1"))
  // Malformed input shares one bucket instead of minting fresh identities.
  for (const bad of [
    null,
    "",
    "256.1.1.1",
    "1:2:3:4:5:6:7:8:9",
    "1::2::3",
    "1:2:3:4:5:6:7::8",
    "g::1",
    "::ffff:999.0.0.1",
    "x".repeat(46),
  ])
    expect(sourceOf(bad)).toBe("invalid")
})

test("source keys are short, scoped and keyed when a secret exists", async () => {
  const plain = await sourceKey(undefined, "http/1", "192.0.2.1")
  expect(plain).toMatch(/^[0-9a-f]{16}$/)
  expect(await sourceKey(undefined, "tcp/1", "192.0.2.1")).not.toBe(plain)
  expect(await sourceKey(undefined, "http/2", "192.0.2.1")).not.toBe(plain)
  const keyed = await sourceKey("k".repeat(32), "http/1", "192.0.2.1")
  expect(keyed).not.toBe(plain)
  expect(await sourceKey("k".repeat(32), "http/1", "192.0.2.1")).toBe(keyed)
})

test("relay addresses come from configuration or DNS, and survive resolver failures", async () => {
  expect([...(await relayAddresses("198.51.100.7,198.51.100.8"))]).toEqual([
    "198.51.100.7",
    "198.51.100.8",
  ])
  let calls = 0
  const answer = (async () => {
    calls++
    return Response.json({
      Answer: [
        { type: 5, data: "alias.example." },
        { type: 1, data: "203.0.113.4" },
        { type: 1, data: "not-an-ip" },
      ],
    })
  }) as unknown as typeof fetch
  const [first, second] = await Promise.all([
    relayAddresses(undefined, answer),
    relayAddresses(undefined, answer),
  ])
  expect([...first]).toEqual(["203.0.113.4"])
  expect(second).toBe(first)
  expect(calls).toBe(1)
  expect([...(await relayAddresses(undefined, answer))]).toEqual(["203.0.113.4"])
  expect(calls).toBe(1)
  const now = Date.now
  try {
    Date.now = () => now() + 61_000
    const broken = (async () => {
      throw Error("offline")
    }) as unknown as typeof fetch
    expect([...(await relayAddresses(undefined, broken))]).toEqual(["203.0.113.4"])
  } finally {
    Date.now = now
  }
})
