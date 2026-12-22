import {
  getVercelStore,
  ProviderAPI,
  type ProviderOptions,
  seedVercel,
  upsertProjectDeploymentRefs,
  type VercelSeedConfig,
  vercelPlugin,
} from "@crvouga/emulates-http-provider"
import { hmac, opaqueToken } from "@crvouga/emulates-service"
import {
  clearVercelAnalyticsEvents,
  clearVercelSpeedInsightsVitals,
  listVercelAnalyticsEvents,
  listVercelSpeedInsightsVitals,
  registerVercelAnalyticsRoutes,
  type VercelAnalyticsFilter,
  type VercelAnalyticsRecord,
  type VercelSpeedInsightsFilter,
  type VercelSpeedInsightsRecord,
} from "./analytics.js"
import { document, operationIds, supportedOperationIds } from "./generated/openapi.js"

const extendedVercelPlugin: typeof vercelPlugin = {
  ...vercelPlugin,
  register(app, store, webhooks, baseUrl, tokenMap) {
    vercelPlugin.register(app, store, webhooks, baseUrl, tokenMap)
    registerVercelAnalyticsRoutes(app, store)
  },
}

export type { SqliteClient } from "@crvouga/emulates-sqlite"
export type {
  VercelAnalyticsFilter,
  VercelAnalyticsRecord,
  VercelSpeedInsightsFilter,
  VercelSpeedInsightsRecord,
}
export const VERCEL_NAMESPACE = "vercel"
type Failure = { errorCode: string; errorMessage: string; errorStep: string }
type Hook = { url: string; accountId: string }
type Delivery = { body: string; urls: string[] }
export type VercelAPIOptions = ProviderOptions & {
  fixtures?: VercelSeedConfig
  deploymentWebhook?: {
    signingSecret: string
    sink: (request: Request) => Response | Promise<Response>
  }
}
export class VercelAPI extends ProviderAPI {
  private readonly fixtures: VercelSeedConfig | undefined
  private readonly webhook: VercelAPIOptions["deploymentWebhook"]
  constructor(options: VercelAPIOptions = {}) {
    super(extendedVercelPlugin, options)
    this.webhook = options.deploymentWebhook
    this.fixtures = options.fixtures
    if (options.fixtures && !this.store.meta.has("configured-fixtures"))
      this.seed(options.fixtures, seedVercel)
    if (options.fixtures) this.store.meta.insert("configured-fixtures", true)
  }
  /** The next accepted create stays BUILDING until finishDeployment is called. */
  failNextDeployment(failure: Failure): void {
    if (this.store.meta.has("vercel:fail-next"))
      throw new Error("A deployment failure is already queued")
    this.store.meta.insert("vercel:fail-next", failure)
  }

  async finishDeployment(id: string) {
    const vs = getVercelStore(this.store)
    const pending = `vercel:pending:${id}`
    const failure = this.store.meta.get(pending) as Failure | undefined
    const dep = vs.deployments.findOneBy("uid", id)
    if (!failure || dep?.readyState !== "BUILDING") throw new Error("No pending deployment")
    const project = vs.projects.findOneBy("uid", dep.projectId)
    if (!project) throw new Error("Project not found")
    const now = this.store.now()
    const eventId = `evt_${opaqueToken(id, 24)}`
    const body = JSON.stringify({
      id: eventId,
      type: "deployment.error",
      createdAt: now,
      payload: {
        team: { id: project.accountId === dep.creatorId ? null : project.accountId },
        user: { id: dep.creatorId },
        project: { id: dep.projectId, name: project.name },
        target: dep.target,
        deployment: {
          id: dep.uid,
          name: dep.name,
          url: dep.url,
          meta: dep.meta,
          gitSource: dep.gitSource,
        },
        links: { deployment: dep.inspectorUrl, project: `https://vercel.invalid/${project.uid}` },
        plan: dep.plan,
        regions: dep.regions,
      },
    })
    const hooks = this.store.meta
      .list()
      .filter((row) => row.id.startsWith("vercel:hook:"))
      .map((row) => row.value as Hook)
    const urls = hooks.length
      ? hooks.filter((h) => h.accountId === project.accountId).map((h) => h.url)
      : ["https://vercel-webhook.invalid/"]
    this.sqlite.transaction(() => {
      const updated = vs.deployments.update(dep.id, {
        ...failure,
        readyState: "ERROR",
        state: "ERROR",
      })
      if (!updated) throw new Error("Deployment disappeared")
      upsertProjectDeploymentRefs(vs, project.id, updated)
      for (const build of vs.builds.findBy("deploymentId", id))
        vs.builds.update(build.id, { readyState: "ERROR", readyStateAt: now })
      vs.deploymentEvents.insert({
        deploymentId: id,
        type: "error",
        payload: { text: failure.errorMessage },
        date: now,
        serial: "3",
      })
      this.store.meta.delete(pending)
      this.store.meta.insert(`vercel:event:${eventId}`, { body, urls })
    })
    await this.redeliver(eventId)
    return eventId
  }

  async redeliver(eventId: string) {
    const delivery = this.store.meta.get(`vercel:event:${eventId}`) as Delivery | undefined
    if (!delivery) throw new Error("Unknown deployment event")
    if (!this.webhook) return []
    const signature = await hmac("SHA-1", this.webhook.signingSecret, delivery.body)
    const statuses: number[] = []
    for (const url of delivery.urls) {
      const result = await this.webhook.sink(
        new Request(url, {
          method: "POST",
          body: delivery.body,
          headers: { "content-type": "application/json", "x-vercel-signature": signature },
        }),
      )
      statuses.push(result.status)
    }
    return statuses
  }
  analyticsEvents(filter?: VercelAnalyticsFilter): VercelAnalyticsRecord[] {
    return listVercelAnalyticsEvents(this.store, filter)
  }

  clearAnalyticsEvents(): number {
    return clearVercelAnalyticsEvents(this.store)
  }

  speedInsightsVitals(filter?: VercelSpeedInsightsFilter): VercelSpeedInsightsRecord[] {
    return listVercelSpeedInsightsVitals(this.store, filter)
  }

  clearSpeedInsightsVitals(): number {
    return clearVercelSpeedInsightsVitals(this.store)
  }

  override async reset(): Promise<void> {
    await super.reset()
    if (this.fixtures) {
      this.seed(this.fixtures, seedVercel)
      this.store.meta.insert("configured-fixtures", true)
    }
  }
}
export type { VercelRuntime, VercelRuntimeOptions } from "./runtime.js"
export { createRuntime } from "./runtime.js"
export { document, operationIds, supportedOperationIds }
