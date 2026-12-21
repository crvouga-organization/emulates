# Fleet configuration

Every key you can put in `emulates.json`.

<!-- search: emulates.json emulates.yaml schema target dependsOn adminControls idBase settings seed fixtures baseUrl adminKey adminPrefix cors publicOrigin publicPath connections-file ready-json -->

The file is checked before anything starts. An unknown key or a bad value stops the fleet and names its path. For completion in your editor, add the schema:

```json
{
  "$schema": "https://emulates.dev/schemas/fleet-v1.json",
  "schemaVersion": 1,
  "log": "off",
  "control": { "port": 9000 },
  "services": {
    "stripe": { "port": 9001, "seed": "fixture" },
    "resend": { "port": 0 }
  }
}
```

## Top-level keys

| Key | Value |
| --- | --- |
| `services` | The emulators to run, by name. Required. |
| `control` | `port` and `host` of the controller. The default is a free port on `127.0.0.1`. |
| `dashboard` | `true`, or `port` and `host`. The default port is 8790. |
| `log` | `pretty`, `json` or `off`. |
| `adminKey` | Required in `x-emulates-admin-key` on control requests. You can set `EMULATES_ADMIN_KEY` instead. |
| `adminPrefix` | Where control routes live. The default is `/__admin`. |
| `adminControls` | [Clock, latency, faults and more](#start-in-a-given-state) for every service. |
| `idBase` | [Where generated ids start](#ids-that-do-not-repeat). |
| `namespace` | The namespace the controller uses when a request names none. The default is `default`. |
| `cors` | `origins`, `methods` and `headers` a browser may use on the controller. |

## Service keys

| Key | Value |
| --- | --- |
| `port`, `host` | Where it listens. `0` picks a free port. |
| `target` | The emulator to run, if the name is not the emulator's own. |
| `protocol` | `postgres` or `redis`. The default is `http`. |
| `namespaces` | For Postgres and Redis: the name of each namespace and its database. |
| `user`, `password`, `database` | Postgres login. Redis takes `password`. |
| `seed` | Makes ids and random choices repeatable. A number for Postgres and Redis. |
| `fixtures` | [Records to start with](#fixtures). |
| `baseUrl` | The address the emulator prints in links, if it is not the local one. |
| `settings` | That emulator's own [settings](../admin-controls/BOOT.md#settings). |
| `options` | Command-line options of that emulator, without the dashes. |
| `upstream` | Address of a real server to forward to. It works only from code: see [Forwarding](../admin-controls/REFERENCE.md#forwarding). |
| `dependsOn` | Services to start before this one. They also stop after it. |
| `adminControls`, `adminKey`, `adminPrefix`, `idBase` | The same as above, for this service. They replace the fleet's value. |

## Run the same emulator twice

```json
{
  "services": {
    "billing": { "target": "stripe", "port": 9001 },
    "payouts": { "target": "stripe", "port": 9002, "dependsOn": ["billing"] }
  }
}
```

## Start in a given state

`adminControls` takes a [control document](../admin-controls/CONTROL_DOCUMENT.md). A service's own keys replace the fleet's.

```json
{
  "adminControls": { "clock": { "now": "2030-01-01T00:00:00Z", "frozen": true } },
  "services": {
    "stripe": { "port": 0, "adminControls": { "latency": "40ms" } },
    "resend": { "port": 0 }
  }
}
```

Postgres and Redis take only the clock.

## Fixtures

```json
{
  "services": {
    "google": {
      "port": 0,
      "fixtures": { "users": [{ "email": "ada@example.test" }] }
    },
    "vercel": {
      "port": 0,
      "fixtures": { "projects": [{ "name": "fixture-app" }] }
    }
  }
}
```

They come back after every reset. To keep them in a file, use `"options": { "fixtures": "google.json" }`. The file wins if you set both.

## Ids that do not repeat

A restarted emulator gives out the same ids as before. That is a problem if your database still holds the old ones. Set `"idBase": "boot"` to start from a new base each time, or give a number.

## The ready file

`--ready-file ready.json` writes this once every service is healthy, and removes it on shutdown:

```json
{
  "state": "ready",
  "pid": 4242,
  "adminBase": "http://127.0.0.1:9000/__admin/fleet",
  "healthUrl": "http://127.0.0.1:9000/__admin/health",
  "dashboard": "http://127.0.0.1:8790"
}
```

It also has `services`, with each one's `url`, `adminUrl`, `healthUrl` and `namespaces`. `--ready-json` prints the same document.

Passwords are never in it. `--connections-file private.json` writes connection URLs that include them to a separate file that only you can read. Give each fleet its own files.

## Behind a proxy

Stripe, Cognito and Medplum can print a public address in the links they return. Set `publicOrigin` and `publicPath`:

```json
{
  "services": {
    "stripe": {
      "port": 9001,
      "publicOrigin": "https://mocks.example.test",
      "publicPath": "/billing"
    }
  }
}
```

The fleet refuses these keys on other services. S3 and AWS requests are signed for the exact host and path, so use a direct URL for them. `createFleetIngress` in the [Node API](NODE_API.md#proxy) is a ready-made proxy. See the notes for [Cognito](../../packages/service/cognito/README.md#fleet-fixtures-and-public-identity-endpoints) and [Medplum](../../packages/service/medplum/README.md#fleet-public-ingress).

## emulates.yaml

`--config` also takes YAML. An `emulates.yaml` can describe several fleets:

```yaml
version: 1
organization: acme
projects:
  web:
    fleets:
      staging:
        services:
          stripe: {}
          db: { target: postgres, protocol: postgres, port: 5432 }
```

```sh
npx emulates serve --config emulates.yaml --fleet staging
```

Leave out `--fleet` if there is only one. Keys that only matter to a hosted fleet (`durability`, `flushIntervalMs`, `webhookOrigins`, `local`, `access`, `requestsPerMinute`) are ignored locally.
