# Deploy a demo without a database

Give every visitor their own database in your server's memory. There is nothing to provision, and nobody can break the demo for the next person.

<!-- search: demo deploy no database per visitor session ephemeral sandbox in-memory checkout starter -->

```sh
npm install emulates
```

This handler finds the visitor by cookie, starts them with the same data, and forgets them after an hour. Save it as `demo.ts`:

```ts
import { Database } from "emulates/postgres"

const LIFETIME = 60 * 60 * 1000
const visitors = new Map<string, { db: Database; expires: number }>()

function start() {
  const db = new Database()
  db.exec(`
    CREATE TABLE tasks (id serial PRIMARY KEY, title text NOT NULL);
    INSERT INTO tasks (title) VALUES ('Try the demo');
  `)
  return { db, expires: Date.now() + LIFETIME }
}

/** Each visitor's own database, found by a cookie and dropped after an hour. */
export async function handle(request: Request): Promise<Response> {
  for (const [id, visitor] of visitors) if (visitor.expires < Date.now()) visitors.delete(id)
  const sent = /(?:^|; )visitor=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1]
  const id = sent && visitors.has(sent) ? sent : crypto.randomUUID()
  const { pathname } = new URL(request.url)
  if (!visitors.has(id) || pathname === "/reset") visitors.set(id, start())
  const db = visitors.get(id)!.db

  if (request.method === "POST" && pathname === "/tasks") {
    const { title } = (await request.json()) as { title: string }
    db.prepare("INSERT INTO tasks (title) VALUES ($1)").run(title)
  }
  return Response.json(db.query("SELECT id, title FROM tasks ORDER BY id"), {
    headers: { "set-cookie": `visitor=${id}; Path=/; HttpOnly; SameSite=Lax` },
  })
}
```

It takes a `Request` and returns a `Response`, so it works in Bun, Hono, a Next.js route or Node with an adapter:

```ts
import { handle } from "./demo.ts"

Bun.serve({ port: 3000, fetch: handle })
```

You can give each visitor other emulators in the same way: put a `createRuntime()` from `emulates/stripe` next to `db`.

## Before you share it

- **Run one instance.** The data lives in one process. A second instance would not know the visitor.
- **Expect resets.** A restart or a new deploy clears everything.
- **Use fake data.** Do not ask visitors for anything real.

If visitors can stay on the page, you can skip the server: emulators also run [in the browser](https://emulates.dev/examples/medical-testing).

## A complete example

The [checkout starter](https://github.com/crvouga-organization/emulates/tree/main/scripts/awareness/examples) is a small shop with Postgres, Redis, Stripe and Resend in one file. All its visitors share one order. From a clone, after `bun run setup`:

```sh
bun build scripts/awareness/examples/demo.ts --target bun --outfile checkout.mjs
bun checkout.mjs
```

If the demo needs URLs that other machines can reach, use [free infra](FREE_INFRA.md).
