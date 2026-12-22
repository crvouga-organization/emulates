import type { Miniflare } from "miniflare"

/**
 * Drops a Durable Object from memory, so its next request starts from storage. workerd unloads an
 * object by itself after about ten idle seconds, and evicting one it already unloaded throws.
 */
export async function evictObject(
  mf: Miniflare,
  className: "Fleet" | "Budget",
  scope: { name: string },
) {
  try {
    await mf.unsafeEvictDurableObject("fleet", className, scope)
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("it is not currently running")))
      throw error
  }
}
