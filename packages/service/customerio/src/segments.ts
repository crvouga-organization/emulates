import { jsonRes, type OperationContext } from "@crvouga/mockingbird-service"
import { resolvePerson } from "./history.js"
import type { CustomerIoState } from "./state.js"

type Segment = {
  id: number
  name: string
  description?: string
  members?: string[]
}

/** Validate the full replacement before setContent writes any lists. */
export const validateSegments = (items: Record<string, unknown>[], state: CustomerIoState) => {
  const ids = new Set<number>()
  for (const [index, item] of items.entries()) {
    const { id, name, description = "", members = [] } = item
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || ids.has(id)) {
      return `segments[${index}]: expected a unique positive integer id`
    }
    ids.add(id)
    if (typeof name !== "string" || !name || typeof description !== "string") {
      return `segments[${index}]: expected a name and optional string description`
    }
    if (
      !Array.isArray(members) ||
      new Set(members).size !== members.length ||
      !members.every((member) => typeof member === "string" && state.profile(member))
    ) {
      return `segments[${index}]: members must be distinct existing customer IDs`
    }
  }
  return undefined
}

const metadata = ({ id, name, description = "" }: Segment) => ({ id, name, description })
const error = (status: number, message: string) => jsonRes(status, { meta: { error: message } })

export const segmentOperations = (state: CustomerIoState) => {
  const segments = () => state.contentOf("segments") as Segment[]
  const find = (context: OperationContext) =>
    segments().find((segment) => String(segment.id) === context.params.segment_id)
  return {
    ListSegments: () => jsonRes(200, { segments: segments().map(metadata) }),
    GetPersonSegments: (context: OperationContext) => {
      const profile = resolvePerson(state, context)
      if (profile instanceof Response) return profile
      const matches = segments().filter((segment) => segment.members?.includes(profile.id))
      return jsonRes(200, { segments: matches.map(metadata) })
    },
    GetSegmentCount: (context: OperationContext) => {
      const segment = find(context)
      if (!segment) return error(404, "not found")
      return jsonRes(200, { segment_id: segment.id, count: segment.members?.length ?? 0 })
    },
    GetSegmentMembership: (context: OperationContext) => {
      const segment = find(context)
      if (!segment) return error(404, "not found")
      const limit = Number(context.query.limit ?? 1000)
      if (!Number.isInteger(limit) || limit < 1 || limit > 30000) {
        return error(400, "limit must be an integer between 1 and 30000")
      }
      let offset = 0
      if (context.query.start !== undefined) {
        try {
          const token = atob(String(context.query.start))
          const match = /^segment:(\d+):([1-9]\d*)$/.exec(token)
          if (!match || match[1] !== String(segment.id)) return error(400, "invalid start cursor")
          offset = Number(match[2])
          if (!Number.isSafeInteger(offset)) return error(400, "invalid start cursor")
        } catch {
          return error(400, "invalid start cursor")
        }
      }
      const members = segment.members ?? []
      const ids = members.slice(offset, offset + limit)
      const identifiers = ids.map((id) => {
        const profile = state.profile(id)
        return { id, cio_id: profile?.cioId, email: profile?.email ?? null }
      })
      const end = offset + ids.length
      return jsonRes(200, {
        segment_id: segment.id,
        ids,
        identifiers,
        ...(end < members.length ? { next: btoa(`segment:${segment.id}:${end}`) } : {}),
      })
    },
  }
}
