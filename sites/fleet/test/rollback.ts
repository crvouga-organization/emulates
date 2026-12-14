import { expect } from "bun:test"
import { join } from "node:path"

// Use the real pre-schema-tag fleet reader and runtime against the bytes
// emitted by today's Worker. The old reader cannot maintain hosted digests.
export async function verifyRollback(dir: string, name: string, text: string) {
  const { createRuntime, createWebhookHub, signers } = await import(join(dir, "index.ts"))
  const { createStateStore } = await import(join(dir, "persistence.ts"))
  const document = JSON.parse(text).namespaces.default
  const runtime = createRuntime({
    name,
    create: () => ({ fetch: async () => new Response("ok"), reset: async () => {} }),
    ...(document.webhooks ? { webhooks: createWebhookHub({ signer: signers.none() }) } : {}),
  })
  const store = createStateStore({
    storage: { list: () => [name], read: () => new TextEncoder().encode(text) },
    adminPrefix: () => "/__admin",
    adminKey: () => undefined,
  })
  try {
    await store.hydrate()
    expect(await store.restore(name, runtime)).toBe(true)
    const restored = runtime.fleetExport(runtime.fleetSnapshot("default", { live: true }))
    expect(restored.service).toBe(name)
    expect(restored.records).toEqual(document.records)
    expect(restored.sequences).toEqual(document.sequences)
    expect(restored.rng).toEqual(document.rng)
    expect(restored.webhooks).toEqual(document.webhooks)
    expect(restored).not.toHaveProperty("schemaVersion")
  } finally {
    await store.close()
    await runtime.dispose?.()
  }
}
