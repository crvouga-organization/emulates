import { createRedactor, loadCredentials } from "@crvouga/emulates-credentials"
import { type JsonValue, listOperations } from "@crvouga/emulates-openapi"
import type { ParityOptions } from "@crvouga/emulates-parity"
import { DEFAULT_API_KEY, DEFAULT_VOICES, document, ElevenLabsAPI } from "./index.js"

export const elevenLabsCredentialFields = { ELEVENLABS_API_KEY: "ELEVENLABS_API_KEY" }

export async function elevenLabsParityOptions(
  env: Record<string, string | undefined>,
  includeUnsafe: boolean,
): Promise<ParityOptions> {
  const credentials = await loadCredentials(
    { provider: "elevenlabs", fields: elevenLabsCredentialFields },
    { env },
  )
  const baseUrl = (env.ELEVENLABS_API_URL || "https://api.elevenlabs.io").replace(/\/$/, "")
  const voice = env.ELEVENLABS_VOICE_ID || (DEFAULT_VOICES[0]?.voice_id as string)
  const MISSING_VOICE = "emulates-parity-missing-voice"
  const LINE = "emulates parity."

  // Requests no characters are billed for: the body fails validation, or the voice is unknown.
  const unbilled: JsonValue[] = [{}, { text: 5 }, { text: LINE, model_id: 7 }, { text: LINE }]
  // With a real voice: a conversion, and the rejections that need one to be reached.
  const billed: JsonValue[] = [
    { text: LINE },
    { text: "" },
    { text: LINE, model_id: "emulates-parity-missing-model" },
  ]

  const spec = structuredClone(document)
  for (const operation of listOperations(spec)) {
    if (operation.operationId !== "ConvertTextToSpeech") continue
    operation.operation.requestBody = {
      required: true,
      content: {
        "application/json": {
          schema: { enum: includeUnsafe ? [...unbilled, ...billed] : unbilled },
        },
      },
    }
    // With the voice pinned to one that does not exist, the operation has no side effect.
    if (!includeUnsafe) {
      operation.operation["x-emulates"] = {
        supported: true,
        parity: { enabled: true, safe: true },
      }
    }
    for (const parameter of operation.operation.parameters ?? []) {
      if (!("schema" in parameter)) continue
      if (parameter.name === "voice_id") {
        parameter.schema = {
          type: "string",
          enum: includeUnsafe ? [voice, MISSING_VOICE] : [MISSING_VOICE],
        }
      }
      if (parameter.name === "output_format") {
        parameter.schema = { type: "string", enum: ["mp3_44100_128", "pcm_44100", "emulates"] }
      }
    }
  }

  return {
    provider: "elevenlabs",
    spec,
    env,
    includeUnsafe,
    only: ["ConvertTextToSpeech"],
    invalidProbability: 0,
    ...(env.FC_NUM_RUNS ? {} : { numRuns: 3 }),
    ...(env.EMULATES_MAX_COMMANDS ? {} : { maxCommands: 6 }),
    real: {
      baseUrl,
      allowedHosts: [new URL(baseUrl).host],
      headers: () => ({ "xi-api-key": credentials.values.ELEVENLABS_API_KEY }),
      minIntervalMs: 500,
    },
    mock: {
      create: () => new ElevenLabsAPI({ voices: [{ voice_id: voice }] }),
      headers: () => ({ "xi-api-key": DEFAULT_API_KEY }),
    },
    redact: createRedactor([...credentials.secrets, DEFAULT_API_KEY]),
  }
}
