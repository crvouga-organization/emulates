export type Message = { to: string | string[]; subject?: string; kind?: string; code?: string }

/**
 * The hosted fleet's captured inbox: what the app sent through Resend and Twilio. Only the
 * fleet's admin token can read it.
 */
export function hostedInbox(id: string, adminToken: string, api = "https://fleet.emulates.dev") {
  return async (service: "resend" | "twilio"): Promise<Message[]> => {
    const response = await fetch(`${api}/v1/fleets/${id}/admin/${service}/outbox`, {
      headers: { authorization: `Bearer ${adminToken}` },
    })
    if (!response.ok) throw new Error(`Inbox unavailable: ${response.status}`)
    return ((await response.json()) as { messages: Message[] }).messages
  }
}
