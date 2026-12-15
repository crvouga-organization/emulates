# Toy app on free infra

A sign-up flow that stores the user in PostgreSQL, uploads an avatar to S3, sends a welcome
email through Resend and verifies the phone number with Twilio Verify. It uses only the vendors'
own SDKs (`pg`, `@aws-sdk/client-s3`, `resend`, `twilio`), pointed at one free
[hosted fleet](https://emulates.dev/fleet).

```sh
bun install
bun run setup   # creates a fleet and writes its URLs to .env.local
bun run start   # signs up a synthetic user, reads the SMS code from the captured inbox
```

`.env.local` holds the fleet's admin token and connection string. Keep it private: anyone with
those values can use the fleet. Nothing is delivered. Email and texts land in the fleet's
captured inbox, which `inbox.ts` reads with the admin token.

`bun test` runs the same app against local emulators, with no network. See the
[free infra guide](../../../docs/FREE_INFRA.md) for each service's settings and limits.
