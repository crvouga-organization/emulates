# Use a real sandbox

Switch one emulator in a browser preview to the vendor's own sandbox, without rebuilding the app.

<!-- search: dev resources real sandbox forward mode upstream proxy createDevResources createDevProxy devProxyWorker system screen emulated dev toggle allow list credentials preview stripe test mode -->

Emulators that run in the browser answer with made-up data. Sometimes you want one of them to be real, such as Stripe in test mode. Switch it from **Emulated** to **Dev** on the System screen. The app keeps making the same calls, and the emulator forwards them to a small proxy that holds the credentials.

1. Your app calls the emulator as usual.
2. The emulator sends the request to the proxy at `/__dev/stripe/…`, on the same origin as the page.
3. The proxy checks its key against your allow-list, adds it and calls Stripe.
4. The response comes back the same way. The [journal](admin-controls/JOURNAL_AND_STATE.md) marks it `upstream`.

The browser never holds a credential.

## Set it up

Give each emulator a transport and pass the switches to the System screen:

```ts
import { createDevResources } from "emulates/preview"
import { createRuntime as createStripe } from "emulates/stripe"
import { mountSystemHarness } from "emulates/ui"

const dev = createDevResources({ proxyUrl: "/__dev" })
const stripe = createStripe({ upstream: dev.upstream("stripe") })

mountSystemHarness(root, surfaces, {
  services: dev.controls([
    { id: "stripe", label: "Stripe", category: "Payments", admin: (r) => stripe.fetch(r) },
  ]),
})
```

Serve the proxy next to the preview. On Cloudflare Workers:

```ts
import { devProviders, devProxyWorker, NON_PROD_PATTERNS } from "emulates/preview/dev-proxy"

type Env = Record<string, string | undefined> & { ASSETS: { fetch(r: Request): Promise<Response> } }
const proxy = devProxyWorker({
  basePath: "/__dev",
  providers: [devProviders.stripe, devProviders.twilio],
  allow: { ...NON_PROD_PATTERNS, TWILIO_ACCOUNT_SID: /^AC_YOUR_DEV_ACCOUNT_SID$/ },
})

export default {
  fetch(request: Request, { ASSETS, ...secrets }: Env) {
    return new URL(request.url).pathname.startsWith("/__dev")
      ? proxy.fetch(request, secrets)
      : ASSETS.fetch(request)
  },
}
```

In `wrangler.jsonc`, set `"run_worker_first": ["/__dev", "/__dev/*"]` under `assets`. On Bun, Hono or Node, use `createDevProxy({ providers, allow, env: process.env, basePath: "/__dev" })`. It is a plain fetch handler.

Then set each provider's credentials as secrets, for example with `npx wrangler secret put STRIPE_SECRET_KEY`.

## Providers

| Service | Credentials | How to show it is not production |
| --- | --- | --- |
| `stripe` | `STRIPE_SECRET_KEY` | `NON_PROD_PATTERNS` accepts test keys |
| `junction` | `JUNCTION_API_KEY` | `NON_PROD_PATTERNS` accepts sandbox keys |
| `resend` | `RESEND_API_KEY` | A pattern for your dev key |
| `twilio` | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | Your dev account's SID |
| `fcm` | `FCM_PROJECT_ID`, `FCM_ACCESS_TOKEN` | Your dev project's id |
| `slack` | `SLACK_BOT_TOKEN` | A pattern for your dev bot's token |

To reach a dev server of your own, set `<SERVICE>_BASE_URL` and add a pattern for it to `allow`. Other services stay emulated. The [preview package](../packages/adapters/preview/README.md#dev-resources) explains how to write a provider.

## Keeping production out

- A service is blocked until every value it reads matches a pattern in `allow`. The patterns are in code, so changing one goes through review.
- A pattern must start with `^` and end with `$`, or the proxy will not start.
- Live Stripe keys are refused even if a pattern matches them.
- Only pages on the proxy's own origin can call it, and only the provider's own hosts can be reached.
- Cookies and the browser's own `Authorization` header are removed, and credentials are redacted from responses.

Anyone who can open the preview can use its sandboxes through the app. Put an access policy in front of the preview if that matters.

## Limits

- Ids your app is configured with, such as Stripe prices or Twilio senders, must exist in the sandbox.
- The vendor's webhooks do not reach the browser tab.
- Forwarded responses are not copied into the emulator's data. Messages sent through Resend, Twilio, Slack and FCM do show up in [Notifications](NOTIFICATIONS.md).

## Example

The [lab ordering example](https://emulates.dev/examples/medical-testing) uses all of this. To run it with a real Stripe test key:

```bash
bunx turbo run preview:build --filter=@crvouga/emulates-example-medical-testing
cd packages/examples/medical-testing
printf 'STRIPE_SECRET_KEY=sk_test_…\n' > .dev.vars
bunx wrangler dev
```

Its [`worker.ts`](../packages/examples/medical-testing/src/worker.ts) and [`dev.ts`](../packages/examples/medical-testing/src/composition/dev.ts) are the code above in a real app.
