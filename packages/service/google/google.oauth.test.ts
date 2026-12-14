import { expect, test } from "bun:test"
import { createClock } from "@crvouga/mockingbird-service"
import { createLocalJWKSet, jwtVerify } from "jose"
import { createRuntime } from "./src/index.js"

const baseUrl = "https://google.test"
const email = "testuser@gmail.com"
const client = { client_id: "client-id", redirect_uri: "http://localhost:3000/callback" }
function setup() {
  const clock = createClock(() => 1700000000000)
  clock.freeze()
  const api = createRuntime({ clock, baseUrl })
  const request = (path: string, init: RequestInit = {}) =>
    api.fetch(new Request(baseUrl + path, init))
  const post = (path: string, values: Record<string, string>, namespace = "default") =>
    request(path, {
      method: "POST",
      headers: { "x-mockingbird-namespace": namespace },
      body: new URLSearchParams(values),
    })
  const code = async (claim = true) => {
    const response = await post("/o/oauth2/v2/auth/callback", {
      ...client,
      email,
      scope: "openid email profile",
      response_type: "code",
      ...(claim
        ? { claims: JSON.stringify({ id_token: { auth_time: { essential: true } } }) }
        : {}),
    })
    expect(response.status).toBe(302)
    const code = new URL(response.headers.get("location") ?? "").searchParams.get("code") ?? ""
    return { ...client, code, grant_type: "authorization_code", client_secret: "client-secret" }
  }
  const verify = async (idToken: string) => {
    const keys = await (await request("/oauth2/v3/certs")).json()
    return (
      await jwtVerify(idToken, createLocalJWKSet(keys), {
        issuer: baseUrl,
        audience: client.client_id,
        algorithms: ["RS256"],
        currentDate: new Date(clock.now()),
      })
    ).payload
  }
  const session = async (auth_time: number | string | null) =>
    request("/__admin/google/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, auth_time }),
    })
  return { clock, request, code, post, verify, session }
}
test("#1145 token aliases share one-use codes, signing keys, userinfo, namespace isolation and faults", async () => {
  const { code, post, request, verify } = setup()
  for (const path of ["/token", "/oauth2/token"]) {
    const grant = await code(false)
    expect((await post(path, grant, "other")).status).toBe(400)
    const fault = await request("/__admin/faults", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operationId: `POST ${path}`,
        status: 503,
        count: 1,
        body: { error: "synthetic" },
      }),
    })
    expect(fault.ok).toBe(true)
    expect((await post(path, grant)).status).toBe(503)
    const response = await post(path, grant)
    expect(response.status).toBe(200)
    const tokens = await response.json()
    const claims = await verify(tokens.id_token)
    expect(claims.auth_time).toBeUndefined()
    const user = await request("/oauth2/v2/userinfo", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    })
    expect(await user.json()).toMatchObject({ sub: claims.sub, email })
    const again = await post(path === "/token" ? "/oauth2/token" : "/token", grant)
    expect(again.status).toBe(400)
    expect(await again.json()).toMatchObject({ error: "invalid_grant" })
  }
})
test("#1146 signed authentication instant survives session reuse and refresh, with explicit overrides", async () => {
  const { clock, code, post, verify, session } = setup()
  const issue = async () => (await post("/token", await code())).json()
  const first = await issue()
  const epoch = Math.floor(clock.now() / 1000)
  expect((await verify(first.id_token)).auth_time).toBe(epoch)
  clock.advance(120000)
  expect((await verify((await issue()).id_token)).auth_time).toBe(epoch)
  for (const authTime of [epoch - 86400, epoch + 86400, null, "now"]) {
    expect((await session(authTime)).ok).toBe(true)
    const claims = await verify((await issue()).id_token)
    expect(claims.auth_time).toBe(authTime === "now" ? epoch + 120 : (authTime ?? undefined))
  }
  const refresh = await post("/oauth2/token", {
    grant_type: "refresh_token",
    refresh_token: first.refresh_token,
    client_id: client.client_id,
    client_secret: "client-secret",
  })
  expect(await verify((await refresh.json()).id_token)).toMatchObject({
    auth_time: epoch,
    iat: epoch + 120,
  })
  expect((await session(1.2)).status).toBe(400)
})
