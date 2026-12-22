import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createRedis, manualClock } from "../src/index.ts"
import { createRespServer } from "../src/transport.ts"
import { request, sections, shownReply, TRANSCRIPT } from "./transcript.ts"

/** A connection that takes one request at a time and returns the bytes of its reply. */
const connection = () => {
  const redis = createRedis({ clock: manualClock(1_700_000_000_000) })
  let feed: (chunk: Uint8Array) => void = () => undefined
  let hear: (chunk: Uint8Array) => void = () => undefined
  void createRespServer(redis).accept({
    on: (event, listener) => {
      if (event === "data") feed = listener as (chunk: Uint8Array) => void
    },
    write: (chunk) => hear(chunk),
    end: () => undefined,
    destroy: () => undefined,
  })
  return (bytes: Uint8Array) =>
    new Promise<Uint8Array>((resolve) => {
      hear = resolve
      feed(bytes)
    })
}

describe("replies of redis-server 7.2.4", () => {
  for (const { title, commands } of sections(readFileSync(TRANSCRIPT, "utf8")))
    test(title, async () => {
      const ask = connection()
      const got: string[] = []
      for (const { line } of commands) got.push(`${line} → ${shownReply(await ask(request(line)))}`)
      expect(got).toEqual(commands.map(({ line, reply }) => `${line} → ${reply}`))
    })
})
