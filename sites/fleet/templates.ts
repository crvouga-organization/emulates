// Only reviewed, public SQL belongs here. Publish new IDs instead of replacing
// a released template. User queries and migrations never enter this generator.
import { gzipSync } from "node:zlib"
import { Database } from "@crvouga/mockingbird-service-postgres"

const extensions = ["CREATE EXTENSION pgcrypto", 'CREATE EXTENSION "uuid-ossp"']
const schema = [...extensions, "CREATE TABLE notes(id serial primary key, body text not null)"]
const templates = {
  empty: [],
  extensions,
  notes: schema,
  demo: [...schema, "INSERT INTO notes(body) VALUES ('First note')"],
}
const output: Record<string, string> = {}
for (const [name, sql] of Object.entries(templates)) {
  const database = new Database()
  for (const statement of sql) database.query(statement)
  output[name] = gzipSync(database.snapshot().encode(), { level: 9 }).toString("base64")
  database.close()
}
await Bun.write(
  new URL("./src/templates-v1.json", import.meta.url),
  `${JSON.stringify(output, null, 2)}\n`,
)
