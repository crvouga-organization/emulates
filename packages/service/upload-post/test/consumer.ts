// Offline port of the daily publisher. Only an ephemeral loopback port is configurable.
import { existsSync } from "node:fs"
import { basename } from "node:path"
import type { Profile } from "../src/index.js"

export const platforms = ["tiktok", "youtube", "instagram"]
export const fields = {
  user: "demo",
  media_type: "REELS",
  privacyStatus: "public",
  categoryId: "20",
  privacy_level: "PUBLIC_TO_EVERYONE",
  brand_organic_toggle: "true",
  disable_inbox_fallback: "true",
}
export const first = Date.parse("2030-01-02T08:00:00-07:00")
const api = (port: number) => `http://127.0.0.1:${port}/api`
export function form(file: string, at = first) {
  const body = new FormData()
  for (const p of platforms) body.append("platform[]", p)
  for (const [name, value] of Object.entries({
    ...fields,
    title: `${basename(file)} #Shorts`,
    scheduled_date: new Date(at).toISOString(),
  }))
    body.set(name, value)
  body.set("video", Bun.file(file), basename(file))
  return body
}
export function submit(
  port: number,
  body: FormData,
  key: string,
  authorization = "Apikey fake-key",
) {
  return fetch(`${api(port)}/upload`, {
    method: "POST",
    body,
    redirect: "error",
    headers: { ...(authorization ? { authorization } : {}), "Idempotency-Key": key },
  })
}
export async function publish(port: number, files: string[]) {
  const pending = files.filter((file) => !existsSync(`${file}.scheduled.json`))
  if (!pending.length) return
  const response = await fetch(`${api(port)}/uploadposts/users`, {
    headers: { authorization: "Apikey fake-key" },
    redirect: "error",
  })
  if (!response.ok) throw Error(`Lookup ${response.status}`)
  const { profiles } = (await response.json()) as { profiles: Profile[] }
  const accounts = profiles.find((p) => p.username === fields.user)?.social_accounts
  for (const p of platforms) {
    const account = accounts?.[p]
    if (!account || account.reauth_required) throw Error(`Connect ${p}`)
  }
  const last = Date.parse("2030-01-02T21:30:00-07:00")
  const interval = Math.max(1800000, Math.floor((last - first) / Math.max(1, files.length - 1)))
  for (const [i, file] of files.entries()) {
    if (!pending.includes(file)) continue
    const at = first + i * interval
    const key = [fields.user, ...file.split("/").slice(-2)].join("-")
    const result = await submit(port, form(file, at), key)
    if (result.status !== 202) throw Error(`Scheduling failed with HTTP ${result.status}`)
    const { job_id, success } = (await result.json()) as { job_id: string; success: boolean }
    if (!success || !job_id) throw Error("No scheduling confirmation")
    await Bun.write(
      `${file}.scheduled.json`,
      JSON.stringify({
        job: job_id,
        at: new Date(at).toISOString(),
        platforms,
        title: `${basename(file)} #Shorts`,
      }),
    )
  }
}
