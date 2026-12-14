import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const a = "a".repeat(40),
  b = "b".repeat(40),
  c = "c".repeat(40),
  d = "d".repeat(40),
  e = "e".repeat(40)
const repo = "/repos/admin/example"
const files = [{ filename: "src/example.ts", patch: "@@ -1 +1 @@\n-old\n+new\n" }]
async function setup() {
  const runtime = createRuntime({
    seed: 42,
    fixtures: {
      users: [{ login: "reader" }],
      tokens: { writer: { login: "admin" }, reader: { login: "reader" } },
    },
  })
  const call = (
    path: string,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    runtime.fetch(
      new Request(`http://mock.local${path}`, {
        method,
        headers: { authorization: "Bearer writer", "content-type": "application/json", ...headers },
        ...(body === undefined
          ? {}
          : { body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body) }),
      }),
    )
  const json = async (
    path: string,
    method = "GET",
    body?: unknown,
    headers?: Record<string, string>,
  ) => {
    const response = await call(path, method, body, headers)
    if (!response.ok) throw new Error(`${path} ${response.status} ${await response.text()}`)
    return response.json()
  }
  await json("/__admin/github/repositories", "POST", {
    owner: "admin",
    name: "example",
    commits: [
      { sha: a, parents: [] },
      { sha: b, parents: [a], files },
      { sha: c, parents: [b] },
      { sha: d, parents: [a] },
      { sha: e, parents: [c, d] },
    ],
    branches: { main: a, topic: b, other: d, combined: e },
  })
  const seed = (values: Record<string, unknown>) =>
    json("/__admin/github/scenarios", "POST", { owner: "admin", repo: "example", ...values })
  const graph = (query: string, variables: Record<string, unknown> = {}, token = "writer") =>
    json("/graphql", "POST", { query, variables }, { authorization: `Bearer ${token}` })
  const pull = () => json(`${repo}/pulls`, "POST", { title: "Test", head: "topic", base: "main" })
  const move = () =>
    json("/__admin/github/refs/move", "POST", {
      owner: "admin",
      repo: "example",
      ref: "refs/heads/topic",
      sha: c,
    })
  return { runtime, call, json, seed, graph, pull, move }
}

test("#1156 commit ancestry excludes the base and shared parents before pagination and after merge", async () => {
  const { json, move, pull } = await setup()
  await move()
  await json(`${repo}/git/refs/heads/main`, "PATCH", { sha: b })
  expect((await pull()).commits).toBe(1)
  const path = `${repo}/pulls`
  const commits = async (number: number, query = "") =>
    (await json(`${path}/${number}/commits${query}`)).map((row: { sha: string }) => row.sha)
  expect(await commits(1)).toEqual([c])
  expect(await commits(1, "?per_page=1&page=2")).toEqual([])
  await json(path, "POST", { title: "Other", head: "other", base: "main" })
  expect(await commits(2)).toEqual([d])
  expect((await json(`${path}/2`)).commits).toBe(1)
  await json(path, "POST", { title: "Combined", head: "combined", base: "main" })
  expect(await commits(3)).toEqual([c, d, e])
  expect(await commits(3, "?per_page=2&page=2")).toEqual([e])
  expect((await json(`${path}/3`)).commits).toBe(3)
  const merge = await json(`${path}/1/merge`, "PUT", { sha: c })
  expect(merge.merged).toBe(true)
  expect(await commits(1)).toEqual([c])
  expect((await json(`${path}/1`)).commits).toBe(1)
  expect(await commits(3)).toEqual([d, e])
  expect((await json(`${path}/3`)).commits).toBe(2)
})

test("#1157 merge probe reconciles lost acknowledgments and distinguishes closed pulls", async () => {
  const { json, call, pull, move } = await setup()
  const path = `${repo}/pulls/1`
  await pull()
  expect((await call(`${path}/merge`)).status).toBe(404)
  await json(path, "PATCH", { state: "closed" })
  expect((await call(`${path}/merge`)).status).toBe(404)
  await json(path, "PATCH", { state: "open" })
  await move()
  await json("/__admin/faults", "POST", { preset: "github_pr_merge_accepted_drop" })
  await expect(call(`${path}/merge`, "PUT", { sha: c })).rejects.toBeInstanceOf(TypeError)
  const probe = await call(`${path}/merge`)
  expect(probe.status).toBe(204)
  expect(await probe.text()).toBe("")
  const tip = (await json(`${repo}/branches/main`)).commit.sha
  expect(await json(path)).toMatchObject({
    merged: true,
    state: "closed",
    merge_commit_sha: tip,
    head: { sha: c },
    base: { sha: a },
    commits: 2,
  })
  expect((await call(`${repo}/pulls/99/merge`)).status).toBe(404)
})

test("#1103–1104 stale merges leave refs and pulls intact, and files agree with diff negotiation", async () => {
  const { call, json, pull, move } = await setup()
  await pull()
  const path = `${repo}/pulls/1`
  const conflict = await call(`${path}/merge`, "PUT", { sha: a })
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toMatchObject({ status: "409" })
  expect(await json(path)).toMatchObject({ state: "open", merged: false })
  expect((await json(`${repo}/git/ref/heads/main`)).object.sha).toBe(a)
  const diff = () => call(path, "GET", undefined, { accept: "application/vnd.github.diff" })
  const changed = await diff()
  expect(changed.headers.get("content-type")).toContain("application/vnd.github.diff")
  expect(await changed.text()).toBe(
    "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old\n+new\n",
  )
  expect(await json(`${path}/files`)).toMatchObject(files)
  await move()
  expect(await (await diff()).text()).toBe("")
  expect(await json(`${path}/files`)).toEqual([])
  expect((await call(`${path}/merge`, "PUT", { sha: b })).status).toBe(409)
  await json(path, "PATCH", { state: "closed" })
  expect((await call(`${path}/merge`, "PUT", { sha: c })).status).toBe(422)
})

test("#1105 thread cursors, mixed authors, denied and accepted resolutions", async () => {
  const { pull, seed, graph } = await setup()
  await pull()
  for (const path of ["a.ts", "b.ts"])
    await seed({
      kind: "thread",
      pull_number: 1,
      path,
      line: 2,
      comments: [
        { login: "test", body: "note" },
        { login: "ci[bot]", body: "result" },
      ],
    })
  const read = async (cursor?: string) =>
    (
      await graph(
        'query($cursor:String){repository(owner:"admin",name:"example"){pullRequest(number:1){reviewThreads(first:1,after:$cursor){nodes{id path line isResolved comments(first:10){nodes{body author{login __typename}}}} pageInfo{hasNextPage endCursor}}}}}',
        { cursor },
      )
    ).data.repository.pullRequest.reviewThreads
  const first = await read()
  const next = await read(first.pageInfo.endCursor)
  expect(first.nodes[0]).toMatchObject({
    path: "a.ts",
    line: 2,
    isResolved: false,
    comments: { nodes: [{ author: { __typename: "User" } }, { author: { __typename: "Bot" } }] },
  })
  expect(first.pageInfo.hasNextPage).toBe(true)
  expect(next.nodes[0].path).toBe("b.ts")
  expect(next.pageInfo.hasNextPage).toBe(false)
  const resolve = (token: string) =>
    graph(
      "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}",
      { id: first.nodes[0].id },
      token,
    )
  expect((await resolve("reader")).errors).toHaveLength(1)
  expect((await read()).nodes[0].isResolved).toBe(false)
  expect((await resolve("writer")).data.resolveReviewThread.thread.isResolved).toBe(true)
  expect((await read()).nodes[0].isResolved).toBe(true)
  expect((await read(first.pageInfo.endCursor)).nodes[0].isResolved).toBe(false)
})

test("#1106 GraphQL projects REST checks and commit-scoped legacy statuses on the current head", async () => {
  const { pull, json, graph, seed, move } = await setup()
  await pull()
  const read = async (first = 2) =>
    (
      await graph(
        'query($first:Int!){repository(owner:"admin",name:"example"){pullRequest(number:1){commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:$first){totalCount pageInfo{hasNextPage} nodes{__typename ... on CheckRun{name status conclusion detailsUrl} ... on StatusContext{context state targetUrl}}}}}}}}}}',
        { first },
      )
    ).data.repository.pullRequest.commits.nodes[0].commit
  expect(await read()).toEqual({ oid: b, statusCheckRollup: null })
  const check = await json(`${repo}/check-runs`, "POST", {
    head_sha: b,
    name: "tests",
    status: "in_progress",
    details_url: "https://example.test/check",
  })
  await seed({
    kind: "status",
    sha: b,
    context: "legacy",
    state: "success",
    target_url: "https://example.test/status",
  })
  expect((await read(1)).statusCheckRollup.contexts).toMatchObject({
    totalCount: 2,
    pageInfo: { hasNextPage: true },
  })
  expect((await read()).statusCheckRollup.contexts.nodes).toEqual([
    {
      __typename: "CheckRun",
      name: "tests",
      status: "IN_PROGRESS",
      conclusion: null,
      detailsUrl: "https://example.test/check",
    },
    {
      __typename: "StatusContext",
      context: "legacy",
      state: "SUCCESS",
      targetUrl: "https://example.test/status",
    },
  ])
  await json(`${repo}/check-runs/${check.id}`, "PATCH", {
    status: "completed",
    conclusion: "failure",
  })
  expect((await read()).statusCheckRollup.contexts.nodes[0].conclusion).toBe("FAILURE")
  await move()
  expect(await read()).toEqual({ oid: c, statusCheckRollup: null })
})

test("#1107 deployments preserve ordering, latest status and exact SHA", async () => {
  const { seed, graph } = await setup()
  const read = async (last = 10) =>
    (
      await graph(
        'query($sha:GitObjectID!, $last:Int!){repository(owner:"admin",name:"example"){object(oid:$sha){... on Commit{deployments(last:$last){nodes{environment latestStatus{state environmentUrl}}}}}}}',
        { sha: b, last },
      )
    ).data.repository.object.deployments.nodes
  const { deployment_id } = await seed({ kind: "deployment", sha: b, environment: "preview" })
  expect(await read()).toEqual([{ environment: "preview", latestStatus: null }])
  await seed({ kind: "deployment_status", deployment_id, state: "PENDING" })
  expect((await read())[0].latestStatus).toEqual({ state: "PENDING", environmentUrl: null })
  await seed({
    kind: "deployment_status",
    deployment_id,
    state: "SUCCESS",
    environment_url: "https://example.test",
  })
  const other = await seed({ kind: "deployment", sha: b, environment: "staging" })
  await seed({ kind: "deployment_status", deployment_id: other.deployment_id, state: "FAILURE" })
  await seed({ kind: "deployment", sha: c, environment: "preview" })
  expect(await read()).toEqual([
    {
      environment: "preview",
      latestStatus: { state: "SUCCESS", environmentUrl: "https://example.test" },
    },
    { environment: "staging", latestStatus: { state: "FAILURE", environmentUrl: null } },
  ])
  expect(await read(1)).toHaveLength(1)
})

test("#1108–1109 workflow dispatch, progression and failed-only versus full attempts", async () => {
  const { call, json, seed, runtime } = await setup()
  const actions = `${repo}/actions`
  const dispatch = (ref: string) => json(`${actions}/workflows/ci.yml/dispatches`, "POST", { ref })
  await seed({
    kind: "workflow",
    name: "CI",
    path: ".github/workflows/ci.yml",
    jobs: [
      { name: "build", conclusion: "failure" },
      { name: "deploy", needs: ["build"], conclusion: "skipped" },
      { name: "lint", conclusion: "success" },
    ],
  })
  expect((await json(`${actions}/workflows`)).workflows[0].state).toBe("active")
  const { workflow_run_id: run_id } = await dispatch("topic")
  await dispatch("main")
  const run = `${actions}/runs/${run_id}`
  const jobs = async () => (await json(`${run}/jobs`)).jobs
  expect((await json(`${actions}/runs?head_sha=${b}`)).workflow_runs).toMatchObject([
    { id: run_id, status: "queued", head_sha: b },
  ])
  expect((await jobs())[0]).toMatchObject({
    run_id,
    run_attempt: 1,
    status: "queued",
    started_at: null,
  })
  const advance = () => seed({ kind: "advance", run_id })
  await advance()
  expect((await json(run)).status).toBe("in_progress")
  expect((await jobs())[0].started_at).toBeString()
  await advance()
  expect(await json(run)).toMatchObject({ status: "completed", conclusion: "failure" })
  expect(await jobs()).toMatchObject([
    { conclusion: "failure" },
    { conclusion: "skipped" },
    { conclusion: "success" },
  ])
  const retry = `${run}/rerun-failed-jobs`
  expect((await call(`${actions}/runs/999/rerun-failed-jobs`, "POST")).status).toBe(404)
  expect((await call(retry, "POST", {}, { authorization: "Bearer reader" })).status).toBe(403)
  expect((await json(run)).run_attempt).toBe(1)
  expect((await call(retry, "POST")).status).toBe(201)
  expect(await json(run)).toMatchObject({
    id: run_id,
    head_sha: b,
    run_attempt: 2,
    status: "queued",
  })
  expect(await jobs()).toMatchObject([
    { name: "build", run_attempt: 2 },
    { name: "deploy", run_attempt: 2 },
  ])
  await advance()
  await advance()
  expect((await call(`${run}/rerun`, "POST")).status).toBe(201)
  expect(await jobs()).toHaveLength(3)
  await runtime.instance().reset()
  expect((await call(`${actions}/runs`)).status).toBe(404)
})

test("#1119 delivery detail includes the captured label event and no subscription secrets", async () => {
  const { json } = await setup()
  const hook = await json(`${repo}/hooks`, "POST", {
    name: "web",
    events: ["issues"],
    active: true,
    config: {
      url: "https://receiver.invalid/webhook",
      content_type: "json",
      secret: "inert-hook-secret",
    },
  })
  await json(`${repo}/issues`, "POST", { title: "example" })
  await json(`${repo}/labels`, "POST", { name: "ready", color: "ffffff" })
  await json(`${repo}/issues/1/labels`, "POST", { labels: ["ready"] })
  const path = `${repo}/hooks/${hook.id}/deliveries`
  const row = (await json(path)).find(
    (delivery: { action: string }) => delivery.action === "labeled",
  )
  expect(row.request).toBeUndefined()
  const detail = await json(`${path}/${row.id}`)
  expect(detail.request).toMatchObject({
    headers: { "X-GitHub-Event": "issues", "X-GitHub-Delivery": row.guid },
    payload: {
      action: "labeled",
      label: { name: "ready" },
      issue: { number: 1 },
      repository: { name: "example" },
      sender: { login: "admin" },
    },
  })
  expect(detail.response.payload).toBeNull()
  expect(JSON.stringify(detail)).not.toContain("inert-hook-secret")
})

test("#1131 binary assets round-trip by REST ID and tag-qualified browser URL", async () => {
  const { call, json } = await setup()
  for (const tag of ["v1", "v2"]) {
    const release = await json(`${repo}/releases`, "POST", {
      tag_name: tag,
      target_commitish: "main",
    })
    const bytes = Uint8Array.of(0, 255, 32, tag === "v1" ? 65 : 66)
    const asset = await json(
      `${repo}/releases/${release.id}/assets?name=model.bin`,
      "POST",
      bytes,
      { "content-type": "application/octet-stream" },
    )
    const path = `${repo}/releases/assets/${asset.id}`
    expect(await json(path)).toMatchObject({ name: "model.bin", size: 4 })
    const url = new URL(asset.browser_download_url)
    expect(url.pathname).toBe(`/admin/example/releases/download/${tag}/model.bin`)
    for (const response of [
      await call(path, "GET", undefined, { accept: "application/octet-stream" }),
      await call(url.pathname),
    ]) {
      expect(response.headers.get("content-type")).toBe("application/octet-stream")
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    }
  }
  expect(
    new Uint8Array(
      await (await call("/admin/example/releases/download/v1/model.bin")).arrayBuffer(),
    ),
  ).toEqual(Uint8Array.of(0, 255, 32, 65))
})
