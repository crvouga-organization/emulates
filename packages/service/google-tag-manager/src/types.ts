export type TriggerType = "page_view" | "history_change" | "custom_event"

export type Trigger = {
  id: string
  type: TriggerType
  /** Required when `type === "custom_event"`: exact `dataLayer` event name to match. */
  eventName?: string
}

export type TagType = "custom_html" | "ga4_event"

export type TagFiringOption = "once_per_event" | "once_per_page" | "unlimited"

export type Tag = {
  id: string
  name: string
  type: TagType
  /** Trigger IDs that cause this tag to fire. */
  triggerIds: string[]
  /** For `type === "custom_html"`: HTML and/or `<script>` snippet to execute. */
  html?: string
  /** For `type === "ga4_event"`: GA4 measurement ID (e.g. `G-DEMO0001`). */
  measurementId?: string
  /** For `type === "ga4_event"`: event name to send (defaults to the triggering event name). */
  eventName?: string
  /** For `type === "ga4_event"`: static parameters attached to the GA4 event. */
  parameters?: Record<string, unknown>
  /** Controls repeated firing (`once_per_event` by default). */
  firingOption?: TagFiringOption
}

export type Container = {
  id: string
  name: string
  tags: Tag[]
  triggers: Trigger[]
  createdAt: number
  updatedAt: number
}

export type ContainerInput = {
  id: string
  name?: string
  tags?: readonly Tag[]
  triggers?: readonly Trigger[]
}

export type ConsentCommand = "default" | "update"

export type ConsentValue = string | number | boolean | string[]

export type ConsentState = Record<string, ConsentValue>

export type ConsentEntry = {
  id: string
  containerId: string
  command: ConsentCommand
  settings: ConsentState
  timestamp: number
}

export type TagFire = {
  id: string
  containerId: string
  tagId: string
  tagName: string
  tagType: TagType
  triggerId: string
  event: string | null
  payload?: Record<string, unknown>
  timestamp: number
}

export type TagFireInput = {
  tagId: string
  tagName: string
  tagType: TagType
  triggerId: string
  event?: string | null
  payload?: Record<string, unknown>
}

export type DataLayerPush = {
  id: string
  containerId: string
  dataLayerName: string
  sequence: number
  payload: unknown
  event: string | null
  firedTags: string[]
  hadCallback: boolean
  timestamp: number
}

export type DataLayerPushInput = {
  containerId: string
  dataLayerName?: string
  sequence?: number
  payload: unknown
  event?: string | null
  firedTags?: readonly string[]
  hadCallback?: boolean
  consent?: {
    command: ConsentCommand
    settings: ConsentState
  }
  tagFires?: readonly TagFireInput[]
}

export type GoogleTagManagerSettings = {
  containers?: readonly ContainerInput[]
}

export const DEFAULT_CONTAINER_ID = "GTM-DEMO01"

export const DEFAULT_CONTAINERS: readonly ContainerInput[] = [
  {
    id: DEFAULT_CONTAINER_ID,
    name: "Demo Web Container",
    triggers: [
      { id: "trg_page_view", type: "page_view" },
      { id: "trg_history_change", type: "history_change" },
    ],
    tags: [
      {
        id: "tag_ga4_page_view",
        name: "GA4 Page View",
        type: "ga4_event",
        triggerIds: ["trg_page_view"],
        measurementId: "G-DEMO0001",
        eventName: "page_view",
      },
    ],
  },
]
