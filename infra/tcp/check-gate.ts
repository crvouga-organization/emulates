// Structural guard for both callers of the integration suite. No API calls.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"

type Gate = {
  if?: string
  "continue-on-error"?: boolean
  uses?: string
  with?: Record<string, unknown>
}
type Step = Gate & { run?: string }
type Job = Gate & { name?: string; steps: Step[]; needs?: string; secrets?: string }
const workflow = (file: string) =>
  Bun.YAML.parse(readFileSync(join(import.meta.dir, "../../.github/workflows", file), "utf8")) as {
    jobs: Record<string, Job>
  }
const suite = "bash infra/tcp/check.sh"
const job = workflow("pr.yml").jobs["tcp-e2e"]
assert.equal(job.name, "Hosted TCP E2E")
assert(!job.if && !job["continue-on-error"])
assert(job.steps.some((step) => step.run === suite && !step.if && !step["continue-on-error"]))

const hosting = "crvouga-organization/personal/.github/workflows/hosting.yml@main"
const main = "github.ref == 'refs/heads/main' && github.event_name != 'pull_request'"
function guard({ validate, build, shared, smoke }: Record<string, Job>) {
  assert.equal(validate.uses, hosting)
  assert.equal(validate.if, "github.event_name == 'pull_request'")
  assert.equal(validate.secrets, undefined)
  assert.deepEqual(validate.with, { validate_only: true })

  assert.equal(build.if, main)
  assert(!build["continue-on-error"] && !JSON.stringify(build).includes("secrets."))
  const { steps } = build
  const required = [
    steps.find((s) => s.run?.startsWith("bunx turbo run build test typecheck ")),
    steps.find((s) => s.run === "bash sites/fleet/test/rollback.sh"),
    steps.find((s) => s.run === "bun run docs:build"),
    steps.find((s) => s.run === suite),
    steps.find((s) => s.run === 'bash sites/fleet/package-edge.sh "$RUNNER_TEMP/edge-build"'),
  ]
  const uploads = steps.filter((s) => s.uses?.startsWith("actions/upload-artifact@"))
  assert.equal(uploads.length, 1)
  const upload = uploads[0]
  assert.match(upload.uses ?? "", /^actions\/upload-artifact@[0-9a-f]{40}$/)
  assert.deepEqual(upload.with, {
    name: "edge-build",
    path: `\${{ runner.temp }}/edge-build`,
    "include-hidden-files": true,
    "if-no-files-found": "error",
  })
  let previous = -1
  for (const step of [...required, upload]) {
    assert(step && !step.if && !step["continue-on-error"])
    assert(steps.indexOf(step) > previous)
    previous = steps.indexOf(step)
  }
  assert.equal(shared.needs, "build")
  assert.equal(shared.if, main)
  assert.equal(shared.uses, hosting)
  assert.equal(shared.secrets, "inherit")
  assert.equal(smoke.needs, "shared")
  assert(!smoke.if && !smoke["continue-on-error"])
  assert(smoke.steps.some((s) => s.run === "bun sites/fleet/pressure.ts refresh"))
  assert(smoke.steps.some((s) => s.run === "bun run --cwd sites/fleet smoke:live"))
}

const jobs = workflow("publish.yml").jobs
guard(jobs)
const { steps } = jobs.build
const early = [...steps]
early.unshift(early.pop() as Step)
assert.throws(() => guard({ ...jobs, build: { ...jobs.build, steps: early } }))
assert.throws(() => guard({ ...jobs, shared: { ...jobs.shared, if: "always()" } }))
assert.throws(() => guard({ ...jobs, validate: { ...jobs.validate, secrets: "inherit" } }))
const skipped = steps.map((s) => (s.run === suite ? { ...s, "continue-on-error": true } : s))
assert.throws(() => guard({ ...jobs, build: { ...jobs.build, steps: skipped } }))
console.log("PR gate and production deployment ordering verified")
