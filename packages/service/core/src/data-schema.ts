import { assertSnapshotDocument, ControlError, type SnapshotDocument } from "./controls.js"

// Step i upgrades v(i+1) to v(i+2). Historical snapshots without a tag are
// already v1. The format and package release are independent of this lineage.
type Step = (document: Readonly<SnapshotDocument>) => SnapshotDocument
type Schema = { current: number; steps: readonly Step[] }
const baseline: Schema = { current: 1, steps: [] }
// Hosted sign-in names share the OAuth runtime's schema lineage so bumps stay in lockstep.
const oauthSchema: Schema = baseline
const serviceSchemas: Readonly<Record<string, Schema>> = {
  airtable: baseline,
  "expo-push": baseline,
  github: baseline,
  oauth: oauthSchema,
  "oauth-google": oauthSchema,
  "oauth-oidc": oauthSchema,
  resend: baseline,
  s3: baseline,
  slack: baseline,
  stripe: baseline,
  tmdb: baseline,
  turnstile: baseline,
  twilio: baseline,
  youtube: baseline,
}
const registered = (name: string) =>
  Object.hasOwn(serviceSchemas, name) ? serviceSchemas[name] : undefined
/** Hosted admission requires an explicit schema, even for an unmodified v1 service. */
export const registeredSchemaVersion = (name: string) => registered(name)?.current
export const dataSchema = (name: string): Schema => registered(name) ?? baseline

/** Run upgrades only when opening a document. Never mutate the source, even on failure. */
export function upgradeSnapshot(
  name: string,
  input: unknown,
  schema = dataSchema(name),
): SnapshotDocument {
  let doc = assertSnapshotDocument(input)
  if (doc.service !== undefined && doc.service !== name)
    throw new ControlError(`snapshot was taken from ${doc.service}, not ${name}`)
  let version = doc.schemaVersion === undefined ? 1 : doc.schemaVersion
  if (
    !Number.isSafeInteger(version) ||
    version < 1 ||
    version > schema.current ||
    schema.steps.length !== schema.current - 1
  )
    throw new ControlError("Unsupported service data schema")
  if (version < schema.current) doc = structuredClone(doc)
  while (version < schema.current) {
    const step = schema.steps[version - 1]
    if (!step) throw new ControlError("Missing service data migration")
    const next = assertSnapshotDocument(step({ ...doc, schemaVersion: version }))
    if (next.service !== doc.service) throw new ControlError("Migration changed service identity")
    doc = { ...next, schemaVersion: ++version }
  }
  return doc.schemaVersion === version ? doc : { ...doc, schemaVersion: version }
}
