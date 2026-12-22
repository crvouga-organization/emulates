/**
 * Records the replies of redis-server 7.2 to the commands in `test/fixtures/redis-7.2.4.txt`, which
 * `test/redis.recorded.test.ts` compares with the emulator's. Run it after adding a command:
 *
 *   bun scripts/record-replies.ts <host:port | path of a unix socket>
 *
 * Every section starts with FLUSHALL, so the server must be a throwaway one: a server that holds a
 * key is refused.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { connect, type Socket } from "node:net"
import { RespParser } from "../src/protocol.ts"
import { isCommand, isReply, request, shownReply, TRANSCRIPT } from "../test/transcript.ts"

const [target] = process.argv.slice(2)
if (!target) throw new Error("usage: bun scripts/record-replies.ts <host:port | socket path>")
const [, host, port] = /^([^/]+):(\d+)$/.exec(target) ?? []

const open = (): Socket => (port ? connect(Number(port), host) : connect(target))

/** The bytes of the reply to one command. */
const ask = (socket: Socket, line: string) =>
  new Promise<Uint8Array>((resolve, reject) => {
    const parser = new RespParser()
    const chunks: Uint8Array[] = []
    socket.removeAllListeners()
    socket.once("error", reject)
    socket.on("data", (chunk: Uint8Array) => {
      chunks.push(chunk)
      if (parser.push(chunk).length > 0) resolve(Buffer.concat(chunks))
    })
    socket.write(request(line))
  })

let socket = open()
const version = /redis_version:(\S+)/.exec(shownReply(await ask(socket, "INFO server")))?.[1]
if (!version?.startsWith("7.2.")) throw new Error(`this is Redis ${version}, not 7.2`)
if (/^db\d+:/m.test(Buffer.from(await ask(socket, "INFO keyspace")).toString()))
  throw new Error("this server holds keys, and recording would delete them")

const out: string[] = []
for (const line of readFileSync(TRANSCRIPT, "utf8").split("\n")) {
  if (isReply(line)) continue
  out.push(line)
  if (line.startsWith("## ")) {
    // A new connection also leaves MULTI, WATCH and SELECT of the section before behind.
    socket.destroy()
    socket = open()
    await ask(socket, "FLUSHALL")
  }
  if (isCommand(line)) out.push(`  ${shownReply(await ask(socket, line))}`)
}
await ask(socket, "RESET")
await ask(socket, "FLUSHALL")
socket.destroy()
writeFileSync(TRANSCRIPT, out.join("\n"))
console.log(`recorded ${out.filter(isReply).length} replies of Redis ${version}`)
