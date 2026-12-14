import { AssertionError } from "node:assert"
import { ready } from "./readiness.js"
import { smoke } from "./smoke.js"

// Never print request URLs, SDK errors or response bodies. All may contain capabilities.
try {
  const { EXPECTED_HOSTED_REVISION } = process.env
  if (
    !(await ready(
      (url) => fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) }),
      EXPECTED_HOSTED_REVISION,
    ))
  )
    throw new AssertionError({
      message: "health or deployment revision unavailable before fleet creation",
    })
  await smoke((url, init) =>
    fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) }),
  )
  console.log("Live HTTPS smoke passed. Both synthetic fleets were deleted.")
} catch (error) {
  const message =
    error instanceof AssertionError && !error.generatedMessage
      ? error.message
      : "request or assertion failed"
  console.error(`Live HTTPS smoke failed: ${message}`)
  process.exitCode = 1
}
