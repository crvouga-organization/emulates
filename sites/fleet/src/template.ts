import snapshots from "./templates-v1.json" with { type: "json" }

// Cache immutable public bytes only. Snapshot.decode opens copy-on-write branches.
const cache = new Map<string, Promise<Uint8Array>>()
export function template(name: string) {
  if (!Object.hasOwn(snapshots, name)) throw Error("Unknown public template")
  let saved = cache.get(name)
  if (!saved) {
    const data = Uint8Array.from(atob(snapshots[name as keyof typeof snapshots]), (c) =>
      c.charCodeAt(0),
    )
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))
    saved = new Response(stream)
      .arrayBuffer()
      .then((buffer) => new Uint8Array(buffer))
      .catch((error) => {
        cache.delete(name)
        throw error
      })
    cache.set(name, saved)
  }
  return saved
}
