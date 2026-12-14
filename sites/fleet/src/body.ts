// Keep slow uploads out of the Durable Object. Inside the object a stalled
// response must not hold the per-fleet lock or allow speculative state to commit.
export async function readBounded(
  body: ReadableStream<Uint8Array>,
  limit: number,
  timeoutMs: number,
) {
  const reader = body.getReader()
  // Bound memory even if the sender splits the body into one-byte chunks.
  let bytes = new Uint8Array(0)
  let size = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs)
  })
  const read = async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return new Blob([bytes.subarray(0, size)])
      const next = size + value.byteLength
      if (next > limit) return "oversize" as const
      if (next > bytes.length) {
        const grown = new Uint8Array(Math.min(limit, Math.max(next, bytes.length * 2)))
        grown.set(bytes)
        bytes = grown
      }
      bytes.set(value, size)
      size = next
    }
  }
  try {
    const result = await Promise.race([read(), timeout])
    if (typeof result === "string") void reader.cancel().catch(() => {})
    return result
  } finally {
    clearTimeout(timer)
  }
}
