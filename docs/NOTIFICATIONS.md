# Notifications

Read the texts, emails, pushes and chat messages your app sends, in a browser or in a test.

<!-- search: notifications harness sms text message email inbox push fcm lock screen notification shade twilio resend ses sns customer.io mailosaur slack chat channel whatsapp block kit webhook tabs one-time code otp verify e2e playwright screenshot outbox messages app webmail -->

Start a [fleet](FLEETS.md#quick-start) with the dashboard and open the **Notifications** tab:

```sh
npx emulates serve --config emulates.json --dashboard       # dashboard: http://127.0.0.1:8790
```

Your app sends as usual. Each message shows up on a phone, in an inbox or in a chat window. You can [try it](https://emulates.dev/examples/notifications) without installing anything.

## What it shows

| Channel | Sent through | Shown as |
| --- | --- | --- |
| SMS | Twilio, Twilio Verify, Amazon SNS, Customer.io, Mailosaur | Threads on a phone |
| WhatsApp | Twilio, Twilio Verify | A WhatsApp chat on the same phone |
| Email | Resend, Amazon SES, Amazon SNS, Customer.io, Mailosaur, Twilio Verify | An inbox for each recipient, with attachments and headers |
| Push | Firebase Cloud Messaging | An iOS lock screen or an Android shade |
| Chat | Slack | A channel with blocks, attachments and reactions |

Each [namespace](admin-controls/NAMESPACES.md) has its own phone and inbox, so parallel tests do not see each other's messages.

## Pages

| I want to | Page |
| --- | --- |
| Read a message in a test | [Client](notifications/CLIENT.md) |
| Check a message in Playwright or Cypress | [End-to-end tests](notifications/END_TO_END_TESTS.md) |
| Watch a fleet that is already running | [Run against a fleet](notifications/RUN_AGAINST_A_FLEET.md) |
| Read messages sent through the free hosted fleet | [Read the inbox](FREE_INFRA.md#read-the-inbox) |
| See what each device can show | [Devices](notifications/DEVICES.md) |
| Put the devices in my own app | [Embed the UI](notifications/EMBED.md) |
| Call it over HTTP | [HTTP API](notifications/HTTP_API.md) |
| Look up an export, or what is not covered | [Reference](notifications/REFERENCE.md) |
