# Notification devices

What the notifications page shows, and how to link to one message.

<!-- search: ui page devices messages app lock screen notification shade webmail inbox chat slack channel whatsapp tabs narrow small screen mobile responsive timeline inspector follow new sound motion gestures swipe long press deep link query view namespace -->

The page shows a phone, a lock screen, an inbox and a chat window. Pick a recipient on each. It jumps to the newest arrival unless you turn off **Follow new**.

**Timeline** lists every message in one table. Click a row to see the message as JSON, along with what the emulator stored.

## Links

| Query | Effect |
| --- | --- |
| `?id=<notification id>` | Opens one message on its device. |
| `?view=sms\|push\|email\|chat&to=<recipient>` | Shows one device, opened on one recipient. |
| `?view=timeline` | Opens the timeline. |
| `?namespace=worker-3` | Shows that [namespace](../admin-controls/NAMESPACES.md). |
| `?follow=0` | Does not jump to new arrivals. |
| `?sound=1` | Turns arrival sounds on. |

`NotificationClient.link({ id })` builds the link for you. See [Client](CLIENT.md).

## Channel tabs

The tabs under the header pick one device or all of them. Below 800px there is room for only one device, so the tabs switch between them.

## Messages

Texts are grouped by sender, with a one-time code offered above the keyboard. A message to a `whatsapp:` address opens as a WhatsApp chat, listed under the same phone number.

## Push

The lock screen is iOS or Android, depending on the token's platform. A switch overrides it. Each card shows the title, body, image, app, data, badge and sound.

## Mail

Each address in to, cc or bcc has its own inbox. An open message shows its rendered HTML, attachments and headers.

## Chat

Each channel shows its messages in order, with formatting, attachments, threads, edits and reactions. A channel is `#alerts` for `chat.postMessage`, or the webhook's path for an incoming webhook.

It draws the Block Kit types `header`, `section`, `divider`, `context`, `actions`, `image` and `rich_text`. For any other type it prints the type's name.

## Gestures

Swipe and long-press work as on a real device, and each one also has a click or a key. Deleting a message hides it in your browser only. Reload to get it back.
