import { PageHeader } from "@crvouga/emulates-ui/react"
import { Card, Chip, Link } from "@heroui/react"
import type { AppExample } from "../../lib/appExamples.ts"
import { CodeFrame } from "../code.tsx"
import { ButtonLink, LinkChip, Section } from "../primitives.tsx"

export type ServiceRef = { name: string; displayName: string } | null

/** The services an example composes, each linking to its emulator when it has one. */
export function ServiceChips({
  names,
  services,
}: {
  names: string[]
  services: Record<string, ServiceRef>
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {names.map((name) => {
        const service = services[name]
        return service ? (
          <LinkChip key={name} href={`/services/${service.name}`}>
            {service.displayName}
          </LinkChip>
        ) : (
          <Chip key={name} variant="soft" size="sm">
            <Chip.Label>{name}</Chip.Label>
          </Chip>
        )
      })}
    </div>
  )
}

/** /examples: every full-stack example app, as cards. */
export function ExamplesIndex({
  examples,
  services,
  repo,
}: {
  examples: readonly AppExample[]
  services: Record<string, ServiceRef>
  repo: string
}) {
  return (
    <>
      <PageHeader
        title="Examples"
        description="Working apps built on the emulators."
      />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,21rem),1fr))] gap-4">
        {examples.map((example) => (
          <Card key={example.slug} className="h-full">
            <Card.Header>
              <h2 className="text-lg font-semibold">
                <Link href={`/examples/${example.slug}`} className="text-foreground">
                  {example.title}
                </Link>
              </h2>
            </Card.Header>
            <Card.Content className="flex flex-col gap-3">
              <p className="text-sm leading-relaxed text-muted">{example.description}</p>
              <ServiceChips names={example.servicesUsed} services={services} />
            </Card.Content>
            <Card.Footer className="mt-auto flex flex-wrap gap-2">
              <ButtonLink
                href={`/examples/${example.slug}`}
                variant="primary"
                size="sm"
                icon="play"
              >
                {example.action ?? "Open demo"}
              </ButtonLink>
              <ButtonLink
                href={`${repo}/tree/main/${example.packagePath}`}
                size="sm"
                icon="github"
                external
              >
                Source
              </ButtonLink>
            </Card.Footer>
          </Card>
        ))}
      </div>
    </>
  )
}

/** How to drive the lab ordering example, above its launcher. */
export function MedicalTestingHowTo() {
  return (
    <div className="my-6 max-w-3xl text-sm leading-relaxed text-muted">
      <p>
        The app, its database and every service it calls run in this tab. The window has three tabs:{" "}
        <strong>Example</strong> is the app, <strong>Emulators</strong> shows the state of each
        service, and <strong>Notifications</strong> shows the messages the app sent.
      </p>
      <ol className="mt-3 list-decimal space-y-1 pl-5">
        <li>Sign in as Ada, a patient. The code arrives in the Notifications tab.</li>
        <li>Order a test and pay with Stripe’s test card, 4242 4242 4242 4242.</li>
        <li>Watch the receipt, shipping and result messages arrive.</li>
        <li>Sign in as Morgan, a clinician, to review results, or Alex, an administrator.</li>
      </ol>
      <p className="mt-3">Closing the example deletes its data.</p>
    </div>
  )
}

/** An example's page header: title, description and the services it uses. */
export function ExampleHeader({
  example,
  services,
}: {
  example: AppExample
  services: Record<string, ServiceRef>
}) {
  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <PageHeader
        eyebrow={<Link href="/examples">Examples</Link>}
        title={example.title}
        description={example.description}
      />
      <div className="-mt-2">
        <ServiceChips names={example.servicesUsed} services={services} />
      </div>
    </div>
  )
}

/** The commands that run an example from a clone. */
export function RunLocally({ runHtml, source }: { runHtml: string; source: string }) {
  return (
    <div className="mt-12 max-w-3xl">
      <Section
        title="Run it yourself"
        description="Clone the repository, run bun run setup, then:"
      >
        <div className="flex flex-col items-start gap-4">
          <CodeFrame html={runHtml} label="Shell" icon="terminal" className="w-full" />
          <ButtonLink href={source} size="sm" icon="github" external>
            Source
          </ButtonLink>
        </div>
      </Section>
    </div>
  )
}
