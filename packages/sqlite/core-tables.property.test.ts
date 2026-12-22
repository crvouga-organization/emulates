/**
 * The copy `coreTables` keeps in memory must never show. Whatever a script writes, through the
 * tables or around them, in transactions or not, a client that reports its revision must read what
 * the same script leaves in a client that does not, which asks the database every time.
 *
 * Replay a failure with the seed fast-check prints: `FC_SEED=<seed> bun test core-tables`.
 */
import { describe, expect, test } from "bun:test"
import { Database } from "@crvouga/emulates-service-sqlite"
import { fcParameters } from "@crvouga/emulates-testing"
import fc from "fast-check"
import {
  type CoreTables,
  coreTables,
  migrateCore,
  type NamespaceRows,
  type RecordIndex,
  type RecordRow,
  recordCount,
  type SqliteClient,
  StoredRow,
} from "./src/index.js"

const params = fcParameters(process.env)

type Place = { namespace: string; collection: string; id: string }
type Step =
  | (Place & { kind: "insert" | "update"; value: number })
  | (Place & { kind: "put"; seq: number; value: number })
  | (Place & { kind: "delete" | "read" })
  | { kind: "list"; namespace: string; collection: string; newestFirst: boolean }
  | { kind: "indexed"; namespace: string; collection: string }
  | { kind: "count" | "sequences" | "clear" | "capture"; namespace: string }
  | { kind: "sequence"; namespace: string; name: string; value: number | undefined }
  | (Place & { kind: "around"; sql: keyof typeof AROUND })
  | { kind: "restore"; namespace: string; at: number; as: "itself" | "copy" | "damaged" }
  | { kind: "transaction"; through: "tables" | "client"; steps: Step[]; fails: boolean }
  | { kind: "savepoint"; steps: Step[]; fails: boolean }

/** Writes that do not go through the tables. */
const AROUND = {
  insert:
    'INSERT OR REPLACE INTO emulates_records (namespace, collection, id, seq, value) VALUES (?, ?, ?, 77, \'{"seq":77,"value":0}\')',
  update:
    "UPDATE emulates_records SET seq = seq + 10 WHERE namespace = ? AND collection = ? AND id <> ?",
  delete: "DELETE FROM emulates_records WHERE namespace = ? AND collection = ? AND id = ?",
  sequence:
    "INSERT OR REPLACE INTO emulates_sequences (namespace, name, kind, value) VALUES (?, ?, 'id', length(?) + 40)",
  other:
    "INSERT INTO emulates_records (namespace, collection, id, seq, value) SELECT 'elsewhere', ?, ? || ?, 1, '{}' WHERE NOT EXISTS (SELECT 1 FROM emulates_records WHERE namespace = 'elsewhere')",
} as const

const namespace = fc.constantFrom("svc", "svc:a")
const collection = fc.constantFrom("a", "b")
const place = { namespace, collection, id: fc.constantFrom("1", "2", "3", "4", "5") }
// Few values, so writing back what was there, and equal sequence numbers, happen often.
const value = fc.nat({ max: 2 })
const is = <K extends string>(kind: K) => fc.constant(kind)

const single: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: is("insert"), ...place, value }) },
  { weight: 3, arbitrary: fc.record({ kind: is("update"), ...place, value }) },
  { weight: 3, arbitrary: fc.record({ kind: is("delete"), ...place }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: is("put"), ...place, seq: fc.integer({ min: 1, max: 9 }), value }),
  },
  { weight: 2, arbitrary: fc.record({ kind: is("read"), ...place }) },
  {
    weight: 3,
    arbitrary: fc.record({ kind: is("list"), namespace, collection, newestFirst: fc.boolean() }),
  },
  { weight: 3, arbitrary: fc.record({ kind: is("indexed"), namespace, collection }) },
  { weight: 1, arbitrary: fc.record({ kind: is("count"), namespace }) },
  { weight: 1, arbitrary: fc.record({ kind: is("sequences"), namespace }) },
  { weight: 1, arbitrary: fc.record({ kind: is("clear"), namespace }) },
  { weight: 3, arbitrary: fc.record({ kind: is("capture"), namespace }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: is("sequence"),
      namespace,
      name: fc.constantFrom("a", "b", "cus_"),
      value: fc.option(fc.nat({ max: 9 }), { nil: undefined }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: is("around"),
      ...place,
      sql: fc.constantFrom(...(Object.keys(AROUND) as (keyof typeof AROUND)[])),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: is("restore"),
      namespace,
      at: fc.nat({ max: 9 }),
      as: fc.constantFrom("itself", "itself", "copy", "damaged"),
    }),
  },
)

const { steps } = fc.letrec<{ steps: Step[]; step: Step }>((tie) => ({
  steps: fc.array(tie("step"), { maxLength: 24 }),
  step: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    { weight: 8, arbitrary: single },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: is("transaction"),
        through: fc.constantFrom("tables", "client"),
        steps: tie("steps"),
        fails: fc.boolean(),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ kind: is("savepoint"), steps: tie("steps"), fails: fc.boolean() }),
    },
  ),
}))

/** Rows with equal sequence numbers have no order, so put them in one here. */
const inOrder = (rows: readonly RecordRow[]): RecordRow[] =>
  rows
    .map((row) => ({ ...row }))
    .sort(
      (a, b) =>
        a.collection.localeCompare(b.collection) || a.seq - b.seq || a.id.localeCompare(b.id),
    )
const plain = ({ records, sequences }: NamespaceRows) => ({
  records: inOrder(records),
  sequences: sequences.map((row) => ({ ...row })),
})

/** What the database itself says. */
const stored = (client: SqliteClient, name: string): NamespaceRows => ({
  namespace: name,
  records: client
    .prepare("SELECT collection, id, seq, value FROM emulates_records WHERE namespace = ?")
    .all<RecordRow>(name),
  sequences: client
    .prepare(
      "SELECT name, kind, value FROM emulates_sequences WHERE namespace = ? ORDER BY name, kind",
    )
    .all(name),
})

type Side = {
  client: SqliteClient
  tables: CoreTables
  taken: { snapshot: NamespaceRows; held: NamespaceRows }[]
  indexes: Map<string, RecordIndex<{ held?: number }, number>>
}

/** Leaves out the records that hold 1, and puts the most first. */
const mostFirst = {
  key: (value: { held?: number }) => (value?.held === 1 ? undefined : value?.held),
  order: (left: number, right: number) => right - left,
}
/** An index's records. Those with one key and one number have no order, so put them in one here. */
const listed = (index: RecordIndex<{ held?: number }, number>) => {
  const seen = index.all().map(({ id, seq, key, value }) => ({ id, seq, key, value }))
  for (const [at, next] of seen.slice(1).entries()) {
    const last = seen[at] as (typeof seen)[number]
    expect(last.key > next.key || (last.key === next.key && last.seq <= next.seq)).toBe(true)
  }
  return seen.sort((a, b) => b.key - a.key || a.seq - b.seq || a.id.localeCompare(b.id))
}

const side = (follows: boolean): Side => {
  const db = new Database()
  const client: SqliteClient = follows
    ? db
    : {
        exec: (sql) => db.exec(sql),
        prepare: (sql) => db.prepare(sql) as ReturnType<SqliteClient["prepare"]>,
        transaction: (run) => db.transaction(run),
      }
  migrateCore(client)
  const tables = coreTables(client)
  expect(tables.follows).toBe(follows)
  return { client, tables, taken: [], indexes: new Map() }
}

/** A document someone wrote or changed by hand: two records share a number, or an id. */
const damaged = ({ namespace: name, records, sequences }: NamespaceRows): NamespaceRows => {
  const first = records[0]
  if (!first) return { namespace: name, records: [], sequences: [...sequences] }
  return {
    namespace: name,
    records: [...records, records.length % 2 ? { ...first, id: "again" } : first],
    sequences: [...sequences],
  }
}

const rolledBack = new Error("rolled back")

const perform = (on: Side, step: Step): unknown => {
  const { client, tables, taken } = on
  const row = (at: Place, seq: number, held: number): RecordRow => ({
    collection: at.collection,
    id: at.id,
    seq,
    value: JSON.stringify({ seq, value: { held } }),
  })
  const all = (each: Step[], fails: boolean) => {
    for (const one of each) perform(on, one)
    if (fails) throw rolledBack
  }
  switch (step.kind) {
    case "insert": {
      const seq = (tables.sequence(step.namespace, step.collection, "collection") ?? 0) + 1
      tables.putSequence(step.namespace, step.collection, "collection", seq)
      return tables.putRecord(step.namespace, row(step, seq, step.value))
    }
    case "update": {
      const held = tables.record(step.namespace, step.collection, step.id)
      if (held) tables.putRecord(step.namespace, row(step, held.seq, step.value), true)
      return held
    }
    case "put":
      return tables.putRecord(step.namespace, row(step, step.seq, step.value))
    case "delete":
      return tables.deleteRecord(step.namespace, step.collection, step.id)
    case "read":
      return tables.record(step.namespace, step.collection, step.id)
    case "list": {
      const rows = tables.rows(step.namespace, step.collection)
      const seen: RecordRow[] = []
      rows?.each(step.newestFirst, (each) => {
        seen.push(each.row)
        return undefined
      })
      if (rows && step.newestFirst) seen.reverse()
      return rows ? seen : inOrder(tables.query(step.namespace, step.collection))
    }
    case "indexed": {
      const name = `${step.namespace} ${step.collection}`
      const index = on.indexes.get(name) ?? tables.index(step.namespace, step.collection, mostFirst)
      on.indexes.set(name, index)
      const found = listed(index)
      expect(found).toEqual(listed(tables.index(step.namespace, step.collection, mostFirst)))
      expect(found.map(({ id }) => id).sort()).toEqual(
        stored(client, step.namespace)
          .records.filter((row) => row.collection === step.collection)
          .filter((row) => mostFirst.key(JSON.parse(row.value).value) !== undefined)
          .map((row) => row.id)
          .sort(),
      )
      return found
    }
    case "count":
      return [
        tables.count(step.namespace),
        tables.count(step.namespace, "a"),
        tables.count(step.namespace, "b"),
      ]
    case "sequences":
      return ["a", "b", "cus_"].flatMap((name) => [
        tables.sequence(step.namespace, name, "collection"),
        tables.sequence(step.namespace, name, "id"),
      ])
    case "sequence":
      if (step.value === undefined) tables.deleteSequence(step.namespace, step.name, "id")
      else tables.putSequence(step.namespace, step.name, "id", step.value)
      return
    case "clear":
      return tables.clear(step.namespace)
    case "around":
      client.prepare(AROUND[step.sql]).run(step.namespace, step.collection, step.id)
      return
    case "capture": {
      const snapshot = tables.capture(step.namespace)
      expect(tables.capture(step.namespace)).toBe(snapshot)
      // Its rows are not looked at until the end, when later writes must not have reached them.
      taken.push({ snapshot, held: stored(client, step.namespace) })
      return
    }
    case "restore": {
      const from = taken[step.at % Math.max(1, taken.length)]?.snapshot
      if (!from) return
      const { as } = step
      tables.restore(
        step.namespace,
        as === "itself" ? from : as === "copy" ? structuredClone(from) : damaged(from),
      )
      return
    }
    case "transaction":
      try {
        const through = step.through === "tables" ? tables : client
        through.transaction(() => all(step.steps, step.fails))
      } catch (error) {
        if (error !== rolledBack) throw error
      }
      return
    case "savepoint":
      client.exec("SAVEPOINT here")
      try {
        all(step.steps, step.fails)
      } catch (error) {
        client.exec("ROLLBACK TO here")
        if (error !== rolledBack) throw error
      } finally {
        client.exec("RELEASE here")
      }
      return
  }
}

describe("coreTables", () => {
  test(
    "reads the same with a copy in memory as without one",
    () => {
      fc.assert(
        fc.property(steps, (script) => {
          const followed = side(true)
          const asked = side(false)
          for (const step of script) {
            const [first, second] = [followed, asked].map((each): unknown => {
              try {
                return perform(each, step)
              } catch (error) {
                expect(error).toBeInstanceOf(Error)
                return "refused"
              }
            })
            expect(first).toEqual(second)
          }
          for (const name of ["svc", "svc:a", "elsewhere"]) {
            const truth = plain(stored(followed.client, name))
            expect(truth).toEqual(plain(stored(asked.client, name)))
            for (const { tables } of [followed, asked]) {
              const now = tables.capture(name)
              expect(recordCount(now)).toBe(truth.records.length)
              expect(plain(now)).toEqual(truth)
            }
          }
          for (const { taken } of [followed, asked])
            for (const { snapshot, held } of taken) {
              expect(recordCount(snapshot)).toBe(held.records.length)
              expect(plain(snapshot)).toEqual(plain(held))
            }
        }),
        { ...params, numRuns: Math.max(400, params.numRuns ?? 0) },
      )
    },
    { timeout: 60_000 },
  )

  test("a large collection keeps its order through writes anywhere in it", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 600 }),
        fc.array(fc.tuple(fc.constantFrom("drop", "move", "set", "take"), fc.nat()), {
          minLength: 1,
          maxLength: 200,
        }),
        (size, writes) => {
          const { client, tables, taken } = side(true)
          // Even numbers, so a record can move to any gap between two others.
          for (let n = 1; n <= size; n++)
            tables.putRecord("svc", { collection: "a", id: `${n}`, seq: n * 2, value: `${n}` })
          let free = size * 2 + 1
          for (const [write, at] of writes) {
            free += 2
            const id = `${(at % size) + 1}`
            const held = tables.record("svc", "a", id)
            const seq = write === "move" ? ((at * 7) % (size + 1)) * 2 + 1 : free
            if (write === "take")
              taken.push({ snapshot: tables.capture("svc"), held: stored(client, "svc") })
            else if (write === "drop") tables.deleteRecord("svc", "a", id)
            else if (write === "set" && held)
              tables.putRecord("svc", { ...held, value: `${at}` }, true)
            else if (!tables.capture("svc").records.some((row) => row.seq === seq))
              tables.putRecord("svc", { collection: "a", id, seq, value: `${at}` })
          }
          expect(tables.rows("svc", "a")).toBeDefined()
          taken.push({ snapshot: tables.capture("svc"), held: stored(client, "svc") })
          for (const { snapshot, held } of taken) expect(plain(snapshot)).toEqual(plain(held))
          const first = taken[0]
          if (first) tables.restore("svc", first.snapshot)
          expect(plain(stored(client, "svc"))).toEqual(plain(first?.held as NamespaceRows))
        },
      ),
      { ...params, numRuns: Math.min(60, params.numRuns ?? 60) },
    )
  }, 60_000)

  test("a collection that shrinks to nothing loses no other record on the way", () => {
    fc.assert(
      fc.property(
        fc.shuffledSubarray(
          Array.from({ length: 400 }, (_, n) => `${n + 1}`),
          { minLength: 380 },
        ),
        (gone) => {
          const { client, tables, taken } = side(true)
          for (let n = 1; n <= 400; n++)
            tables.putRecord("svc", { collection: "a", id: `${n}`, seq: n, value: `${n}` })
          for (const [n, id] of gone.entries()) {
            if (n % 50 === 0)
              taken.push({ snapshot: tables.capture("svc"), held: stored(client, "svc") })
            tables.deleteRecord("svc", "a", id)
          }
          taken.push({ snapshot: tables.capture("svc"), held: stored(client, "svc") })
          for (const { snapshot, held } of taken) expect(plain(snapshot)).toEqual(plain(held))
        },
      ),
      { ...params, numRuns: Math.min(10, params.numRuns ?? 10) },
    )
  }, 60_000)

  test("an index keeps up with writes anywhere in a large collection", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 600 }),
        fc.array(
          fc.record({
            // How many writes come before the next look, so both few and many changes are met.
            writes: fc.array(fc.tuple(fc.nat({ max: 700 }), fc.nat({ max: 30 })), {
              maxLength: 60,
            }),
            wanted: fc.nat({ max: 30 }),
          }),
          { maxLength: 12 },
        ),
        (size, rounds) => {
          const { tables } = side(true)
          const put = (id: number, held: number, seq: number) =>
            tables.putRecord("svc", {
              collection: "a",
              id: `${id}`,
              seq,
              value: JSON.stringify({ seq, value: { held } }),
            })
          let seq = 0
          for (let id = 0; id < size; id++) put(id, (id * 7) % 31, ++seq)
          const index = tables.index<{ held: number }, number>("svc", "a", {
            key: ({ held }) => (held === 30 ? undefined : held),
            order: (left, right) => left - right,
          })
          for (const { writes, wanted } of rounds) {
            const before = index.all()
            const [copy, ids] = [before.slice(), before.map(({ id }) => id)]
            for (const [id, held] of writes)
              if (held === 0) tables.deleteRecord("svc", "a", `${id}`)
              else put(id, held, ++seq)
            const expected = tables
              .query("svc", "a")
              .map(({ id, value }) => ({ id, ...(JSON.parse(value) as { seq: number }) }))
              .map((row) => ({ ...row, held: (row as { value?: { held: number } }).value?.held }))
              .filter(({ held }) => held !== 30)
              .sort((a, b) => (a.held as number) - (b.held as number) || a.seq - b.seq)
            expect(index.all().map(({ id }) => id)).toEqual(expected.map(({ id }) => id))
            expect(index.matching((held) => held - wanted).map(({ id }) => id)).toEqual(
              expected.filter(({ held }) => held === wanted).map(({ id }) => id),
            )
            // What a caller holds is a list of its own.
            expect(before).toEqual(copy)
            expect(before.map(({ id }) => id)).toEqual(ids)
          }
        },
      ),
      { ...params, numRuns: Math.min(60, params.numRuns ?? 60) },
    )
  }, 60_000)

  test("an index whose key throws, or has no order, is right again afterwards", () => {
    const { tables } = side(true)
    const put = (id: string, held: number) =>
      tables.putRecord("svc", {
        collection: "a",
        id,
        seq: Number(id),
        value: JSON.stringify({ seq: Number(id), value: { held } }),
      })
    for (let id = 1; id <= 40; id++) put(`${id}`, id % 9)
    let refuse = false
    const index = tables.index<{ held: number }, number>("svc", "a", {
      key: ({ held }) => {
        if (refuse && held === 100) throw new Error("no such key")
        return held === 50 ? Number.NaN : held
      },
      order: (left, right) => left - right,
    })
    const ids = () => index.all().map(({ id }) => id)
    const first = ids()
    refuse = true
    put("3", 100)
    tables.deleteRecord("svc", "a", "4")
    expect(ids).toThrow("no such key")
    expect(ids).toThrow("no such key")
    put("3", 3)
    put("4", 4)
    expect(ids()).toEqual(first)
    // NaN compares equal to everything: it may stand anywhere, and has to go when its record does.
    for (const id of ["5", "17", "31"]) {
      put(id, 50)
      expect(ids().sort()).toEqual([...first].sort())
    }
    for (const id of ["5", "17", "31"]) put(id, Number(id) % 9)
    expect(ids()).toEqual(first)
  })

  test("a capture and a restore cost what changed, not what is stored", () => {
    const cost = (held: number) => {
      const db = new Database()
      let read = 0
      let written = 0
      const client: SqliteClient = {
        get revision() {
          return db.revision
        },
        get inTransaction() {
          return db.inTransaction
        },
        exec: (sql) => db.exec(sql),
        transaction: (run) => db.transaction(run),
        prepare: (sql) => {
          const statement = db.prepare(sql)
          return {
            run: (...values) => {
              written++
              return statement.run(...values)
            },
            get: (...values) => {
              read++
              return statement.get(...values) as never
            },
            all: (...values) => {
              const rows = statement.all(...values)
              read += rows.length
              return rows as never
            },
          }
        },
      }
      migrateCore(client)
      const tables = coreTables(client)
      const put = (id: number, value: string) =>
        tables.putRecord("svc", { collection: "a", id: `${id}`, seq: id, value })
      for (let id = 1; id <= held; id++) put(id, "{}")
      const before = tables.capture("svc")
      read = 0
      written = 0
      put(held + 1, "{}")
      put(3, '{"changed":true}')
      tables.deleteRecord("svc", "a", "5")
      tables.capture("svc")
      tables.restore("svc", before)
      expect(tables.capture("svc")).toBe(before)
      expect(plain(before)).toEqual(plain(stored(db, "svc")))
      return { read, written }
    }
    // Three writes, and three more to undo them.
    expect(cost(10)).toEqual({ read: 0, written: 6 })
    expect(cost(3_000)).toEqual({ read: 0, written: 6 })
  })

  test("rolling back more writes than it keeps steps for still reads what is stored", () => {
    const { client, tables } = side(true)
    const put = (n: number) =>
      tables.putRecord("svc", { collection: "a", id: `${n}`, seq: n, value: "{}" })
    put(0)
    expect(tables.count("svc")).toBe(1)
    expect(() =>
      client.transaction(() => {
        for (let n = 1; n <= 2_500; n++) put(n)
        expect(tables.count("svc")).toBe(2_501)
        throw rolledBack
      }),
    ).toThrow(rolledBack)
    expect(tables.count("svc")).toBe(1)
    expect(tables.record("svc", "a", "2500")).toBeUndefined()
  })

  test("an id that is not text reads as the text the database makes of it", () => {
    const { tables } = side(true)
    expect(tables.rows("svc", "a")?.size).toBe(0)
    tables.putRecord("svc", { collection: "a", id: 7 as never, seq: 1, value: "{}" })
    expect(tables.record("svc", "a", "7")?.id).toBe("7")
    expect(tables.record("svc", "a", 7 as never)?.id).toBe("7")
    expect(tables.rows("svc", "a")?.size).toBe(1)
    expect(tables.deleteRecord("svc", "a", 7 as never)).toBe(true)
    expect(tables.record("svc", "a", "7")).toBeUndefined()
  })
})

describe("StoredRow", () => {
  const json = fc.oneof(
    fc.jsonValue({ maxDepth: 5 }),
    fc.dictionary(
      fc.constantFrom("__proto__", "constructor", "0", "a", "toString"),
      fc.jsonValue(),
    ),
  )
  const rowOf = (text: string) =>
    new StoredRow({ collection: "a", id: "1", seq: 1, value: `{"seq":1,"value":${text}}` })

  test("gives every reader what parsing the text gives", () => {
    fc.assert(
      fc.property(json, (value) => {
        const text = JSON.stringify(value)
        const row = rowOf(text)
        const expected = JSON.stringify({ seq: 1, value: JSON.parse(text) })
        for (const read of [row.read(), row.read(), row.view(), row.read(), row.view()])
          expect(JSON.stringify(read)).toBe(expected)
        expect(row.read() as unknown).toEqual(JSON.parse(expected))
      }),
      params,
    )
  })

  test("a reader's own document shares nothing, and the shared one cannot be changed", () => {
    const row = rowOf('{"list":[{"n":1}],"deep":{"er":{"n":1}}}')
    type Doc = { seq: number; value: { list: { n: number }[]; deep: { er: { n: number } } } }
    for (let round = 0; round < 4; round++) {
      const own = row.read() as Doc
      expect(own.value).toEqual({ list: [{ n: 1 }], deep: { er: { n: 1 } } })
      for (const each of own.value.list) each.n = 2
      own.value.list.push({ n: 3 })
      own.value.deep.er.n = 9
    }
    const shared = row.view() as Doc
    expect(row.view()).toBe(shared)
    expect(shared.value).toEqual({ list: [{ n: 1 }], deep: { er: { n: 1 } } })
    expect(() => shared.value.list.push({ n: 3 })).toThrow(TypeError)
    expect(() => {
      shared.value.deep.er.n = 9
    }).toThrow(TypeError)
    expect((row.read() as Doc).value.deep.er.n).toBe(1)
  })

  test("nesting deeper than the stack allows is still read", () => {
    const depth = 3_000
    const row = rowOf(`${"[".repeat(depth)}1${"]".repeat(depth)}`)
    for (const read of [row.read(), row.view(), row.read()]) {
      let at = (read as { value: unknown }).value
      let levels = 0
      while (Array.isArray(at)) {
        at = at[0]
        levels++
      }
      expect(levels).toBe(depth)
    }
  })
})
