import {
  generateNodeId,
  getGitHubStore,
  type ProviderExpansion,
} from "@crvouga/mockingbird-http-provider"
import { syncToExpanded } from "./expanded-state.js"
import { type GitHubState, record, SeedError } from "./state.js"

function invalid(message: string): never {
  throw new SeedError(400, message)
}
function required(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) return invalid(`Expected ${field}`)
  return value
}

function workflowJobs(value: unknown) {
  if (!Array.isArray(value) || !value.length) return invalid("Expected jobs in dependency order")
  const known = new Set<string>()
  return value.map((job) => {
    if (!record(job)) return invalid("Expected job")
    const name = required(job.name, "job name")
    const needs = job.needs ?? []
    if (known.has(name) || !Array.isArray(needs) || !needs.every((dep) => known.has(dep)))
      return invalid("Job names must be unique and needs must refer to earlier jobs")
    known.add(name)
    const conclusion = job.conclusion
    if (conclusion !== "failure" && conclusion !== "success" && conclusion !== "skipped")
      return invalid("Expected success, failure or skipped")
    return {
      name,
      needs: needs as string[],
      conclusion: conclusion as "success" | "failure" | "skipped",
    }
  })
}

/** Admin-only controls share the provider's SQLite namespace, clock and reset. */
export function scenario(state: GitHubState, expansion: ProviderExpansion, body: unknown) {
  if (!record(body)) return invalid("Expected scenario")
  const owner = required(body.owner, "owner"),
    name = required(body.repo, "repo")
  const native = state.repository(owner, name)
  if (!native) throw new SeedError(404, "Repository not found")
  syncToExpanded(state, expansion)
  const gh = getGitHubStore(expansion.store)
  const repo = gh.repos.findOneBy("full_name", native.full_name)
  if (!repo) throw new SeedError(404, "Repository not found")
  const repo_id = repo.id
  switch (body.kind) {
    case "workflow": {
      const path = required(body.path, "workflow path")
      if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path))
        return invalid("Expected .github/workflows/<file>.yml")
      if (gh.workflows.findBy("repo_id", repo_id).some((row) => row.path === path))
        throw new SeedError(409, "Workflow already exists")
      const jobs = workflowJobs(body.jobs)
      const workflow = gh.workflows.insert({
        repo_id,
        name: required(body.name, "workflow name"),
        path,
        jobs,
        state: "active",
        node_id: "",
        badge_url: "",
      })
      gh.workflows.update(workflow.id, { node_id: generateNodeId("Workflow", workflow.id) })
      return { workflow_id: workflow.id }
    }
    case "advance": {
      const run = gh.workflowRuns.get(Number(body.run_id))
      if (!run || run.repo_id !== repo_id) throw new SeedError(404, "Run not found")
      if (run.status === "completed") throw new SeedError(409, "Run already completed")
      const workflow = gh.workflows.get(run.workflow_id)
      if (!workflow) throw new SeedError(404, "Workflow not found")
      const status = run.status === "queued" ? "in_progress" : "completed"
      const now = expansion.store.isoNow()
      const jobs = gh.jobs
        .findBy("run_id", run.id)
        .filter((job) => job.run_attempt === run.run_attempt)
      let failed = false
      for (const job of jobs) {
        const outcome = workflow.jobs?.find((row) => row.name === job.name)
        if (!outcome) return invalid("Missing job outcome")
        const conclusion = status === "completed" ? outcome.conclusion : null
        if (conclusion === "failure") failed = true
        gh.jobs.update(job.id, {
          status,
          conclusion,
          started_at: job.started_at ?? now,
          completed_at: status === "completed" ? now : null,
        })
      }
      const conclusion = status === "completed" ? (failed ? "failure" : "success") : null
      gh.workflowRuns.update(run.id, {
        status,
        conclusion,
        run_started_at: status === "in_progress" ? now : run.run_started_at,
      })
      return { run_id: run.id, run_attempt: run.run_attempt, status, conclusion }
    }
    case "thread": {
      const pull_number = Number(body.pull_number)
      if (!gh.pullRequests.findBy("repo_id", repo_id).some((row) => row.number === pull_number))
        throw new SeedError(404, "Pull not found")
      const line = Number(body.line)
      if (
        !Number.isSafeInteger(line) ||
        line < 1 ||
        !Array.isArray(body.comments) ||
        !body.comments.length
      )
        return invalid("Expected positive line and comments")
      const comments = body.comments.map((comment) => {
        if (!record(comment)) return invalid("Expected comment")
        return {
          login: required(comment.login, "login"),
          body: required(comment.body, "comment body"),
        }
      })
      const row = gh.reviewThreads.insert({
        repo_id,
        pull_number,
        line,
        path: required(body.path, "path"),
        comments,
        resolved: false,
      })
      return { thread_id: `PRRT_${row.id}` }
    }
    case "status":
    case "deployment": {
      const sha = required(body.sha, "sha")
      if (!state.commit(owner, name, sha)) throw new SeedError(404, "Commit not found")
      if (body.kind === "deployment") {
        const row = gh.deployments.insert({
          repo_id,
          sha,
          environment: required(body.environment, "environment"),
          latestStatus: null,
        })
        return { deployment_id: row.id }
      }
      const result = body.state
      if (
        result !== "error" &&
        result !== "failure" &&
        result !== "pending" &&
        result !== "success"
      )
        return invalid("Invalid status state")
      const row = gh.statuses.insert({
        repo_id,
        sha,
        state: result,
        context: required(body.context, "context"),
        target_url: body.target_url == null ? null : required(body.target_url, "target_url"),
      })
      return { status_id: row.id }
    }
    case "deployment_status": {
      const row = gh.deployments.get(Number(body.deployment_id))
      if (!row || row.repo_id !== repo_id) throw new SeedError(404, "Deployment not found")
      const result = body.state
      if (
        result !== "PENDING" &&
        result !== "SUCCESS" &&
        result !== "FAILURE" &&
        result !== "ERROR" &&
        result !== "IN_PROGRESS" &&
        result !== "QUEUED" &&
        result !== "INACTIVE"
      )
        return invalid("Invalid deployment state")
      gh.deployments.update(row.id, {
        latestStatus: {
          state: result,
          environmentUrl:
            body.environment_url == null ? null : required(body.environment_url, "environment_url"),
        },
      })
      return { deployment_id: row.id }
    }
    default:
      return invalid("Unknown GitHub scenario kind")
  }
}
