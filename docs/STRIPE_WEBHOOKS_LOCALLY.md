# Test Stripe webhook handling without a Stripe account

A successful API call tells you that your app requested a payment. A webhook test checks a different path. The app must verify the incoming event, update the right order and avoid duplicating side effects on redelivery.

## Separate the two directions

For outbound requests, use the [SDK quick start](https://mockingbird.codes/docs/getting-started) to point the Stripe client at the local emulator. For inbound requests, start the application’s webhook route on a local address. Follow the [Stripe emulator’s webhook setup](https://github.com/crvouga-organization/mockingbird/blob/main/packages/service/stripe/README.md) to direct supported events there and configure the handler for local signature verification.

## Make the assertions observable

Use a synthetic order and record its initial state. Pick an operation with documented event support and trigger it through the SDK. Wait for the expected state transition with a bounded timeout. Inspect the persisted order and count the resulting receipts or fulfillment jobs.

| Input | Expected behavior for an idempotent handler |
| --- | --- |
| First valid delivery | One order update and one fulfillment job |
| Repeat delivery of the same event ID | Still one fulfillment job |
| Invalid signature | Request rejected with no order update |

Use the `webhook_duplicate` fault preset to exercise duplicate deliveries. The emulator also exposes a delivery log at `GET /__admin/webhooks` and a replay endpoint at `POST /__admin/webhooks/:id/replay`.

For the invalid-signature case, alter the request body after signing it and submit that copy directly to the local route. Preserve signature verification in the application. Check the [supported operations](https://mockingbird.codes/services/stripe) before relying on a particular event and retain a small live check for provider-specific delivery behavior.
