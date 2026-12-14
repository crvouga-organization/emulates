import { buildSchema, graphqlSync } from "graphql";
import { parseJsonBody, type RouteContext } from "../../core/index.js";
import type { GitHubReviewThread } from "../entities.js";
import { lookupRepo } from "../helpers.js";
import { assertAutomationWrite, assertRepoPermission, assertRepoRead } from "../route-helpers.js";
import { getGitHubStore } from "../store.js";

// Use GraphQL's parser, validator and executor for variables, aliases and fragments.
// Keep the schema narrow so unmodeled operations produce ordinary validation errors.
const schema = buildSchema(`
  scalar GitObjectID
  type Query { repository(owner: String!, name: String!): Repository }
  type Repository { pullRequest(number: Int!): PullRequest object(oid: GitObjectID!): Commit }
  type PullRequest {
    reviewThreads(first: Int!, after: String): PullRequestReviewThreadConnection!
    commits(last: Int!): PullRequestCommitConnection!
  }
  type PullRequestCommitConnection { nodes: [PullRequestCommit!]! }
  type PullRequestCommit { commit: Commit! }
  type Commit {
    oid: GitObjectID!
    statusCheckRollup: StatusCheckRollup
    deployments(last: Int!): DeploymentConnection!
  }
  type DeploymentConnection { nodes: [Deployment!]! }
  type Deployment { environment: String! latestStatus: DeploymentStatus }
  type DeploymentStatus { state: String! environmentUrl: String }
  type StatusCheckRollup { contexts(first: Int!, after: String): StatusCheckRollupContextConnection! }
  type StatusCheckRollupContextConnection { nodes: [StatusCheckRollupContext!]! totalCount: Int! pageInfo: PageInfo! }
  union StatusCheckRollupContext = CheckRun | StatusContext
  type CheckRun { name: String! status: String! conclusion: String detailsUrl: String }
  type StatusContext { context: String! state: String! targetUrl: String }
  type PullRequestReviewThreadConnection { nodes: [PullRequestReviewThread!]! totalCount: Int! pageInfo: PageInfo! }
  type PageInfo { hasNextPage: Boolean! endCursor: String }
  type PullRequestReviewThread {
    id: ID!
    isResolved: Boolean!
    path: String!
    line: Int
    comments(first: Int!, after: String): PullRequestReviewCommentConnection!
  }
  type PullRequestReviewCommentConnection { nodes: [PullRequestReviewComment!]! totalCount: Int! pageInfo: PageInfo! }
  type PullRequestReviewComment { body: String! author: Actor }
  interface Actor { login: String! }
  type User implements Actor { login: String! }
  type Bot implements Actor { login: String! }
  type Mutation { resolveReviewThread(input: ResolveReviewThreadInput!): ResolveReviewThreadPayload }
  input ResolveReviewThreadInput { threadId: ID! clientMutationId: String }
  type ResolveReviewThreadPayload { thread: PullRequestReviewThread clientMutationId: String }
`);

function size(n: number) {
  if (n < 1 || n > 100) throw new Error("Page size must be between 1 and 100");
  return n;
}

function connection<T>(rows: T[]) {
  return ({ first, after }: { first: number; after?: string | null }) => {
    if (after != null && !/^cursor:\d+$/.test(after)) throw new Error("Invalid cursor");
    const start = after == null ? 0 : Number(after.slice(7));
    const nodes = rows.slice(start, start + size(first));
    const end = start + nodes.length;
    return { nodes, totalCount: rows.length, pageInfo: { hasNextPage: end < rows.length, endCursor: nodes.length ? `cursor:${end}` : null } };
  };
}

function thread(row: GitHubReviewThread) {
  return {
    id: `PRRT_${row.id}`, path: row.path, line: row.line, isResolved: row.resolved,
    comments: connection(row.comments.map(({ body, login }) => ({
      body, author: { login, __typename: login.endsWith("[bot]") ? "Bot" : "User" },
    }))),
  };
}

export function graphqlRoutes({ app, store }: RouteContext) {
  const gh = getGitHubStore(store);
  app.post("/graphql", async (c) => {
    const body = await parseJsonBody(c);
    const user = c.get("authUser");
    const rootValue = {
      repository({ owner, name }: { owner: string; name: string }) {
        const repo = lookupRepo(gh, owner, name);
        if (!repo) return null;
        assertRepoRead(gh, user, repo);
        const commit = (oid: string) => ({
          oid,
          statusCheckRollup() {
            assertRepoPermission(gh, user, repo, ["checks", "statuses"]);
            const checks = gh.checkRuns.findBy("repo_id", repo.id).filter((row) => row.head_sha === oid).map((row) => ({
              __typename: "CheckRun", name: row.name, status: row.status.toUpperCase(),
              conclusion: row.conclusion?.toUpperCase() ?? null, detailsUrl: row.details_url,
            }));
            const latest = new Map(gh.statuses.findBy("repo_id", repo.id).filter((row) => row.sha === oid).map((row) => [row.context, row]));
            const statuses = [...latest.values()].map((row) => ({
              __typename: "StatusContext", context: row.context, state: row.state.toUpperCase(), targetUrl: row.target_url,
            }));
            return checks.length + statuses.length ? { contexts: connection([...checks, ...statuses]) } : null;
          },
          deployments({ last }: { last: number }) {
            assertRepoPermission(gh, user, repo, "deployments");
            return { nodes: gh.deployments.findBy("repo_id", repo.id).filter((row) => row.sha === oid).slice(-size(last)) };
          },
        });
        return {
          object({ oid }: { oid: string }) {
            return gh.commits.findBy("repo_id", repo.id).some((row) => row.sha === oid) ? commit(oid) : null;
          },
          pullRequest({ number }: { number: number }) {
            assertRepoPermission(gh, user, repo, "pull_requests");
            const pull = gh.pullRequests.findBy("repo_id", repo.id).find((row) => row.number === number);
            if (!pull) return null;
            return {
              reviewThreads: connection(gh.reviewThreads.findBy("repo_id", repo.id).filter((row) => row.pull_number === number).map(thread)),
              commits({ last }: { last: number }) {
                if (last !== 1) throw new Error("Mockingbird supports only commits(last: 1)");
                return { nodes: [{ commit: commit(pull.head_sha) }] };
              },
            };
          },
        };
      },
      resolveReviewThread({ input }: { input: { threadId: string; clientMutationId?: string } }) {
        const row = gh.reviewThreads.get(Number(/^PRRT_(\d+)$/.exec(input.threadId)?.[1]));
        const repo = row && gh.repos.get(row.repo_id);
        if (!row || !repo) throw new Error("Review thread not found");
        assertAutomationWrite(gh, user, repo, "pull_requests");
        return { thread: thread(gh.reviewThreads.update(row.id, { resolved: true })!), clientMutationId: input.clientMutationId };
      },
    };
    if (typeof body.query !== "string") return c.json({errors: [{message:"Expected a GraphQL query"}]}, 400);
    return c.json(graphqlSync({
      schema, source: body.query, rootValue,
      operationName: typeof body.operationName === "string" ? body.operationName : undefined,
      variableValues: body.variables as Record<string, unknown> | undefined,
    }));
  });
}
