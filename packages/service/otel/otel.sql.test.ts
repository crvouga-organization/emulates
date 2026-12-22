import { describe, expect, test } from "bun:test"
import { execute, parseSql, type Row, referencedColumns, SqlError } from "./src/index.js"

const rows: Row[] = [
  {
    _timestamp: Date.parse("2026-09-20T10:00:00Z") * 1000,
    event: "pg_pool_stats",
    service_name: "backend",
    waiting: 0,
  },
  {
    _timestamp: Date.parse("2026-09-20T11:00:00Z") * 1000,
    event: "pg_pool_saturated",
    service_name: "backend",
    waiting: 7,
  },
  {
    _timestamp: Date.parse("2026-09-20T12:00:00Z") * 1000,
    event: "pg_pool_error",
    service_name: "emr",
    waiting: 3,
    error: "ECONNRESET",
  },
]

const run = (sql: string) => execute(parseSql(sql), rows)

describe("the O2 SQL subset", () => {
  test("BETWEEN ISO strings on _timestamp (the incident runbook query), IN, ORDER BY ASC", () => {
    expect(
      run(`SELECT _timestamp, event FROM "default"
        WHERE service_name = 'backend'
          AND _timestamp BETWEEN '2026-09-20T09:30:00Z' AND '2026-09-20T11:30:00Z'
          AND event IN ('pg_pool_stats', 'pg_pool_saturated', 'pg_pool_error')
        ORDER BY _timestamp`).map((r) => r.event),
    ).toEqual(["pg_pool_stats", "pg_pool_saturated"])
  })

  test("NOT IN, LIKE, ILIKE, <>, comparisons and match_all", () => {
    expect(run(`SELECT event FROM "default" WHERE service_name NOT IN ('emr')`)).toHaveLength(2)
    expect(run(`SELECT event FROM "default" WHERE event LIKE 'pg_pool_s%'`)).toHaveLength(2)
    expect(run(`SELECT event FROM "default" WHERE event ILIKE 'PG_POOL_ERR%'`)).toHaveLength(1)
    expect(run(`SELECT event FROM "default" WHERE service_name <> 'backend'`)).toHaveLength(1)
    expect(run(`SELECT event FROM "default" WHERE waiting >= 3`).map((r) => r.event)).toEqual([
      "pg_pool_error",
      "pg_pool_saturated",
    ])
    expect(run(`SELECT event FROM "default" WHERE match_all('econnreset')`)).toHaveLength(1)
    expect(run(`SELECT event FROM "default" WHERE error IS NULL`)).toHaveLength(2)
  })

  test("GROUP BY with aggregates, HAVING and ORDER BY an alias", () => {
    expect(
      run(`SELECT service_name, count(*) AS n, max(waiting) AS worst, avg(waiting) AS mean
        FROM "default" GROUP BY service_name HAVING n > 1 ORDER BY n DESC`),
    ).toEqual([{ service_name: "backend", n: 2, worst: 7, mean: 3.5 }])
    expect(run(`SELECT COUNT(DISTINCT service_name) AS services FROM "default"`)).toEqual([
      { services: 2 },
    ])
  })

  test("ORDER BY an aggregate or an expression of the group, whether or not it is selected", () => {
    const events = ["c", "a", "b", "b", "a", "b"].map((event, at) => ({ _timestamp: at, event }))
    const answer = (sql: string) => execute(parseSql(sql), events).map((row) => row.event)
    const groups = `SELECT event FROM "default" GROUP BY event ORDER BY`
    expect(answer(`${groups} count(*) DESC`)).toEqual(["b", "a", "c"])
    expect(answer(`${groups} max(_timestamp)`)).toEqual(["c", "a", "b"])
    expect(answer(`${groups} upper(event)`)).toEqual(["a", "b", "c"])
    expect(
      execute(
        parseSql(`SELECT count(*) AS n FROM "default" GROUP BY event ORDER BY event DESC`),
        events,
      ),
    ).toEqual([{ n: 1 }, { n: 3 }, { n: 2 }])
  })

  test("SELECT DISTINCT answers every different row once, and LIMIT counts those", () => {
    const events = ["c", "b", "b", "a", "a", "b"].map((event, at) => ({ _timestamp: at, event }))
    const answer = (sql: string) => execute(parseSql(sql), events)
    const distinct = `SELECT DISTINCT event FROM "default"`
    expect(answer(distinct)).toEqual([{ event: "b" }, { event: "a" }, { event: "c" }])
    expect(answer(`${distinct} ORDER BY event LIMIT 2`)).toEqual([{ event: "a" }, { event: "b" }])
    expect(answer(`${distinct} ORDER BY event LIMIT 2 OFFSET 2`)).toEqual([{ event: "c" }])
    expect(answer(`SELECT DISTINCT count(*) AS n FROM "default" GROUP BY event`)).toEqual([
      { n: 1 },
      { n: 3 },
      { n: 2 },
    ])
  })

  test("false comes before true", () => {
    const flags = [true, false, true, false].map((ok, at) => ({ _timestamp: at, ok }))
    const answer = (sql: string) => execute(parseSql(sql), flags).map((row) => row._timestamp)
    expect(answer(`SELECT _timestamp FROM "default" ORDER BY ok, _timestamp`)).toEqual([1, 3, 0, 2])
    expect(answer(`SELECT _timestamp FROM "default" WHERE ok < true ORDER BY _timestamp`)).toEqual([
      1, 3,
    ])
    expect(execute(parseSql(`SELECT min(ok) AS lo, max(ok) AS hi FROM "default"`), flags)).toEqual([
      { lo: false, hi: true },
    ])
  })

  test("LIMIT and OFFSET, default order newest first", () => {
    expect(run(`SELECT event FROM "default" LIMIT 2 OFFSET 1`).map((r) => r.event)).toEqual([
      "pg_pool_saturated",
      "pg_pool_stats",
    ])
  })

  test("column references exclude select aliases; syntax errors are SqlError", () => {
    expect(
      referencedColumns(
        parseSql(`SELECT code, count(*) AS n FROM "default" GROUP BY code ORDER BY n DESC`),
      ).sort(),
    ).toEqual(["code"])
    expect(() => parseSql("SELECT FROM")).toThrow(SqlError)
    expect(() => parseSql(`SELECT * FROM "default" WHERE nope(x)`)).toThrow("unsupported function")
    expect(() => parseSql(`SELECT * FROM "default" WHERE a = 'unterminated`)).toThrow(SqlError)
  })
})
