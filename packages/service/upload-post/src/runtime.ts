import {
  createRuntime as createServiceRuntime,
  type RuntimeOptions,
  type ServiceRuntime,
} from "@crvouga/emulates-service"
import { type Caller, credential, UploadPostAPI } from "./api.js"
import { document } from "./generated/openapi.js"

export type UploadPostRuntime = ServiceRuntime<UploadPostAPI>
export type UploadPostRuntimeOptions = Pick<
  RuntimeOptions<UploadPostAPI>,
  "sqlite" | "clock" | "seed" | "adminPrefix" | "adminKey" | "adminControls" | "onLog"
> & { callers?: readonly Caller[] }
export const createRuntime = ({
  callers,
  ...options
}: UploadPostRuntimeOptions = {}): UploadPostRuntime =>
  createServiceRuntime({
    ...options,
    name: "upload-post",
    document,
    credential,
    state: [{ name: "jobs" }],
    presets: {
      rate_limit: {
        description: "Rate limit one video submission",
        rules: [
          { operationId: "ScheduleVideo", status: 429, count: 1, headers: { "retry-after": "1" } },
        ],
      },
      lost_response: {
        description: "Cut off one scheduling confirmation after acceptance",
        rules: [{ operationId: "ScheduleVideo", truncate: 1, count: 1 }],
      },
    },
    create: ({ sqlite, namespace, clock }) =>
      new UploadPostAPI({ sqlite, namespace, now: clock.now, ...(callers ? { callers } : {}) }),
  })
