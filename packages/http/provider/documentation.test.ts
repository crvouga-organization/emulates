import { expect, test } from "bun:test"
import { ProviderAPI } from "./src/index.js"

test("provider errors link directly to the service on the canonical docs site", async () => {
  const provider = new ProviderAPI({ name: "google", register() {} })
  const response = await provider.fetch(new Request("https://example.test/missing"))
  expect(response.status).toBe(404)
  expect(await response.json()).toMatchObject({
    documentation_url: "https://emulates.dev/services/google",
  })
})
