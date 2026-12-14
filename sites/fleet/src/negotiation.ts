import type { WebSocket as Socket } from "@cloudflare/workers-types"
import routes from "./tcp-routes.json" with { type: "json" }

declare const WebSocketPair: new () => { 0: unknown; 1: Socket }

// The Worker drives a bounded conversation. Client bytes never become commands.
// The Fleet object still verifies that the capability selects a live fleet.
type Handshake = Generator<
  number | "tls" | Uint8Array,
  { route: string; startup: Uint8Array },
  Uint8Array
>

function* postgres(): Handshake {
  const ssl = yield 8
  if (new DataView(ssl.buffer).getBigUint64(0) !== 0x0000000804d2162fn) throw Error("TLS required")
  yield Uint8Array.of(83)
  yield "tls"
  const prefix = yield 4
  const length = new DataView(prefix.buffer).getUint32(0)
  if (length < 9 || length > 8192) throw Error("Startup size")
  const body = yield length - 4
  if (new DataView(body.buffer).getUint32(0) !== 196608 || body.at(-1) !== 0) throw Error("Startup")
  yield Uint8Array.of(82, 0, 0, 0, 8, 0, 0, 0, 3)
  const auth = yield 70
  if (auth[0] !== 112 || new DataView(auth.buffer).getUint32(1) !== 69 || auth[69] !== 0)
    throw Error("Authentication")
  const route = new TextDecoder().decode(auth.subarray(5, 69))
  if (!/^[a-f0-9]{64}$/.test(route)) throw Error("Credential")
  const startup = new Uint8Array(length)
  startup.set(prefix)
  startup.set(body, 4)
  return { route, startup }
}

export const protocols = new Map<string, () => Handshake>([["postgres", postgres]])
export const listeners = routes.listeners.map(({ service, port }) => ({ service, port }))

export function control(service: string) {
  const listener = routes.listeners.find((entry) => entry.service === service)
  const begin = listener && protocols.get(listener.protocol)
  if (!begin && service !== "listeners") return new Response(null, { status: 404 })
  const { 0: client, 1: socket } = new WebSocketPair()
  socket.binaryType = "arraybuffer"
  socket.accept()
  if (!begin) {
    socket.send(JSON.stringify({ listeners }))
    socket.close(1000)
  } else {
    const steps = begin()
    let expected = 0
    let finished = false
    const timer = setTimeout(end, 12000)
    function end() {
      if (finished) return
      finished = true
      clearTimeout(timer)
      socket.close(1000)
    }
    function advance(input: Uint8Array) {
      try {
        for (let step = steps.next(input); ; step = steps.next(new Uint8Array())) {
          if (step.done) {
            socket.send(JSON.stringify({ route: step.value.route }))
            socket.send(step.value.startup as Uint8Array<ArrayBuffer>)
            return end()
          }
          const command = step.value
          if (typeof command === "number") {
            expected = command
            socket.send(JSON.stringify({ read: command }))
            return
          }
          if (command === "tls") socket.send(JSON.stringify(command))
          else socket.send(command as Uint8Array<ArrayBuffer>)
        }
      } catch {
        end()
      }
    }
    socket.addEventListener("message", ({ data }) => {
      if (finished || !(data instanceof ArrayBuffer) || data.byteLength !== expected) return end()
      advance(new Uint8Array(data))
    })
    socket.addEventListener("close", end)
    socket.addEventListener("error", end)
    advance(new Uint8Array())
  }
  return new Response(null, { status: 101, webSocket: client } as ResponseInit)
}
