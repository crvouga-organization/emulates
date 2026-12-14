import { Database } from "../../../packages/service/postgres/dist/index.js"
import { createRedis } from "../../../packages/service/redis/dist/index.js"
import { createRuntime as createResend } from "../../../packages/service/resend/dist/index.js"
import { createRuntime as createStripe } from "../../../packages/service/stripe/dist/index.js"
import page from "./index.html" with { type: "text" }

async function stack() {
  const db = new Database()
  db.exec("CREATE TABLE orders (payment_id text PRIMARY KEY)")
  const cache = createRedis().client()
  await cache.call("SET", "stock", 10)
  const payments = createStripe()
  async function paymentIntent(id?: string) {
    const response = await payments.fetch(
      new Request(`https://api.stripe.com/v1/payment_intents${id ? `/${id}` : ""}`, {
        method: id ? "GET" : "POST",
        headers: { Authorization: "Bearer sk_test_mockingbird" },
        body: id
          ? null
          : new URLSearchParams({
              amount: "1200",
              currency: "usd",
              payment_method: "pm_card_visa",
              "payment_method_types[]": "card",
              confirm: "true",
            }),
      }),
    )
    if (!response.ok) throw new Error("Payment request failed")
    return (await response.json()) as { id: string; status: string }
  }
  const mail = createResend()
  const orders = db.prepare("SELECT payment_id FROM orders")
  return {
    async checkout() {
      if (orders.get()) return
      const payment = await paymentIntent()
      if (payment.status !== "succeeded") throw new Error("Payment failed")
      db.prepare("INSERT INTO orders VALUES ($1)").run(payment.id)
      await cache.call("DECR", "stock")
      const response = await mail.fetch(
        new Request("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: "Bearer re_test", "Content-Type": "application/json" },
          body: JSON.stringify({
            from: "shop@example.com",
            to: ["demo@example.com"],
            subject: "Receipt for $12.00",
            text: "One field notebook",
          }),
        }),
      )
      if (!response.ok) throw new Error("Receipt failed")
    },
    async state() {
      const rows = orders.all()
      const id = rows[0]?.payment_id
      const response = await mail.fetch(new Request("https://api.resend.com/__admin/outbox"))
      const { messages } = (await response.json()) as { messages: { subject: string }[] }
      return {
        orders: rows.length,
        stock: Number(await cache.call("GET", "stock")),
        payment: id ? (await paymentIntent(String(id))).status : "—",
        emails: messages.length,
        receipt: messages[0]?.subject ?? "",
      }
    },
  }
}

export async function start(port = 0, hostname = "127.0.0.1") {
  let services = await stack()
  let busy = false
  return Bun.serve({
    hostname,
    port,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const route = `${request.method} ${pathname}`
      if (route === "GET /")
        return new Response(String(page), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        })
      if (!["GET /state", "POST /checkout", "POST /reset"].includes(route)) {
        return new Response(null, { status: 404 })
      }
      if (busy) return new Response(null, { status: 409 })
      busy = true
      try {
        if (route === "POST /checkout") await services.checkout()
        if (route === "POST /reset") services = await stack()
        return Response.json(await services.state(), { headers: { "Cache-Control": "no-store" } })
      } finally {
        busy = false
      }
    },
  })
}

if (import.meta.main) {
  const server = await start(Number(Bun.argv[2] ?? 3000), Bun.argv[3])
  console.log(server.url.href)
}
