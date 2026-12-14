import { execFileSync } from "node:child_process"
import type { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export async function dockerEngine(postgresDir: string) {
  const { Client } = await import(Bun.resolveSync("pg", postgresDir))
  const project = `mb-benchmark-${crypto.randomUUID()}`
  const file = join(import.meta.dir, "compose.yaml")
  const compose = (socket: string, ...args: string[]) =>
    execFileSync("docker", ["compose", "-f", file, "-p", project, ...args], {
      env: { ...process.env, BENCH_SOCKET: socket },
      timeout: 90_000,
      stdio: ["ignore", "ignore", "pipe"],
    })

  return {
    name: "PostgreSQL 18.7 (Docker Compose)",
    async open() {
      // Postgres takes ownership of the child directory. The enclosing directory stays private.
      const root = mkdtempSync(join(tmpdir(), "mb-pg-"))
      const socket = join(root, "socket")
      mkdirSync(socket)
      const db = new Client({
        host: socket,
        port: 5432,
        user: "postgres",
        database: "postgres",
        ssl: false,
        connectionTimeoutMillis: 5000,
        query_timeout: 5000,
      })
      function cleanup() {
        compose(socket, "down", "--volumes", "--timeout", "5")
        rmSync(root, { recursive: true, force: true })
      }
      const lifecycle: EventEmitter = process
      lifecycle.once("exit", cleanup)
      async function close() {
        try {
          await db.end()
        } finally {
          lifecycle.off("exit", cleanup)
          cleanup()
        }
      }
      try {
        compose(socket, "up", "--wait", "--wait-timeout", "35")
        await db.connect()
        return { query: async (sql: string) => (await db.query(sql)).rows, close }
      } catch (error) {
        await close()
        throw error
      }
    },
  }
}
