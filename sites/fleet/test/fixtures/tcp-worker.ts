// Local-only Worker entry. No test routing, protocol or controls in the deployed bundle.
import worker from "../../src/index.js"
import { listeners, protocols } from "../../src/negotiation.js"
import { tcpServices } from "../../src/tcp.js"
import routes from "../../src/tcp-routes.json" with { type: "json" }

export { Budget, Fleet } from "../../src/index.js"

const encode = (s: string) => new TextEncoder().encode(s)
const second = { service: "probe", protocol: "probe", port: 6380, starttls: "probe" }
const original = [...listeners]
const direct = { service: "direct", protocol: "direct", port: 6381, starttls: "" }
routes.listeners.push(second, direct)
protocols.set("direct", function* () {
  yield "tls"
  yield encode("TOKEN\n")
  const route = new TextDecoder().decode(yield 64)
  return { route, startup: Uint8Array.of(1) }
})
const directHandshake = protocols.get("direct")
protocols.set("probe", function* () {
  yield encode("START\n")
  if (!directHandshake) throw Error("Missing handshake")
  return yield* directHandshake()
})
tcpServices.set("probe", {
  url: () => "probe://localhost",
  async open(ctx) {
    return {
      close() {},
      connect(peer) {
        let first = true
        return {
          close() {},
          input(data) {
            if (first) {
              first = false
              if (data[0] !== 1) return peer.end()
              const pg = ctx
                .getWebSockets()
                .some(
                  (socket) =>
                    socket.readyState === 1 && socket.deserializeAttachment()?.name === "postgres",
                )
              peer.write(encode(`${ctx.id.toString()} ${Number(pg)}\n`))
            } else peer.write(data)
          },
        }
      },
    }
  },
})

const adapter = tcpServices.get("probe")
if (!adapter) throw Error("Missing test adapter")
tcpServices.set("direct", adapter)
let polls = 0
export default {
  async fetch(
    request: Request,
    env: Parameters<typeof worker.fetch>[1] & { TEST_CONTROL: string },
  ) {
    const path = new URL(request.url).pathname
    if (path === "/v1/tcp/listeners") polls++
    if (path.startsWith("/fixture/")) {
      if (
        !env.TEST_CONTROL ||
        request.headers.get("authorization") !== `Bearer ${env.TEST_CONTROL}`
      )
        return new Response(null, { status: 403 })
      const mode = path.slice(9)
      if (mode !== "polls") {
        listeners.splice(0, listeners.length, ...original)
        if (mode === "add")
          listeners.push(...[second, direct].map(({ service, port }) => ({ service, port })))
        else if (mode === "conflict") listeners.push({ service: "bad", port: 5432 })
        else if (mode === "invalid") listeners.push({ service: "broken", port: 80 })
        else if (mode !== "restore") return new Response(null, { status: 400 })
      }
      return Response.json({ polls })
    }
    return worker.fetch(request, env)
  },
}
