// Cost sensitivity for mostly idle hosted development environments.
// Steady state. Input sizes are bytes, duration is total billed time across
// all objects per session, including admission, archive and cleanup.
export function idleModel({
  population = 1e6,
  lifetimeDays = 45,
  revisits = 150000,
  compressed = 25000,
  hotBytes = 600000,
  hotHours = 1,
  seconds = 2,
  metadata = 16000,
  outbound = 262144,
  changed = 1,
  shared = 0,
  days = 30,
} = {}) {
  const replacements = (population * days) / lifetimeDays
  const sessions = replacements + revisits
  const puts = replacements + revisits * changed
  // A changed, recently archived image can remain hot throughout the
  // upload cooldown. Read-only openings never rematerialize SQLite.
  const hot = Math.min(
    population,
    (replacements * hotHours + revisits * changed * Math.max(hotHours, 24)) / (24 * days),
  )
  const sqlite = (hotBytes * hot + population * metadata) / 1e9
  const archived = (population * compressed) / 1e9
  const gbSeconds = Math.ceil(sessions * seconds * 0.128)
  const worker = 3 * sessions + 500000
  const objectRequests = 10 * sessions + 500000
  const egress = (sessions * outbound) / 2 ** 30
  const units = (usage: number, free: number, block = 1e6) =>
    Math.ceil(Math.max(0, usage - free) / block)
  const costs = {
    base: 9,
    compute: (units(gbSeconds + shared, 400000) - units(shared, 400000)) * 12.5,
    requests: units(objectRequests, 1e6) * 0.15,
    workers: units(worker, 10e6) * 0.3 + units(worker * 2, 30e6) * 0.02,
    sqlite:
      units(sqlite, 5, 1) * 0.2 + units(sessions * 30, 50e6) + units(sessions * 100, 25e9) * 0.001,
    storage: units(archived, 10, 1) * 0.0185,
    operations: units(puts, 1e6) * 4.5 + units(sessions + puts, 10e6) * 0.36,
    transfer: Math.max(0, egress - 500) * 0.01,
  }
  const total = Object.values(costs).reduce((a, b) => a + b, 0)
  return {
    sessions,
    puts,
    hot,
    sqlite,
    archived,
    gbSeconds,
    worker,
    objectRequests,
    egress,
    costs,
    total: Math.round((total + 1e-8) * 100) / 100,
  }
}

if (import.meta.main)
  for (const options of [
    { lifetimeDays: 7, hotHours: 48, compressed: 100000 },
    { lifetimeDays: 30, compressed: 100000 },
    { compressed: 100000 },
    {},
    { changed: 0, compressed: 100000 },
    { compressed: 397019 },
    { seconds: 4 },
    { days: 31, metadata: 32000, seconds: 3 },
    {
      population: 1e6,
      lifetimeDays: 36500,
      revisits: 150000,
      compressed: 10000,
      metadata: 0,
      seconds: 0.5,
    },
  ])
    console.log(JSON.stringify({ options, ...idleModel(options) }))
