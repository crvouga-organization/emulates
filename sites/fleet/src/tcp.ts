import type { DurableObjectState, WebSocket as Socket } from "@cloudflare/workers-types"
import type { Archive } from "./archive.js"
import type { Charge } from "./postgres.js"
import { openPostgres } from "./postgres.js"
import { MESSAGE_CPU_MS, type Objects, reserve } from "./tcp-budget.js"
import routes from "./tcp-routes.json" with { type: "json" }

declare const WebSocketPair: new () => { 0: unknown; 1: Socket }
export type Peer = {
  resume?: string
  idle(checkpoint: string): void
  write(chunk: Uint8Array): void
  end(): void
}
type Server = {
  close(): void
  flush?(): void
  connect(peer: Peer): { input(data: Uint8Array): void; close(): void }
}

type TcpService = {
  open(
    ctx: DurableObjectState,
    archive?: Archive,
    charge?: Charge,
    onWrite?: () => void,
    onFatal?: () => void,
  ): Promise<Server>
  url(id: string, authority: string): string
}

const adapters = new Map<string, TcpService>([
  [
    "postgres",
    {
      open: openPostgres,
      url: (id, authority) =>
        `postgresql://postgres:${id}@${authority}/postgres?sslmode=verify-full`,
    },
  ],
])

// Only expose listeners with a matching emulator. No client-selected destinations.
export const tcpServices = new Map(
  routes.listeners.map(({ service, port }) => {
    const adapter = adapters.get(service)
    if (!adapter) throw Error("Missing TCP service adapter")
    return [
      service,
      {
        open: adapter.open,
        url: (id: string) => adapter.url(id, `${routes.host}:${port}`),
      },
    ] as const
  }),
)

type Session = {
  parked: boolean
  shard: string
  idle: number
  expiry: number
  input(data: ArrayBuffer): void
  end(): void
}
type Saved = {
  credit: number
  day: number
  checkpoint: string
  remaining: number
  output: number
  frames: number
  idle: number
}
// source: the 16-hex fair-share key of whoever opened the session, if known.
type Startup = {
  name: string
  shard: string
  created: number
  active: boolean
  source?: string
  credit?: number
  creditDay?: number
  saved?: Saved
}

// Only pin a Fleet while some adapter has state it cannot restore. A single
// reservation covers simultaneous queries, including across different services.
export class TcpSessions {
  readonly servers = new Map<string, Server>()
  private readonly sessions = new Map<Socket, Session>()
  private paidUntil = 0
  // The shared clock and commits are charged to the source whose input last needed it.
  source: string | undefined
  shard: string | undefined
  private credit = 0
  private creditDay = -1
  private active() {
    for (const session of this.sessions.values()) if (!session.parked) return true
    return false
  }
  private pause() {
    if (this.active()) return
    clearTimeout(this.timer)
    this.timer = undefined
    const now = Date.now()
    if (this.paidUntil) {
      // Never refund a shard or duplicate credit after eviction. Charge at
      // least 10 ms even if the Workers clock hasn't advanced.
      this.credit = Math.max(0, this.paidUntil - now - 10)
      this.paidUntil = 0
    }
  }
  private timer?: ReturnType<typeof setTimeout> | undefined
  private generation = 0
  private renewal: Promise<number> | undefined
  // A frame can arrive while the shared wakeup is awaiting a reservation.
  // Join that request instead of charging twice or processing unbudgeted input.
  private async cover(shard: string, need = 0) {
    const now = Date.now()
    if (now + need < this.paidUntil) return true
    const day = Math.floor(now / 86400000)
    if (this.creditDay === day && this.credit > 0) {
      this.paidUntil = Math.max(this.paidUntil, now + this.credit)
      this.credit = 0
      if (now + need < this.paidUntil) return true
    }
    this.credit = 0
    this.creditDay = day
    this.renewal ??= reserve(this.budget, shard, this.active() ? 15 : 5, this.source)
    const request = this.renewal
    const until = await request
    if (this.renewal === request) {
      this.renewal = undefined
      this.paidUntil = until
    }
    return this.paidUntil > Date.now() + need
  }
  constructor(
    private ctx: DurableObjectState,
    private budget: Objects,
    private archive?: Archive,
    private charge?: Charge,
    private onWrite?: () => void,
  ) {}

  flush() {
    for (const server of this.servers.values()) {
      try {
        server.flush?.()
      } catch {
        this.close()
        return
      }
    }
  }

  close() {
    this.generation++
    this.renewal = undefined
    clearTimeout(this.timer)
    this.timer = undefined
    const servers = [...this.servers.values()]
    this.servers.clear()
    for (const server of servers) {
      try {
        server.flush?.()
      } catch {
        /* server closes below */
      }
    }
    for (const session of this.sessions.values()) session.end()
    for (const socket of this.ctx.getWebSockets())
      if (socket.readyState === 1) socket.close(1001, "reset")
    for (const server of servers) server.close()
  }

  connect(name: string, shard: string, tier = 100, source?: string, initialCredit = 0) {
    const now = Date.now()
    let count = 0
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== 1) continue
      const metadata = socket.deserializeAttachment() as Startup
      if (
        now >=
        (metadata.saved?.idle ?? this.sessions.get(socket)?.idle ?? metadata.created + 60_000)
      )
        this.disconnect(socket)
      else count++
    }
    if (count >= (tier <= 10 ? 1 : tier <= 25 ? 2 : 3)) return new Response(null, { status: 429 })
    const { 0: client, 1: socket } = new WebSocketPair()
    this.ctx.acceptWebSocket(socket)
    socket.serializeAttachment({
      name,
      shard,
      created: now,
      active: false,
      source,
      ...(initialCredit > 0
        ? { credit: initialCredit, creditDay: Math.floor(now / 86400000) }
        : {}),
    })
    return new Response(null, { status: 101, webSocket: client } as ResponseInit)
  }

  disconnect(socket: Socket) {
    this.flush()
    this.sessions.get(socket)?.end()
    if (socket.readyState === 1 || socket.readyState === 2) socket.close(1000)
  }

  private schedule(shard: string) {
    if (this.timer || !this.active()) return
    let next = this.paidUntil
    for (const session of this.sessions.values())
      if (!session.parked) next = Math.min(next, session.idle, session.expiry)
    const generation = this.generation
    this.timer = setTimeout(
      async () => {
        this.timer = undefined
        const now = Date.now()
        for (const session of this.sessions.values())
          if (now >= Math.min(session.expiry, session.idle)) session.end()
        if (!this.active()) return
        if (now >= this.paidUntil) {
          const covered = await this.cover(shard)
          if (generation !== this.generation) return
          if (!covered) return this.close()
        }
        this.schedule(shard)
      },
      Math.max(0, next - Date.now()),
    )
  }

  async message(socket: Socket, data: ArrayBuffer | string) {
    if (typeof data === "string" || data.byteLength > 256 * 1024) return this.disconnect(socket)
    const metadata = socket.deserializeAttachment() as Startup
    const { name, created, shard, active, saved, source } = metadata
    const service = tcpServices.get(name)
    const now = Date.now()
    if (
      !service ||
      now >= created + 900_000 ||
      (active && !saved && !this.sessions.has(socket)) ||
      now >= (this.sessions.get(socket)?.idle ?? saved?.idle ?? created + 60_000)
    )
      return this.disconnect(socket)
    // Invalidate even a partial input before reusing its credit. The current
    // peer is restored from the local copy after the other peers.
    if (saved || !active || metadata.credit)
      socket.serializeAttachment({ name, shard, created, active: true, source })
    this.source = source
    this.shard = shard
    // A single socket can carry the unused slice across hibernation (or initial admission).
    // Consume once, before any await. Never keep a second spendable copy in memory.
    const today = Math.floor(now / 86400000)
    const carryCredit = saved?.credit && saved.day === today ? saved.credit : 0
    const initCredit = metadata.credit && metadata.creditDay === today ? metadata.credit : 0
    const usableCredit = carryCredit || initCredit
    if (usableCredit && this.paidUntil <= now && !this.renewal) {
      this.creditDay = today
      this.credit = usableCredit
    }
    // The clock stands still while code runs, so pay up front for the most CPU one
    // message may use. Unused time stays on the clock for the next message.
    if (!(await this.cover(shard, MESSAGE_CPU_MS))) return this.close()
    this.paidUntil -= MESSAGE_CPU_MS
    try {
      // Restore peers before allocating a new backend ID or inspecting live sessions.
      let server = this.servers.get(name)
      if (!server) {
        server = await service.open(this.ctx, this.archive, this.charge, this.onWrite, () =>
          this.close(),
        )
        this.servers.set(name, server)
        for (const other of this.ctx.getWebSockets()) {
          if (other === socket || other.readyState !== 1) continue
          const info = other.deserializeAttachment() as Startup
          if (info.name !== name || !info.active) continue
          if (!info.saved || Date.now() >= Math.min(info.saved.idle, info.created + 900_000))
            this.disconnect(other)
          else this.attach(other, info, server)
        }
      }
      if (socket.readyState !== 1) return
      const session = this.sessions.get(socket) ?? this.attach(socket, metadata, server)
      session.input(data)
      this.schedule(shard)
    } finally {
      this.pause()
    }
  }

  private attach(socket: Socket, metadata: Startup, server: Server) {
    const { name, shard, created, saved, source } = metadata
    const live = { name, shard, created, active: true, source }
    let remaining = saved?.remaining ?? 1024 * 1024
    let output = saved?.output ?? 4 * 1024 * 1024
    let frames = saved?.frames ?? 600
    const end = () => {
      if (!this.sessions.delete(socket)) return
      connection.close()
      if (socket.readyState === 1 || socket.readyState === 2) socket.close(1001, "session ended")
      this.pause()
    }
    const session: Session = {
      shard,
      end,
      parked: true,
      idle: saved?.idle ?? Date.now() + 60_000,
      expiry: created + 900_000,
      input(chunk) {
        remaining -= chunk.byteLength
        const now = Date.now()
        if (now >= this.idle || now >= this.expiry || remaining < 0 || --frames < 0) return end()
        this.idle = now + 60_000
        this.parked = false
        connection.input(new Uint8Array(chunk))
      },
    }
    const connection = server.connect({
      ...(saved ? { resume: saved.checkpoint } : {}),
      end,
      idle: (checkpoint) => {
        if (!this.sessions.has(socket) || checkpoint.length > 1800) return
        session.parked = true
        const credit = this.active() ? 0 : Math.max(0, this.paidUntil - Date.now() - 10)
        try {
          socket.serializeAttachment({
            ...live,
            saved: {
              credit,
              day: this.creditDay,
              checkpoint,
              remaining,
              output,
              frames,
              idle: session.idle,
            },
          })
        } catch {
          session.parked = false
          // Cloudflare caps attachments at 2048 serialized bytes. Pin larger state.
          return
        }
        if (credit) this.paidUntil = 0
        this.pause()
      },
      write: (chunk) => {
        output -= chunk.length
        if (!this.sessions.has(socket) || output < 0) return end()
        try {
          for (let i = 0; i < chunk.length; i += 2048)
            socket.send(chunk.subarray(i, i + 2048) as Uint8Array<ArrayBuffer>)
        } catch {
          end()
        }
      },
    })
    this.sessions.set(socket, session)
    return session
  }
}
