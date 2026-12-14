// Quotas run after the billable edge invocation. Verify Workers Free without billing
// access. A paid account accepts custom CPU limits. Remove the unbound test script
// immediately in that case and stop without deploying the public service.
const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env
if (!token || !account) throw new Error("Require CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID")
const script = `mockingbird-plan-check-${crypto.randomUUID()}`
const url = `https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${script}`
const headers = { authorization: `Bearer ${token}` }
const body = new FormData()
body.set(
  "metadata",
  JSON.stringify({
    main_module: "index.js",
    compatibility_date: "2026-10-01",
    limits: { cpu_ms: 10 },
  }),
)
body.set(
  "index.js",
  new Blob(["export default {fetch(){return new Response(null,{status:404})}}"], {
    type: "application/javascript+module",
  }),
  "index.js",
)
const response = await fetch(url, { method: "PUT", headers, body, redirect: "error" })
if (response.ok) {
  const removed = await fetch(url, { method: "DELETE", headers, redirect: "error" })
  if (!removed.ok) throw new Error(`Remove private plan check script ${script}. No public deploy.`)
  throw new Error(
    "Workers accepts paid limits. Public deployment stopped until ingress spend is bounded.",
  )
}
const { errors } = (await response.json()) as { errors?: { code: number; message: string }[] }
if (!errors?.some((e) => e.code === 100328 && /Free plan/i.test(e.message))) {
  throw new Error(
    `Could not confirm Workers Free (HTTP ${response.status}, Cloudflare codes ${errors?.map((e) => e.code).join(",")}). Check Workers Scripts Edit.`,
  )
}
console.log("Confirmed Workers Free. Platform quotas cap ingress.")
