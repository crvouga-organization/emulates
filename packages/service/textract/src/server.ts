/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import { createRuntime, type TextractRuntime, type TextractRuntimeOptions } from "./runtime.js"
import { httpS3Reader } from "./s3-reader.js"
export const DEFAULT_PORT = 8818
export type TextractServerOptions = TextractRuntimeOptions & { port?: number; host?: string }
export const createServer = async (
  options: TextractServerOptions = {},
): Promise<Listening & { runtime: TextractRuntime }> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  return { ...(await listen(runtime, { port: port ?? 0, ...(host ? { host } : {}) })), runtime }
}
const text = (value: string | boolean | undefined) =>
  typeof value === "string" && value.length ? value : undefined
export const serveTarget: ServeTarget = {
  name: "textract",
  defaultPort: DEFAULT_PORT,
  options: {
    "s3-endpoint": {
      type: "string",
      value: "<url>",
      description:
        "Read S3Object documents from this S3 emulator over HTTP (env EMULATES_S3_ENDPOINT)",
    },
  },
  create: (values, common) => {
    const s3Endpoint = text(values["s3-endpoint"]) ?? text(process.env.EMULATES_S3_ENDPOINT)
    return createRuntime({
      ...(common.adminPrefix !== undefined ? { adminPrefix: common.adminPrefix } : {}),
      ...(common.adminKey !== undefined ? { adminKey: common.adminKey } : {}),
      ...(common.adminControls !== undefined ? { adminControls: common.adminControls } : {}),
      ...(common.seed !== undefined ? { seed: common.seed } : {}),
      ...(common.onLog ? { onLog: common.onLog } : {}),
      ...(s3Endpoint ? { readS3Object: httpS3Reader(s3Endpoint) } : {}),
    })
  },
  banner: () => [
    "Point TextractClient endpoint at this URL",
    "admin: seed block graphs and transition analysis jobs",
  ],
}
