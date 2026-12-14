import assert from "node:assert/strict"
import { issue, verify } from "../src/capability.js"

const key = crypto.randomUUID()
const n = Number(process.argv[2] ?? 100000)
const ids = new Set<string>()
const start = performance.now()
const cpu = process.cpuUsage()
for (let i = 0; i < n; i += 100) {
  const grants = await Promise.all(
    Array.from({ length: Math.min(100, n - i) }, () => issue(key, false)),
  )
  for (const grant of grants) ids.add(grant.id)
  const sample = grants[0]
  assert(sample)
  assert.equal((await verify(key, sample.database, true))?.id, sample.id)
}
assert.equal(ids.size, n)
const usage = process.cpuUsage(cpu)
const elapsed = performance.now() - start
console.log({
  issued: n,
  ms: Math.round(elapsed),
  cpuMs: Math.round((usage.user + usage.system) / 1000),
  perSecond: Math.round((n * 1000) / elapsed),
})
