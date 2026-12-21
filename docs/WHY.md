# When to use emulates

emulates replaces the outside services in your tests, demos and local development. It does not replace a last check against the real thing.

<!-- search: why emulates comparison testcontainers localstack msw mocks nock vendor sandbox test mode alternatives when not to use -->

## How it compares

**Hand-written mocks** return what you told them to. An emulator keeps state: a customer you create appears in the list, a subscription renews when you move the clock, and a webhook arrives signed.

**Vendor sandboxes** are the vendor's own code, so they are the better judge of what production does. They also need accounts and a network, limit your request rate, and share state between everyone who has the key.

**[Testcontainers](https://node.testcontainers.org/)** runs the real database or broker. Use it when a test depends on a specific version, an extension or performance. It needs Docker and takes longer to start.

**[LocalStack](https://docs.localstack.cloud/)** covers many more AWS services than emulates does. Use it for workflows that cross several of them.

You can mix them. A common split is emulators for most tests and a few live tests before a release.

## When not to use it

- **You need to know what the vendor does today.** An emulator can be wrong or out of date. Keep a small live test for the calls you cannot afford to get wrong.
- **You need something the emulator does not support.** Check its page in the [catalog](https://emulates.dev/services) first. You can [ask for it](REPORTING_ISSUES.md).
- **You are testing permissions, quotas, delivery or speed.** Emulators do not model those.

## Can I trust it?

Each emulator is built from the vendor's published API contract. CI sends random sequences of requests and fails if a response breaks that contract. Where we have a key for the vendor's sandbox, the same requests go to both and the answers are compared. [Testing](TESTING.md) explains how.

Coverage varies a lot between emulators. Each page lists the operations it supports and the ones it does not, and [coverage](https://emulates.dev/coverage) compares them all.
