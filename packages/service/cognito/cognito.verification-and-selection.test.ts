import { describe, expect, test } from "bun:test"
import { createRuntime } from "./src/runtime.js"

const origin = "http://cognito.test"
const poolId = "us-east-1_fixture"
const clientId = "fixture-client"
const adminAuth = { authorization: "AWS4-HMAC-SHA256 Credential=fixture/20260101/us-east-1" }
const decodeJwt = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1] as string, "base64url").toString())

const rpc = async (
  runtime: ReturnType<typeof createRuntime>,
  target: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) => {
  const response = await runtime.fetch(
    new Request(`${origin}/`, {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": `AWSCognitoIdentityProviderService.${target}`,
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, body: await response.json() }
}

const adminGet = async (runtime: ReturnType<typeof createRuntime>, path: string) => {
  const response = await runtime.fetch(new Request(`${origin}/__admin${path}`))
  return { status: response.status, body: await response.json() }
}

const adminPost = async (
  runtime: ReturnType<typeof createRuntime>,
  path: string,
  body: unknown,
) => {
  const response = await runtime.fetch(
    new Request(`${origin}/__admin${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  )
  return { status: response.status, body: await response.json() }
}

describe("ConfirmSignUp & ConfirmForgotPassword attribute verification (#1331)", () => {
  test("ConfirmSignUp with emailed code sets email_verified in AdminGetUser and ID token", async () => {
    const runtime = createRuntime({ poolId, clientId })
    const Username = "a@example.test"
    const Password = "Password!122"
    await rpc(runtime, "SignUp", {
      ClientId: clientId,
      Username,
      Password,
      UserAttributes: [{ Name: "email", Value: Username }],
    })
    const confirmed = await rpc(runtime, "ConfirmSignUp", {
      ClientId: clientId,
      Username,
      ConfirmationCode: "123456",
    })
    expect(confirmed.status).toBe(200)

    const user = await rpc(runtime, "AdminGetUser", { UserPoolId: poolId, Username }, adminAuth)
    expect(user.status).toBe(200)
    expect(user.body.UserStatus).toBe("CONFIRMED")
    expect(user.body.UserAttributes).toContainEqual({ Name: "email_verified", Value: "true" })

    const auth = await rpc(runtime, "InitiateAuth", {
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: clientId,
      AuthParameters: { USERNAME: Username, PASSWORD: Password },
    })
    expect(auth.status).toBe(200)
    const idClaims = decodeJwt(auth.body.AuthenticationResult.IdToken)
    expect(idClaims.email).toBe(Username)
    expect(idClaims.email_verified).toBe(true)
  })

  test("ConfirmSignUp with SMS code sets phone_number_verified in AdminGetUser and ID token", async () => {
    const runtime = createRuntime({ poolId, clientId })
    const Username = "sms-user"
    const Password = "Password!122"
    await rpc(runtime, "SignUp", {
      ClientId: clientId,
      Username,
      Password,
      UserAttributes: [{ Name: "phone_number", Value: "+12025550142" }],
    })
    await rpc(runtime, "ConfirmSignUp", {
      ClientId: clientId,
      Username,
      ConfirmationCode: "123456",
    })

    const user = await rpc(runtime, "AdminGetUser", { UserPoolId: poolId, Username }, adminAuth)
    expect(user.body.UserAttributes).toContainEqual({
      Name: "phone_number_verified",
      Value: "true",
    })
    expect(user.body.UserAttributes).not.toContainEqual({
      Name: "email_verified",
      Value: "true",
    })

    const auth = await rpc(runtime, "InitiateAuth", {
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: clientId,
      AuthParameters: { USERNAME: Username, PASSWORD: Password },
    })
    const idClaims = decodeJwt(auth.body.AuthenticationResult.IdToken)
    expect(idClaims.phone_number).toBe("+12025550142")
    expect(idClaims.phone_number_verified).toBe(true)
  })

  test("AdminConfirmSignUp leaves email_verified and phone_number_verified untouched", async () => {
    const runtime = createRuntime({ poolId, clientId })
    const Username = "admin-confirmed@example.test"
    const Password = "Password!122"
    await rpc(runtime, "SignUp", {
      ClientId: clientId,
      Username,
      Password,
      UserAttributes: [{ Name: "email", Value: Username }],
    })
    const confirmed = await rpc(
      runtime,
      "AdminConfirmSignUp",
      { UserPoolId: poolId, Username },
      adminAuth,
    )
    expect(confirmed.status).toBe(200)

    const user = await rpc(runtime, "AdminGetUser", { UserPoolId: poolId, Username }, adminAuth)
    expect(user.body.UserStatus).toBe("CONFIRMED")
    expect(
      user.body.UserAttributes.find((a: { Name: string }) => a.Name === "email_verified"),
    ).toBeUndefined()

    const auth = await rpc(runtime, "InitiateAuth", {
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: clientId,
      AuthParameters: { USERNAME: Username, PASSWORD: Password },
    })
    const idClaims = decodeJwt(auth.body.AuthenticationResult.IdToken)
    expect(idClaims.email_verified).toBe(false)
  })

  test("ConfirmForgotPassword marks email_verified (or phone_number_verified for SMS) true", async () => {
    const runtime = createRuntime({
      poolId,
      clientId,
      users: [
        {
          username: "mail-reset",
          password: "Password!122",
          confirmed: true,
          attributes: [{ Name: "email", Value: "mail-reset@example.test" }],
        },
        {
          username: "sms-reset",
          password: "Password!122",
          confirmed: true,
          attributes: [{ Name: "phone_number", Value: "+12025550199" }],
        },
      ],
    })

    await rpc(runtime, "ForgotPassword", { ClientId: clientId, Username: "mail-reset" })
    const mailConfirm = await rpc(runtime, "ConfirmForgotPassword", {
      ClientId: clientId,
      Username: "mail-reset",
      ConfirmationCode: "654321",
      Password: "NewPassword!122",
    })
    expect(mailConfirm.status).toBe(200)
    const mailUser = await rpc(
      runtime,
      "AdminGetUser",
      { UserPoolId: poolId, Username: "mail-reset" },
      adminAuth,
    )
    expect(mailUser.body.UserAttributes).toContainEqual({ Name: "email_verified", Value: "true" })

    await rpc(runtime, "ForgotPassword", { ClientId: clientId, Username: "sms-reset" })
    const smsConfirm = await rpc(runtime, "ConfirmForgotPassword", {
      ClientId: clientId,
      Username: "sms-reset",
      ConfirmationCode: "654321",
      Password: "NewPassword!122",
    })
    expect(smsConfirm.status).toBe(200)
    const smsUser = await rpc(
      runtime,
      "AdminGetUser",
      { UserPoolId: poolId, Username: "sms-reset" },
      adminAuth,
    )
    expect(smsUser.body.UserAttributes).toContainEqual({
      Name: "phone_number_verified",
      Value: "true",
    })
  })
})

describe("distinct confirmation codes per delivery & expiration (#1332)", () => {
  test("default codes mode keeps 123456 and 654321 for backwards compatibility", async () => {
    const runtime = createRuntime({ poolId, clientId })
    await rpc(runtime, "SignUp", {
      ClientId: clientId,
      Username: "fixed@example.test",
      Password: "Password!122",
      UserAttributes: [{ Name: "email", Value: "fixed@example.test" }],
    })
    const codes = await adminGet(runtime, "/codes?username=fixed%40example.test")
    expect(codes.body.confirmationCode).toBe("123456")
  })

  test("codes: 'generated' produces distinct deterministic 6-digit codes per user and per delivery", async () => {
    const run = async (seed: string) => {
      const runtime = createRuntime({ poolId, clientId, codes: "generated", seed })
      await rpc(runtime, "SignUp", {
        ClientId: clientId,
        Username: "u1@example.test",
        Password: "Password!122",
        UserAttributes: [{ Name: "email", Value: "u1@example.test" }],
      })
      await rpc(runtime, "SignUp", {
        ClientId: clientId,
        Username: "u2@example.test",
        Password: "Password!122",
        UserAttributes: [{ Name: "email", Value: "u2@example.test" }],
      })
      const c1 = (await adminGet(runtime, "/codes?username=u1%40example.test")).body
        .confirmationCode as string
      const c2 = (await adminGet(runtime, "/codes?username=u2%40example.test")).body
        .confirmationCode as string
      return { runtime, c1, c2 }
    }

    const first = await run("seed-a")
    const second = await run("seed-a")
    expect(first.c1).toMatch(/^\d{6}$/)
    expect(first.c2).toMatch(/^\d{6}$/)
    expect(first.c1).not.toBe(first.c2)
    // Seed determinism: identical seed yields identical codes.
    expect(second.c1).toBe(first.c1)
    expect(second.c2).toBe(first.c2)

    // Resend invalidates the old code and issues a new distinct code.
    await rpc(first.runtime, "ResendConfirmationCode", {
      ClientId: clientId,
      Username: "u1@example.test",
    })
    const c1New = (await adminGet(first.runtime, "/codes?username=u1%40example.test")).body
      .confirmationCode as string
    expect(c1New).toMatch(/^\d{6}$/)
    expect(c1New).not.toBe(first.c1)

    const staleAttempt = await rpc(first.runtime, "ConfirmSignUp", {
      ClientId: clientId,
      Username: "u1@example.test",
      ConfirmationCode: first.c1,
    })
    expect(staleAttempt.status).toBe(400)
    expect(staleAttempt.body.__type).toBe("CodeMismatchException")

    const freshAttempt = await rpc(first.runtime, "ConfirmSignUp", {
      ClientId: clientId,
      Username: "u1@example.test",
      ConfirmationCode: c1New,
    })
    expect(freshAttempt.status).toBe(200)

    // Outbox recorded both codes in send order.
    const outbox = (await adminGet(first.runtime, "/outbox?username=u1%40example.test")).body
      .messages as { trigger: string; code: string }[]
    expect(outbox.map((m) => [m.trigger, m.code])).toEqual([
      ["SignUp", first.c1],
      ["ResendConfirmationCode", c1New],
    ])
  })

  test("codes: 'generated' invalidates stale codes on ForgotPassword and UpdateUserAttributes", async () => {
    const runtime = createRuntime({
      poolId,
      clientId,
      codes: "generated",
      seed: "seed-b",
      users: [
        {
          username: "ada",
          password: "Password!122",
          confirmed: true,
          attributes: [{ Name: "email", Value: "ada@example.test" }],
        },
      ],
    })

    await rpc(runtime, "ForgotPassword", { ClientId: clientId, Username: "ada" })
    const reset1 = (await adminGet(runtime, "/codes?username=ada")).body.resetCode as string
    await rpc(runtime, "ForgotPassword", { ClientId: clientId, Username: "ada" })
    const reset2 = (await adminGet(runtime, "/codes?username=ada")).body.resetCode as string
    expect(reset1).not.toBe(reset2)

    const staleReset = await rpc(runtime, "ConfirmForgotPassword", {
      ClientId: clientId,
      Username: "ada",
      ConfirmationCode: reset1,
      Password: "Password!233",
    })
    expect(staleReset.body.__type).toBe("CodeMismatchException")

    const okReset = await rpc(runtime, "ConfirmForgotPassword", {
      ClientId: clientId,
      Username: "ada",
      ConfirmationCode: reset2,
      Password: "Password!233",
    })
    expect(okReset.status).toBe(200)

    const auth = await rpc(runtime, "InitiateAuth", {
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: clientId,
      AuthParameters: { USERNAME: "ada", PASSWORD: "Password!233" },
    })
    const accessToken = auth.body.AuthenticationResult.AccessToken as string

    await rpc(runtime, "UpdateUserAttributes", {
      AccessToken: accessToken,
      UserAttributes: [{ Name: "email", Value: "ada2@example.test" }],
    })
    const attr1 = (await adminGet(runtime, "/codes?username=ada")).body.attributeCode as string
    await rpc(runtime, "UpdateUserAttributes", {
      AccessToken: accessToken,
      UserAttributes: [{ Name: "email", Value: "ada3@example.test" }],
    })
    const attr2 = (await adminGet(runtime, "/codes?username=ada")).body.attributeCode as string
    expect(attr1).not.toBe(attr2)

    const staleVerify = await rpc(runtime, "VerifyUserAttribute", {
      AccessToken: accessToken,
      AttributeName: "email",
      Code: attr1,
    })
    expect(staleVerify.body.__type).toBe("CodeMismatchException")

    const okVerify = await rpc(runtime, "VerifyUserAttribute", {
      AccessToken: accessToken,
      AttributeName: "email",
      Code: attr2,
    })
    expect(okVerify.status).toBe(200)
  })

  test("sign-up code expires after more than 24 hours on the clock with ExpiredCodeException", async () => {
    const start = Date.parse("2030-01-01T00:00:00Z")
    const runtime = createRuntime({
      poolId,
      clientId,
      codes: "generated",
      seed: "seed-expiry",
      adminControls: { clock: { now: start, frozen: true } },
    })

    await rpc(runtime, "SignUp", {
      ClientId: clientId,
      Username: "late@example.test",
      Password: "Password!122",
      UserAttributes: [{ Name: "email", Value: "late@example.test" }],
    })
    const code = (await adminGet(runtime, "/codes?username=late%40example.test")).body
      .confirmationCode as string

    // Advance more than 24 hours.
    runtime.namespaceClock().advance(24 * 60 * 60 * 1000 + 1)

    const expired = await rpc(runtime, "ConfirmSignUp", {
      ClientId: clientId,
      Username: "late@example.test",
      ConfirmationCode: code,
    })
    expect(expired.status).toBe(400)
    expect(expired.body.__type).toBe("ExpiredCodeException")

    // Resending issues a fresh code that works at the current clock time.
    await rpc(runtime, "ResendConfirmationCode", {
      ClientId: clientId,
      Username: "late@example.test",
    })
    const freshCode = (await adminGet(runtime, "/codes?username=late%40example.test")).body
      .confirmationCode as string
    const confirmed = await rpc(runtime, "ConfirmSignUp", {
      ClientId: clientId,
      Username: "late@example.test",
      ConfirmationCode: freshCode,
    })
    expect(confirmed.status).toBe(200)
  })
})

describe("per-request hosted sign-in account selection (#1333)", () => {
  const callback = "http://localhost:8081/auth/callback"
  const clientA = "client-a"
  const clientB = "client-b"
  const verifier = "synthetic-verifier-0123456789-abcdefghijklmnopqrstuvwxyz"
  const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url")

  const setupHosted = () =>
    createRuntime({
      poolId,
      clientId: clientA,
      users: [
        {
          username: "alice",
          password: "Synthetic1",
          confirmed: true,
          attributes: [
            { Name: "email", Value: "alice@example.test" },
            { Name: "email_verified", Value: "true" },
          ],
        },
        {
          username: "bob",
          password: "Synthetic1",
          confirmed: true,
          attributes: [
            { Name: "email", Value: "bob@example.test" },
            { Name: "email_verified", Value: "true" },
          ],
        },
      ],
      appClients: [
        { clientId: clientA, callbackUrls: [callback] },
        { clientId: clientB, callbackUrls: [callback] },
      ],
    })

  const authorize = (runtime: ReturnType<typeof createRuntime>, params: Record<string, string>) =>
    runtime.fetch(
      new Request(
        `${origin}/oauth2/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: clientA,
          redirect_uri: callback,
          scope: "openid email profile",
          code_challenge: challenge,
          code_challenge_method: "S256",
          identity_provider: "COGNITO",
          ...params,
        })}`,
      ),
    )

  const exchangeUser = async (
    runtime: ReturnType<typeof createRuntime>,
    location: string,
    cid = clientA,
  ) => {
    const code = new URL(location).searchParams.get("code") as string
    const res = await runtime.fetch(
      new Request(`${origin}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: cid,
          code,
          redirect_uri: callback,
          code_verifier: verifier,
        }).toString(),
      }),
    )
    const body = (await res.json()) as { id_token: string }
    return decodeJwt(body.id_token)["cognito:username"] as string
  }

  test("picks scoped by state match regardless of arrival order and unmatched picks are not consumed", async () => {
    const runtime = setupHosted()
    expect(
      (await adminPost(runtime, "/hosted-ui/next-account", { username: "alice", state: "s1" }))
        .status,
    ).toBe(200)
    expect(
      (await adminPost(runtime, "/hosted-ui/next-account", { username: "bob", state: "s2" }))
        .status,
    ).toBe(200)

    // An unrelated state renders the picker and consumes neither s1 nor s2.
    const unmatched = await authorize(runtime, { state: "other" })
    expect(unmatched.status).toBe(200)

    // s2 arrives before s1; each receives its own user.
    const res2 = await authorize(runtime, { state: "s2" })
    expect(res2.status).toBe(302)
    expect(await exchangeUser(runtime, res2.headers.get("location") as string)).toBe("bob")

    const res1 = await authorize(runtime, { state: "s1" })
    expect(res1.status).toBe(302)
    expect(await exchangeUser(runtime, res1.headers.get("location") as string)).toBe("alice")

    // Both picks were consumed.
    expect((await authorize(runtime, { state: "s1" })).status).toBe(200)
    expect((await authorize(runtime, { state: "s2" })).status).toBe(200)
  })

  test("picks scoped by clientId match only that client", async () => {
    const runtime = setupHosted()
    await adminPost(runtime, "/hosted-ui/next-account", { username: "bob", clientId: clientB })

    // clientA does not consume clientB's pick.
    expect((await authorize(runtime, { client_id: clientA, state: "x" })).status).toBe(200)

    const resB = await authorize(runtime, { client_id: clientB, state: "y" })
    expect(resB.status).toBe(302)
    expect(await exchangeUser(runtime, resB.headers.get("location") as string, clientB)).toBe("bob")
  })

  test("login_hint preselects a matching pool user by username or email without consuming scoped picks", async () => {
    const runtime = setupHosted()
    await adminPost(runtime, "/hosted-ui/next-account", { username: "alice", state: "reserved" })

    const byEmail = await authorize(runtime, {
      state: "hint-email",
      login_hint: "bob@example.test",
    })
    expect(byEmail.status).toBe(302)
    expect(await exchangeUser(runtime, byEmail.headers.get("location") as string)).toBe("bob")

    // Unknown login_hint falls back to rendering the picker.
    const unknownHint = await authorize(runtime, {
      state: "hint-missing",
      login_hint: "nobody@example.test",
    })
    expect(unknownHint.status).toBe(200)

    // Reserved pick is still intact.
    const reserved = await authorize(runtime, { state: "reserved" })
    expect(reserved.status).toBe(302)
    expect(await exchangeUser(runtime, reserved.headers.get("location") as string)).toBe("alice")
  })

  test("unscoped next-account with only username still works as before", async () => {
    const runtime = setupHosted()
    const set = await adminPost(runtime, "/hosted-ui/next-account", { username: "alice" })
    expect(set.status).toBe(200)
    expect(set.body).toEqual({ username: "alice" })

    const res = await authorize(runtime, { state: "any-state" })
    expect(res.status).toBe(302)
    expect(await exchangeUser(runtime, res.headers.get("location") as string)).toBe("alice")
    expect((await authorize(runtime, { state: "any-state" })).status).toBe(200)
  })
})
