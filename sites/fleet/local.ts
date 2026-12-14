import { createFleet, postgresEmulator } from "@crvouga/mockingbird-fleet/in-process"
import { services } from "./src/services.js"

// Routine local and CI runs share lazy service factories. Explicit hosted
// tests own their credentials and never fall back to a public endpoint.
export function localFleet() {
  return createFleet({
    idleServices: "skip",
    fetch: Object.assign(
      async () => {
        throw Error("Local fleet outbound request disabled")
      },
      { preconnect() {} },
    ),
    services: {
      ...services,
      postgres: postgresEmulator({
        version: "0.0.0-development",
        load: async () => ({
          ...(await import("@crvouga/mockingbird-service-postgres")),
          ...(await import("@crvouga/mockingbird-service-postgres/transport")),
          ...(await import("@crvouga/mockingbird-service-postgres/admin")),
        }),
      }),
    },
  })
}

type LocalFleet = ReturnType<typeof localFleet>

// Seed once per trusted test suite. Serialize access and restore the same
// checkpoint between cases, including after a failing case.
export async function localFixture(seed: (fleet: LocalFleet) => Promise<void>) {
  const fleet = localFleet()
  const control = async (suffix: string) => {
    const response = await fleet.control(
      new Request(`https://local.invalid/__admin/fleet/namespaces/default/snapshots${suffix}`, {
        method: "POST",
      }),
    )
    if (!response.ok) throw Error("Local fixture checkpoint failed")
    return (await response.json()) as { id: string }
  }
  try {
    await seed(fleet)
    const { id } = await control("")
    let tail = Promise.resolve()
    let first = true
    let closed = false
    return {
      async run<T>(test: (fleet: LocalFleet) => Promise<T>) {
        if (closed) throw Error("Local fixture disposed")
        const task = tail.then(async () => {
          if (!first) await control(`/${id}/restore`)
          first = false
          return test(fleet)
        })
        tail = task.then(
          () => {},
          () => {},
        )
        return task
      },
      async dispose() {
        closed = true
        await tail
        await fleet.dispose()
      },
    }
  } catch (error) {
    await fleet.dispose()
    throw error
  }
}
