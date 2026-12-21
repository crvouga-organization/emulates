import { PageHeader } from "@crvouga/emulates-ui/react"
import { Link } from "@heroui/react"
import type { GuideNavSection } from "./guide.tsx"

/** /docs: every guide with its one-line summary, under the same headings as the sidebar. */
export function DocsIndex({ sections }: { sections: GuideNavSection[] }) {
  return (
    <div className="max-w-3xl">
      <PageHeader
        title="Docs"
        description={
          <>
            New here? Start with{" "}
            <Link href="/docs/getting-started" className="text-sm">
              getting started
            </Link>
            . For what a particular emulator supports, open its page in the{" "}
            <Link href="/services" className="text-sm">
              catalog
            </Link>
            .
          </>
        }
      />
      {sections.map((section) => (
        <section key={section.title} aria-label={section.title} className="mt-8">
          <h2 className="text-lg font-semibold">{section.title}</h2>
          <ul className="m-0 mt-2 list-none p-0">
            {section.guides.map((guide) => (
              <li key={guide.slug} className="border-t border-separator py-3">
                <Link href={`/docs/${guide.slug}`} className="font-medium">
                  {guide.title}
                </Link>
                <p className="mt-0.5 text-sm text-muted">{guide.summary}</p>
                {guide.pages.length > 0 ? (
                  <ul className="m-0 mt-2 flex list-none flex-wrap gap-x-4 gap-y-1 p-0">
                    {guide.pages.map((page) => (
                      <li key={page.slug}>
                        <Link href={`/docs/${page.slug}`} className="text-sm">
                          {page.title}
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}
