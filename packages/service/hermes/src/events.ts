import { Collection } from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"
import { invalid } from "./fixtures.js"
import { HermesError, type RunRecord, record, terminal } from "./runs.js"

type Frame = { text: string; chunkBytes: number }
type BufferState = { frames: Frame[]; closed: boolean; created: number }
type Subscriber = { controller: ReadableStreamDefaultController<Uint8Array>; last: number }
const encoder = new TextEncoder()
const closed = { text: ": stream closed\n\n", chunkBytes: 0 }
function write(subscriber: Subscriber, frame: Frame) {
  const bytes = encoder.encode(frame.text)
  const size = frame.chunkBytes || bytes.length
  for (let offset = 0; offset < bytes.length; offset += size)
    subscriber.controller.enqueue(bytes.slice(offset, offset + size))
}

export class RunEvents {
  private readonly buffers: Collection<BufferState>
  private readonly subscribers = new Map<string, Subscriber>()
  constructor(
    sqlite: SqliteClient,
    namespace: string,
    private readonly now: () => number,
  ) {
    this.buffers = new Collection(sqlite, namespace, "hermes-event-buffers")
  }
  tick() {
    this.sweep()
    for (const sub of this.subscribers.values()) {
      if (this.now() - sub.last >= 10000) {
        write(sub, { text: ": keepalive\n\n", chunkBytes: 0 })
        sub.last = this.now()
      }
    }
  }
  sweep() {
    for (const { id, value } of this.buffers.list()) {
      if (this.now() - value.created > 300_000) this.buffers.delete(id)
    }
  }
  reset() {
    for (const sub of this.subscribers.values()) sub.controller.close()
    this.subscribers.clear()
  }
  private send(run: RunRecord, frames: Frame[], close: boolean) {
    const id = run.run_id
    const sub = this.subscribers.get(id)
    if (sub) {
      for (const frame of frames) write(sub, frame)
      sub.last = this.now()
      if (close) {
        sub.controller.close()
        this.subscribers.delete(id)
      }
    } else {
      const created = run.created_at * 1000
      if (this.now() - created > 300_000) return
      const buffer = this.buffers.get(id) ?? { frames: [], closed: false, created }
      if (!buffer.closed)
        this.buffers.insert(id, { frames: [...buffer.frames, ...frames], closed: close, created })
    }
  }
  script(run: RunRecord, body: unknown) {
    if (
      !record(body) ||
      !Array.isArray(body.events) ||
      body.events.some(
        (event) =>
          !record(event) ||
          !["tool.started", "tool.completed", "message.delta"].includes(String(event.event)),
      ) ||
      ("drop" in body && typeof body.drop !== "boolean")
    )
      return invalid()
    const chunkBytes = body.chunk_bytes ?? 0
    if (typeof chunkBytes !== "number" || !Number.isSafeInteger(chunkBytes) || chunkBytes < 0)
      return invalid()
    if (terminal(run.status) || this.buffers.get(run.run_id)?.closed)
      throw new HermesError(409, "Event stream closed")
    const frames = body.events.map((event) => ({
      text: `data: ${JSON.stringify({ ...event, run_id: run.run_id })}\n\n`,
      chunkBytes,
    }))
    this.send(run, frames, body.drop === true)
    return { emitted: frames.length }
  }
  settle(run: RunRecord) {
    const { run_id, status, output, usage, error, pending_steer } = run
    const text =
      "data: " +
      JSON.stringify({ event: `run.${status}`, run_id, output, usage, error, pending_steer }) +
      "\n\n"
    this.send(run, [{ text, chunkBytes: 0 }, closed], true)
  }
  open(run: RunRecord) {
    const id = run.run_id
    if (this.subscribers.has(id)) throw new HermesError(409, "Event stream in use")
    if (this.now() / 1000 - run.created_at > 300) {
      this.buffers.delete(id)
      throw new HermesError(404, `Run not found: ${id}`, "run_not_found")
    }
    const buffer = this.buffers.get(id)
    this.buffers.delete(id)
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const sub = { controller, last: this.now() }
        for (const frame of buffer?.frames ?? []) write(sub, frame)
        if (buffer?.closed || terminal(run.status)) controller.close()
        else this.subscribers.set(id, sub)
      },
      cancel: () => {
        this.subscribers.delete(id)
      },
    })
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
      },
    })
  }
}
