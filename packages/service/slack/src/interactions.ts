import { Collection, hmac, opaqueToken } from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"
import type { SlackMessage, SlackState } from "./state.js"

export type InteractionOptions = {
  signingSecret: string
  sink: (request: Request) => Response | Promise<Response>
}

type Actor = { userId: string; teamId?: string }
type InteractionDelivery = {
  id: string
  payload: Record<string, unknown>
  body: string
  timestamp: string
  signature: string
  ack?: { status: number; body: string }
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** In-process, per-namespace controls. The callback URL is never fetched. */
export class SlackInteractions {
  private readonly deliveries: Collection<InteractionDelivery>
  private readonly triggers: Collection<{ expires: number; teamId: string }>
  constructor(
    sqlite: SqliteClient,
    private readonly namespace: string,
    private readonly state: SlackState,
    private readonly now: () => number,
    private readonly options: InteractionOptions | undefined,
    private readonly messageBody: (message: SlackMessage) => Record<string, unknown>,
  ) {
    this.deliveries = new Collection(sqlite, namespace, "interaction-deliveries")
    this.triggers = new Collection(sqlite, namespace, "interaction-triggers")
  }
  history() {
    return this.deliveries.list({ order: "oldest" }).map((row) => row.value)
  }
  private team(input: Actor) {
    const team = this.state.current().teamId
    if (!input.userId || (input.teamId !== undefined && input.teamId !== team))
      throw new Error("invalid_actor")
    return team
  }
  consume(trigger: string) {
    if (!trigger.startsWith("mock-trigger.")) return !this.options
    const entry = this.triggers.get(trigger)
    if (!entry || entry.teamId !== this.state.current().teamId || entry.expires <= this.now())
      return false
    this.triggers.delete(trigger)
    return true
  }
  async click(input: Actor & { channel: string; ts: string; actionId: string; blockId?: string }) {
    const teamId = this.team(input)
    const message = this.state.findMessage(input.channel, input.ts)
    if (!message || message.workspace !== teamId) throw new Error("message_not_found")
    for (const block of message.blocks ?? []) {
      if (!record(block) || (input.blockId && input.blockId !== block.block_id)) continue
      const elements = Array.isArray(block.elements) ? block.elements : [block.accessory]
      for (const button of elements) {
        if (!record(button) || button.type !== "button" || button.action_id !== input.actionId)
          continue
        return this.emit(
          {
            type: "block_actions",
            channel: { id: input.channel },
            message: this.messageBody(message),
            container: {
              type: "message",
              message_ts: message.ts,
              channel_id: message.channel,
              is_ephemeral: false,
            },
            actions: [
              {
                type: "button",
                action_id: button.action_id,
                block_id: block.block_id,
                value: button.value,
                action_ts: this.state.nextTs(this.now()),
              },
            ],
          },
          input,
        )
      }
    }
    throw new Error("action_not_found")
  }
  async submit(input: Actor & { viewId: string; values: Record<string, Record<string, unknown>> }) {
    const teamId = this.team(input)
    const view = this.state.views.get(input.viewId)
    if (view?.type !== "modal" || view.team_id !== teamId) throw new Error("view_not_found")
    return this.emit(
      { type: "view_submission", view: { ...view, state: { values: input.values } } },
      input,
    )
  }
  async replay(id: string, userId?: string) {
    const previous = this.deliveries.get(id)?.payload
    if (
      !previous ||
      !record(previous.team) ||
      previous.team.id !== this.state.current().teamId ||
      !record(previous.user)
    )
      throw new Error("interaction_not_found")
    return this.emit(previous, { userId: userId ?? String(previous.user.id) })
  }
  private async emit(fields: Record<string, unknown>, input: Actor) {
    if (!this.options) throw new Error("Configure interactions.sink and interactions.signingSecret")
    const teamId = this.team(input)
    const now = this.now()
    const id = opaqueToken(
      JSON.stringify([this.namespace, teamId, this.deliveries.nextSequence()]),
      24,
    )
    const trigger = `mock-trigger.${id}`
    const payload = {
      ...fields,
      trigger_id: trigger,
      team: { id: teamId },
      user: { id: input.userId, team_id: teamId },
      api_app_id: this.state.current().appId,
    }
    const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString()
    const timestamp = String(Math.floor(now / 1000))
    const signature = `v0=${await hmac("SHA-256", this.options.signingSecret, ["v0", timestamp, body].join(":"))}`
    const delivery: InteractionDelivery = { id, payload, body, timestamp, signature }
    this.triggers.insert(trigger, { expires: now + 3000, teamId })
    this.deliveries.insert(id, delivery)
    const response = await this.options.sink(
      new Request("https://slack-interaction.invalid/", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": signature,
        },
      }),
    )
    delivery.ack = { status: response.status, body: await response.text() }
    this.deliveries.update(id, delivery)
    return delivery
  }
}
