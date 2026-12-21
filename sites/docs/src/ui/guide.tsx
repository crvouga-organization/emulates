import { PageHeader } from "@crvouga/emulates-ui/react"
import { Link } from "@heroui/react"
import type { ReactNode } from "react"
import { Crumbs, Pager, Toc } from "./primitives.tsx"
import { Prose } from "./prose.tsx"

export type GuideLink = { slug: string; title: string; summary?: string }
export type GuideNavSection = { title: string; guides: (GuideLink & { pages: GuideLink[] })[] }

/** A side-navigation link, drawn like the AppShell's own section links. */
function NavLink({
  href,
  current,
  children,
}: {
  href: string
  current?: boolean
  children: ReactNode
}) {
  return (
    <a
      href={href}
      {...(current ? { "aria-current": "page" as const } : {})}
      className={`block rounded-md px-2.5 py-1 text-sm leading-snug no-underline transition-colors hover:bg-default hover:text-foreground ${
        current ? "bg-default font-medium text-foreground" : "text-muted"
      }`}
    >
      {children}
    </a>
  )
}

/** The guides by section. Only the guide being read lists its pages. */
export function GuideNav({ sections, current }: { sections: GuideNavSection[]; current: string }) {
  return (
    <nav
      aria-label="Documentation"
      className="sticky top-20 hidden max-h-[calc(100dvh-6rem)] self-start overflow-y-auto pb-6 lg:block"
    >
      {sections.map((section) => (
        <div key={section.title} className="mb-5">
          <p className="mb-1 px-2.5 text-sm font-semibold text-foreground">{section.title}</p>
          <ul className="m-0 grid list-none gap-0.5 p-0">
            {section.guides.map((guide) => {
              const open =
                guide.pages.length > 0 &&
                (guide.slug === current || current.startsWith(`${guide.slug}/`))
              return (
                <li key={guide.slug}>
                  <NavLink href={`/docs/${guide.slug}`} current={guide.slug === current}>
                    {guide.title}
                  </NavLink>
                  {open ? (
                    <ul className="my-1 ml-3 grid list-none gap-0.5 border-l border-separator p-0 pl-1.5">
                      {guide.pages.map((page) => (
                        <li key={page.slug}>
                          <NavLink href={`/docs/${page.slug}`} current={page.slug === current}>
                            {page.title}
                          </NavLink>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </div>
      ))}
    </nav>
  )
}

export type GuideArticleProps = {
  nav: GuideNavSection[]
  guide: { slug: string; title: string; file: string; html: string; toc: GuideTocEntry[] }
  parent?: GuideLink
  previous?: GuideLink
  next?: GuideLink
  repo: string
}

type GuideTocEntry = { depth: number; slug: string; text: string }

/** A guide (`docs/*.md`): the docs nav, the article, previous and next, and "On this page". */
export function GuideArticle({
  nav,
  guide,
  parent,
  previous,
  next,
  repo,
}: GuideArticleProps) {
  return (
    <div className="grid gap-8 lg:grid-cols-[13rem_minmax(0,1fr)] xl:grid-cols-[13rem_minmax(0,1fr)_11rem]">
      <GuideNav sections={nav} current={guide.slug} />
      <article className="min-w-0 max-w-3xl">
        <Crumbs
          items={[
            { label: "Docs", href: "/docs" },
            ...(parent ? [{ label: parent.title, href: `/docs/${parent.slug}` }] : []),
            { label: guide.title },
          ]}
        />
        <PageHeader title={guide.title} />
        <Prose html={guide.html} />
        <Pager
          label="More in this guide"
          previous={previous ? { href: `/docs/${previous.slug}`, title: previous.title } : null}
          next={next ? { href: `/docs/${next.slug}`, title: next.title } : null}
        />
        <p className="mt-10 flex gap-4 text-sm text-muted">
          <Link
            href={`${repo}/blob/main/docs/${guide.file}.md`}
            target="_blank"
            rel="noopener"
            className="text-sm"
          >
            Edit on GitHub
          </Link>
          <Link href={`/docs/${guide.slug}.md`} className="text-sm">
            View as Markdown
          </Link>
        </p>
      </article>
      <Toc items={guide.toc} />
    </div>
  )
}
