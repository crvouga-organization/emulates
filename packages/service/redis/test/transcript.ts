/** Reads `fixtures/redis-7.2.4.txt`: sections of commands, each followed by the reply it got. */
import { fileURLToPath } from "node:url"

export const TRANSCRIPT = fileURLToPath(new URL("fixtures/redis-7.2.4.txt", import.meta.url))

export interface Section {
  title: string
  commands: Array<{ line: string; reply: string }>
}

export const isReply = (line: string): boolean => line.startsWith("  ")
export const isCommand = (line: string): boolean => /^[^#\s]/.test(line)

export function sections(transcript: string): Section[] {
  const out: Section[] = []
  for (const line of transcript.split("\n")) {
    if (line.startsWith("## ")) out.push({ title: line.slice(3), commands: [] })
    const commands = out.at(-1)?.commands
    if (isCommand(line)) commands?.push({ line, reply: "" })
    const last = commands?.at(-1)
    if (last && isReply(line)) last.reply = line.trim()
  }
  return out
}

/** A command line as a request. Quoted arguments are JSON strings. */
export function request(line: string): Uint8Array {
  const parts = [...line.matchAll(/"(?:[^"\\]|\\.)*"|\S+/g)].map(([part]) =>
    Buffer.from(part.startsWith('"') ? String(JSON.parse(part)) : part),
  )
  return Buffer.concat([
    Buffer.from(`*${parts.length}\r\n`),
    ...parts.flatMap((part) => [Buffer.from(`$${part.length}\r\n`), part, Buffer.from("\r\n")]),
  ])
}

export const shownReply = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("utf8").replaceAll("\r\n", " ").trim()
