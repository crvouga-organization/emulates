import {
  jsonRes,
  type RuntimeOptions,
  type ServiceRuntime,
  createRuntime as serviceRuntime,
} from "@crvouga/mockingbird-service"
import { document, GOOGLE_NAMESPACE, GoogleAPI, type GoogleAPIOptions } from "./index.js"
export type GoogleRuntimeOptions = Pick<
  RuntimeOptions<GoogleAPI>,
  | "sqlite"
  | "clock"
  | "seed"
  | "adminPrefix"
  | "adminKey"
  | "adminControls"
  | "onLog"
  | "journalSize"
  | "maxCheckpoints"
> &
  Pick<GoogleAPIOptions, "fixtures" | "baseUrl" | "tokens">
export type GoogleRuntime = ServiceRuntime<GoogleAPI>
export function createRuntime(options: GoogleRuntimeOptions = {}): GoogleRuntime {
  return serviceRuntime({
    ...options,
    name: GOOGLE_NAMESPACE,
    document,
    admin: (runtime) => ({
      "POST /google/session": ({ body, namespace }) => {
        if (
          !body ||
          typeof body !== "object" ||
          !("email" in body) ||
          typeof body.email !== "string" ||
          !body.email ||
          !("auth_time" in body)
        )
          return jsonRes(400, {
            code: "mockingbird_control_invalid",
            message: "Expected email and auth_time",
          })
        const { store } = runtime.instance(namespace)
        const authTime = body.auth_time === "now" ? Math.floor(store.now() / 1000) : body.auth_time
        if (authTime !== null && (typeof authTime !== "number" || !Number.isSafeInteger(authTime)))
          return jsonRes(400, {
            code: "mockingbird_control_invalid",
            message: "Expected integer epoch seconds, now or null",
          })
        store.meta.insert(`google.oauth.session:${body.email}`, { authTime })
        runtime.checkpoint(namespace)
        return jsonRes(200, { simulated: true, auth_time: authTime })
      },
    }),
    create: ({ sqlite, namespace, publicNamespace, adminPrefix, clock, rng }) =>
      new GoogleAPI({
        sqlite,
        namespace,
        publicNamespace,
        adminPrefix,
        now: clock.now,
        random: rng.next,
        ...(options.fixtures ? { fixtures: options.fixtures } : {}),
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.tokens ? { tokens: options.tokens } : {}),
      }),
  })
}
