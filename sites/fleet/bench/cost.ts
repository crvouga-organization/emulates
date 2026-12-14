// 30 days, same returning cohort. USD estimates, not an account forecast.
const million = 1e6
const units = (used: number, included: number, block = million) =>
  Math.ceil(Math.max(0, used - included) / block)
const usd = (n: number) => Math.round(n * 100) / 100
export function model(daily: number, seconds = 10, cold = 0) {
  const days = daily * 30
  // Five cold days after two hot days. Every archive gets a verification read.
  const cycles = (cold * 30) / 5
  const hot = (cold * 2) / 5
  const worker = 100000 + 6 * days + 46200 + cycles * 3
  const requests = days * 14.5 + 50000 + cycles * 6
  const gbSeconds = Math.ceil((days * (seconds + 0.1) + 2000 + cycles * 0.25) * 0.128)
  const sqliteGB = (daily * 116000 + cold * 16000 + hot * 616000) / 1e9
  const outbound = (days + cycles) / 1024
  const bills = {
    workers: 5 + units(worker, 10e6) * 0.3 + units(worker * 2, 30e6) * 0.02,
    relay: 4 + Math.max(0, outbound - 500) * 0.01,
    requests: units(requests, 1e6) * 0.15,
    duration: units(gbSeconds, 400000) * 12.5,
    sqlite:
      units(sqliteGB, 5, 1) * 0.2 +
      units(days * 100 + cycles * 50, 25e9) * 0.001 +
      units(days * 30 + cycles * 30 + 50000, 50e6),
    archive:
      units((cold * 100000) / 1e9, 10, 1) * 0.0185 +
      units(cycles, 1e6) * 4.5 +
      units(cycles, 10e6) * 0.36,
  }
  const total = Object.values(bills).reduce((a, b) => a + b, 0)
  return {
    daily,
    seconds,
    cold,
    worker,
    requests,
    gbSeconds,
    sqliteGB,
    outboundGiB: usd(outbound),
    bills,
    total: usd(total),
    perThousand: daily ? usd((1000 * total) / daily) : null,
  }
}
if (import.meta.main)
  for (const result of [
    model(0),
    model(1000),
    model(5000),
    model(10000),
    model(10000, 11),
    model(0, 0, 1e6),
  ])
    console.log(JSON.stringify(result))
