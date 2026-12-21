# Test signup emails in Playwright

Sign up in a real browser, open the email your server sent, and follow its link.

<!-- search: playwright e2e signup email confirmation link magic link resend inbox webServer notifications without docker -->

```sh
npm install -D emulates @playwright/test
```

The browser, your server and the test are separate processes, so the emulator runs on a port. Save this as `emulates.json`:

```json
{
  "control": { "port": 9000 },
  "dashboard": { "port": 8790 },
  "services": { "resend": { "port": 9003 } }
}
```

Let Playwright start it before your app, and point your app at it:

```ts
import { defineConfig } from "@playwright/test"

export default defineConfig({
  use: { baseURL: "http://localhost:3000" },
  webServer: [
    {
      command: "npx emulates serve --config emulates.json",
      url: "http://127.0.0.1:9000/__admin/health",
    },
    {
      command: "node server.mjs",
      url: "http://localhost:3000",
      env: { RESEND_BASE_URL: "http://127.0.0.1:9003" },
    },
  ],
})
```

Replace `node server.mjs` with the command that starts your app. The `resend` SDK reads `RESEND_BASE_URL` when it is imported, so set it in the environment as above.

```ts
import { expect, test } from "@playwright/test"
import { NotificationClient } from "emulates/notifications"

const inbox = new NotificationClient("http://127.0.0.1:8790")

test("signs up and confirms by email", async ({ page }) => {
  const email = `${crypto.randomUUID()}@example.com`
  await page.goto("/")
  await page.getByLabel("Email").fill(email)
  await page.getByRole("button", { name: "Sign up" }).click()

  const [message] = await inbox.waitFor({ channel: "email", to: email })
  const link = message?.email?.html?.match(/href="([^"]+)"/)?.[1]
  if (!link) throw new Error("The email has no link")

  await page.goto(link)
  await expect(page.getByText(`Welcome, ${email}`)).toBeVisible()
})
```

`waitFor` returns as soon as the email arrives. A new address for each test keeps parallel tests out of each other's inbox.

Open <http://127.0.0.1:8790> while the tests run to see the emails. The same client reads [texts and one-time codes](notifications/CLIENT.md) and push messages.
