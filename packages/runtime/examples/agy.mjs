#!/usr/bin/env node
import { randomUUID } from "node:crypto"
// Local process fixture. Only the explicit fixture directory is used for state.
import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

const args = process.argv.slice(2)
function arg(name) {
  const index = args.indexOf(name)
  return index < 0 ? undefined : args[index + 1]
}
const directory = process.env.MOCKINGBIRD_AGY_DIR
if (
  !directory ||
  arg("--input-format") !== "stream-json" ||
  arg("--output-format") !== "stream-json"
) {
  throw new Error("Expected MOCKINGBIRD_AGY_DIR and stream-json input and output")
}
const config = JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8"))
const model = arg("--model") ?? "default"
const script = config.models.find((entry) => entry.model === model)
if (!script) throw new Error("Unscripted fixture model")
const conversation_id = arg("--conversation") ?? randomUUID()
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of lines) {
  const user = JSON.parse(line)
  if (user?.event !== "user" || typeof user.message?.content !== "string")
    throw new Error("Expected one user event")
  appendFileSync(join(directory, "invocations.ndjson"), JSON.stringify({ model }) + "\n")
  const send = (data) => process.stdout.write(JSON.stringify({ ...data, conversation_id }) + "\n")
  send({ event: "init" })
  if (script.stall) {
    // The consumer can test termination after receiving init without a terminal record.
    setInterval(() => {}, 60_000)
    break
  }
  const remaining = script.resetAt - config.now
  const result =
    remaining > 0
      ? {
          status: "FAILURE",
          status_code: 429,
          error: "RESOURCE_EXHAUSTED",
          retry_after_seconds: Math.ceil(remaining / 1000),
        }
      : { status: "SUCCESS", structured_output: script.output ?? { reply: "ok" } }
  send({ event: "result", result: { ...result, conversation_id } })
  if (remaining > 0) process.exitCode = 1
  break
}
lines.close()
process.stdin.destroy()
