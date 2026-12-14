import { expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { createRuntime } from "./src/index.js"

test("deployment.error is signed, replayable and independent of deployment reads", async () => {
  const signingSecret = "fixture"
  const received: string[] = []
  const runtime = createRuntime({
    fixtures: { teams: [{ slug: "test" }], projects: [{ name: "app", team: "test" }] },
    deploymentWebhook: {
      signingSecret,
      sink: async (req) => {
        const bytes = await req.text()
        expect(req.url).toBe("https://receiver.invalid/hook")
        expect(req.headers.get("x-vercel-signature")).toBe(
          createHmac("sha1", signingSecret).update(bytes).digest("hex"),
        )
        received.push(bytes)
        return new Response(null, { status: 204 })
      },
    },
  })
  const call = async (path: string, body?: unknown, status = 200) => {
    const r = await runtime.fetch(
      new Request(`http://mock.local${path}`, {
        headers: { authorization: "Bearer fixture-token", "content-type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      }),
    )
    expect(r.status).toBe(status)
    return JSON.parse(await r.text())
  }
  const teamId = (await call("/v2/teams")).teams[0].id
  expect(teamId).toBeString()
  const query = `?teamId=${teamId}`
  await call(
    `/v1/webhooks${query}`,
    { url: "https://receiver.invalid/hook", events: ["deployment.error"] },
    201,
  )
  const api = runtime.instance()
  const failure = { errorCode: "BUILD_FAILED", errorStep: "build", errorMessage: "fixture error" }
  const deploy = async (sha: string) => {
    api.failNextDeployment(failure)
    const meta = {
      githubCommitRef: "main",
      githubCommitSha: sha,
      githubCommitRepo: "demo",
      githubCommitOrg: "fixture",
    }
    const created = await call(`/v13/deployments${query}`, {
      name: "app",
      target: "production",
      meta,
    })
    const read = `/v13/deployments/${created.id}${query}`
    expect(created.readyState).toBe("BUILDING")
    expect((await call(read)).readyState).toBe("BUILDING")
    runtime.applyPreset("deployment_read_forbidden", "default", { count: 1 })
    const eventId = await api.finishDeployment(created.id)
    await call(read, undefined, 403)
    const failed = await call(read)
    expect(failed).toMatchObject({
      ...failure,
      readyState: "ERROR",
      meta,
      teamId,
      aliasAssigned: false,
    })
    const event = JSON.parse(received.at(-1) ?? "{}")
    expect(event).toMatchObject({
      type: "deployment.error",
      id: eventId,
      payload: {
        deployment: { id: created.id, meta },
        project: { id: failed.projectId },
        target: "production",
        team: { id: teamId },
      },
    })
    await expect(api.finishDeployment(created.id)).rejects.toThrow()
    return eventId
  }
  const first = await deploy("a".repeat(40))
  expect(await api.redeliver(first)).toEqual([204])
  expect(received[0]).toBe(received[1])
  expect(await deploy("b".repeat(40))).not.toBe(first)
  expect(received).toHaveLength(3)
  expect((await call(`/v13/deployments${query}`, { name: "app" })).readyState).toBe("READY")
  expect(received).toHaveLength(3)
})
