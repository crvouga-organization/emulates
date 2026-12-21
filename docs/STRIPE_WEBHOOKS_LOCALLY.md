# Test Stripe webhooks

Take a payment, receive the signed event in your own handler, and check that a repeated event does not ship the order twice.

<!-- search: stripe webhook signature constructEvent whsec idempotent duplicate event replay payment_intent.succeeded stripe cli listen -->

```sh
npm install -D emulates stripe vitest
```

```ts
import Stripe from "stripe"
import { createRuntime } from "emulates/stripe"
import { beforeEach, expect, test } from "vitest"

const secret = "whsec_test"

// Your webhook route. Orders are fulfilled once per Stripe event.
const seen = new Set<string>()
const fulfilled: string[] = []
async function webhook(request: Request) {
  let event: Stripe.Event
  try {
    event = await stripe.webhooks.constructEventAsync(
      await request.text(),
      request.headers.get("stripe-signature") ?? "",
      secret,
    )
  } catch {
    return new Response("Bad signature", { status: 400 })
  }
  if (event.type === "payment_intent.succeeded" && !seen.has(event.id)) {
    seen.add(event.id)
    fulfilled.push(event.data.object.id)
  }
  return new Response("ok")
}

// The emulator signs each event and hands it to the route.
const emulator = createRuntime({
  webhooks: {
    endpoints: [{ url: "http://app.local/webhooks/stripe", secret }],
    fetch: webhook,
  },
})
const stripe = new Stripe("sk_test_emulates", {
  httpClient: Stripe.createFetchHttpClient((url: string, init: RequestInit) =>
    emulator.fetch(new Request(url, init)),
  ),
})

const pay = () =>
  stripe.paymentIntents.create({
    amount: 2900,
    currency: "usd",
    payment_method: "pm_card_visa",
    confirm: true,
    automatic_payment_methods: { enabled: true, allow_redirects: "never" },
  })

beforeEach(() => {
  emulator.reset()
  seen.clear()
  fulfilled.length = 0
})

test("fulfills the order when the payment succeeds", async () => {
  const payment = await pay()
  await emulator.webhooks.flush()
  expect(fulfilled).toEqual([payment.id])
})

test("fulfills once when Stripe sends the event twice", async () => {
  const payment = await pay()
  await emulator.webhooks.flush()
  // Send every event again, with the same ids.
  for (const delivery of emulator.webhooks.deliveries()) await emulator.webhooks.replay(delivery.id)
  await emulator.webhooks.flush()
  expect(fulfilled).toEqual([payment.id])
})

test("rejects a bad signature", async () => {
  const response = await webhook(
    new Request("http://app.local/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": "t=1,v1=bad" },
      body: JSON.stringify({ id: "evt_1", type: "payment_intent.succeeded" }),
    }),
  )
  expect(response.status).toBe(400)
  expect(fulfilled).toEqual([])
})
```

`constructEventAsync` is Stripe's own check, so the test also proves that your route verifies signatures correctly.

## If your app runs on a port

Serve the emulator and tell it where to send events. This needs no tunnel and no Stripe CLI.

```sh
npx emulates-stripe serve --port 8787 \
  --webhook-url http://localhost:3000/webhooks/stripe \
  --webhook-secret whsec_test
```

- `GET /__admin/webhooks` lists the deliveries and what your app answered.
- `POST /__admin/webhooks/<id>/replay` sends one again.

## Make delivery go wrong

These [fault presets](admin-controls/FAULTS.md) change the next event:

| Preset | What happens |
| --- | --- |
| `webhook_duplicate` | It arrives twice with the same event id. |
| `webhook_reorder` | It swaps places with the one after it. |
| `webhook_drop` | It never arrives, but `GET /v1/events` still lists it. |

```sh
curl -X POST localhost:8787/__admin/faults -d '{"preset": "webhook_duplicate"}'
```

The [Stripe page](https://emulates.dev/services/stripe) lists the events the emulator sends.
