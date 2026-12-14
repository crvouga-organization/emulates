// Structural guard for the two callers of the integration suite. No API calls.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"

type Step = { id?: string; run?: string; if?: string; "continue-on-error"?: boolean }
const workflow = (file: string) =>
  Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../.github/workflows", file), "utf8")) as {
    jobs: Record<
      string,
      { name: string; steps: Step[]; if?: string; "continue-on-error"?: boolean }
    >
  }
const suite = "bash infra/tcp/check.sh"
const job = workflow("pr.yml").jobs["tcp-e2e"]
assert.equal(job.name, "Hosted TCP E2E")
assert(!job.if && !job["continue-on-error"])
assert(job.steps.some((step) => step.run === suite && !step.if && !step["continue-on-error"]))

function guard(steps: Step[]) {
  const gate = steps.findIndex((s) => s.id === "tcp_e2e")
  assert(
    gate >= 0 && steps[gate].run === suite && !steps[gate].if && !steps[gate]["continue-on-error"],
  )
  const writes = steps.filter((step) =>
    /fleet\/deploy\.sh|tcp\/deploy\.ts --apply|wrangler deploy/.test(step.run ?? ""),
  )
  assert.equal(writes.length, 3)
  for (const step of writes) {
    assert(steps.indexOf(step) > gate)
    const required = "success() && steps.tcp_e2e.outcome == 'success'"
    assert(
      step.if === required ||
        step.if === `${required} && steps.stage.outputs.enabled != steps.gateway.outputs.enabled`,
    )
  }
}
const steps = workflow("publish.yml").jobs.deploy.steps
guard(steps)
const stage = steps.find((s) => s.id === "stage")
assert(stage)
assert.throws(() => guard([stage, ...steps.filter((s) => s !== stage)]))
assert.throws(() => guard(steps.map((s) => (s === stage ? { ...s, if: "always()" } : s))))
assert.throws(() =>
  guard(steps.map((s) => (s.id === "tcp_e2e" ? { ...s, "continue-on-error": true } : s))),
)
console.log("PR gate and production deployment ordering verified")
