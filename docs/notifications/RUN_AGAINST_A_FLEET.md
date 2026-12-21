# Watch a running fleet

Run the notifications page on its own, next to a fleet or emulators that are already up.

<!-- search: cli serve emulates-notifications fleet manifest ready file port namespace poll admin key service flag dashboard -->

If you start the fleet yourself, `--dashboard` is simpler. It [comes with the fleet](../FLEETS.md#dashboard).

## Start it

Point it at the fleet's ready file:

```sh
npx emulates-notifications serve --manifest ready.json       # http://127.0.0.1:8790
```

It reads the file again on each poll, so it follows a fleet that restarts on new ports. You can also give it the controller:

```sh
npx emulates-notifications serve --fleet http://127.0.0.1:9000/__admin/fleet
```

Or name emulators that are not in a fleet:

```sh
npx emulates-notifications serve --service twilio=http://127.0.0.1:8798 --service resend=http://127.0.0.1:8794
```

Services that send no messages, such as Stripe, are skipped.

## The dashboard

The page has two tabs: **Emulators**, the admin page of each emulator, and **Notifications**. `?tab=emulators` and `?tab=notifications` open one of them.

Anyone who can open the page can change the emulators, because it adds the admin key for them. It listens on `127.0.0.1` unless you pass `--host`.

## Flags

| Flag | Meaning |
| --- | --- |
| `--fleet <url>` | The fleet controller. |
| `--manifest <file>` | The fleet's ready file. |
| `--service <name=url>` | One emulator. Repeat it for more. |
| `--port`, `--host` | Where to listen. The default is `127.0.0.1:8790`. `0` picks a free port. |
| `--namespace <name>` | A namespace to watch. Repeat it for more. The default is all of a fleet's, or `default`. |
| `--poll <ms>` | How often to look for new messages. The default is 750. `0` looks only when asked. |
| `--admin-key-env <VAR>` | The variable that holds the admin key. The default is `EMULATES_ADMIN_KEY`. |
| `--tab <name>` | Which tab opens first. |
| `--no-emulators` | Hides the Emulators tab. |
| `--ready-json` | Prints `{"url": …}` when it is up. |

## From code

```ts
import { createServer } from "emulates/notifications/server"

const server = await createServer({ manifest: "ready.json", port: 0 })
```

It takes the same options: `fleet`, `manifest`, `services`, `namespaces`, `pollIntervalMs`, `adminKey`, `defaultTab`, `port` and `host`. Use `adminKeys` for a different key per emulator, and `admin: false` to hide the Emulators tab.
