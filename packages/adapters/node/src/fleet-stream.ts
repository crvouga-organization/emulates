import { createHash } from "node:crypto"

export type StreamEvidence = {
  events: { hash: string; bytes: number; keepalive: boolean; at: number }[]
  end: "open" | "eof" | "error" | "cancel" | "truncated"
  bytes: number
  chunks?: number[]
  tailHash?: string
}

// Tap the application's reads. A clone/tee would keep pulling an idle branch.
export function observeStream(
  response: Response,
  now: () => number,
  active: () => boolean,
  reserve: (bytes: number) => boolean,
  limit = 65536,
  cancelAt?: number,
  chunks = false,
) {
  const evidence: StreamEvidence = { events: [], end: "open", bytes: 0 }
  if (chunks) evidence.chunks = []
  const start = now(),
    reader = response.body?.getReader()
  let pending = Buffer.alloc(0)
  const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex")
  function end(reason: StreamEvidence["end"]) {
    if (evidence.end !== "open") return
    evidence.end = reason
    if (pending.length) evidence.tailHash = digest(pending)
    pending = Buffer.alloc(0)
  }
  function record(chunk: Uint8Array) {
    if (evidence.end !== "open") return
    if (!active() || evidence.bytes + chunk.length > limit) {
      end("truncated")
      return
    }
    if (evidence.chunks) {
      if (!reserve(String(chunk.length).length + 1)) {
        end("truncated")
        return
      }
      evidence.chunks.push(chunk.length)
    }
    evidence.bytes += chunk.length
    pending = Buffer.concat([pending, chunk])
    let offset = 0
    for (const match of pending
      .toString("latin1")
      .matchAll(/(?:\r\n|\r(?!\n)|\n)(?:\r\n|\n|\r(?!\n|$))/g)) {
      const next = match.index + match[0].length
      const frame = pending.subarray(offset, next)
      const entry = {
        hash: digest(frame),
        bytes: frame.length,
        keepalive: frame[0] === 58,
        at: now() - start,
      }
      if (!reserve(Buffer.byteLength(JSON.stringify(entry)) + 1)) {
        end("truncated")
        return
      }
      evidence.events.push(entry)
      offset = next
    }
    pending = pending.subarray(offset)
  }
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (cancelAt === evidence.bytes) {
            end("cancel")
            controller.close()
            void reader?.cancel().catch(() => {})
            return
          }
          const item = await reader?.read()
          if (!item || item.done) {
            end("eof")
            controller.close()
            return
          }
          const chunk =
            cancelAt === undefined ? item.value : item.value.subarray(0, cancelAt - evidence.bytes)
          record(chunk)
          controller.enqueue(chunk)
        } catch (error) {
          end("error")
          controller.error(error)
        }
      },
      cancel(reason) {
        end("cancel")
        return reader?.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
  return {
    evidence,
    response: new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
  }
}
