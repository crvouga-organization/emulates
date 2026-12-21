import { AppShell, Brand, EMULATES } from "@crvouga/emulates-ui/react"
import { Alert, buttonVariants, Link } from "@heroui/react"
import type { ReactNode } from "react"
import { Icon } from "./icon.tsx"

export const SITE_NAV = [
  { href: "/docs", label: "Docs" },
  { href: "/services", label: "Emulators" },
  { href: "/fleet", label: "Free infra" },
  { href: "/examples", label: "Examples" },
] as const

/** The section a page belongs to. A category is a slice of the emulator catalog. */
export const currentNav = (path: string): string | undefined =>
  path.startsWith("/categories/") || path === "/coverage"
    ? "/services"
    : SITE_NAV.find((item) => path === item.href || path.startsWith(`${item.href}/`))?.href

export type SiteShellProps = {
  /** The page's path, which marks its section in the top bar. */
  path: string
  repo: string
  /** Build-time HTML of a site-wide notice, shown above every page. */
  notice?: string
  /** The top bar's controls: search, GitHub, theme. Islands, passed from Base.astro. */
  actions?: ReactNode
  children?: ReactNode
}

/**
 * Every docs page: the shared AppShell (brand, sections, search, theme) over the page, and the
 * site map below it. The same top bar as the admin and every other surface.
 */
export function SiteShell({ path, repo, notice, actions, children }: SiteShellProps) {
  const current = currentNav(path)
  return (
    <AppShell
      brandHref="/"
      nav={SITE_NAV.map((item) => ({ ...item, current: item.href === current }))}
      actions={actions}
      footer={<SiteFooter repo={repo} />}
    >
      <a
        href="#main"
        className="sr-only rounded-md bg-accent px-3 py-2 text-accent-foreground focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50"
      >
        Skip to content
      </a>
      {notice ? (
        <Alert status="warning" className="mb-6">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description dangerouslySetInnerHTML={{ __html: notice }} />
          </Alert.Content>
        </Alert>
      ) : null}
      <div id="main" tabIndex={-1} className="outline-none">
        {children}
      </div>
    </AppShell>
  )
}

const FOOTER_COLUMNS = (repo: string) => [
  {
    title: "Docs",
    links: [
      { href: "/docs/getting-started", label: "Getting started" },
      { href: "/docs", label: "All guides" },
      { href: "/services", label: "Emulators" },
      { href: "/coverage", label: "Coverage" },
    ],
  },
  {
    title: "Free infra",
    links: [
      { href: "/fleet", label: "Create a fleet" },
      { href: "/docs/free-infra", label: "Guide" },
      { href: "/fleet#funding", label: "Sponsors and costs" },
    ],
  },
  {
    title: "Project",
    links: [
      { href: repo, label: "GitHub", external: true },
      { href: "https://www.npmjs.com/package/emulates", label: "npm", external: true },
      { href: "/docs/reporting-issues", label: "Report an issue" },
      { href: "/llms.txt", label: "llms.txt" },
    ],
  },
]

function SiteFooter({ repo }: { repo: string }) {
  return (
    <div className="grid grid-cols-2 gap-8 py-6 md:grid-cols-[1.4fr_1fr_1fr_1fr]">
      <div className="col-span-2 flex flex-col gap-2 md:col-span-1">
        <Brand href="/" />
        <p>{EMULATES.tagline}</p>
        <p className="text-xs">MIT licensed.</p>
      </div>
      {FOOTER_COLUMNS(repo).map((column) => (
        <div key={column.title}>
          <h2 className="mb-3 text-sm font-semibold text-foreground">{column.title}</h2>
          <ul className="m-0 grid list-none gap-2 p-0">
            {column.links.map((link) => (
              <li key={link.href}>
                <Link
                  href={link.href}
                  className="text-sm text-muted hover:text-foreground"
                  {...("external" in link ? { target: "_blank", rel: "noopener" } : {})}
                >
                  {link.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}

/** The GitHub link in the top bar (the footer has it too, so a phone drops it). */
export function GithubAction({ repo }: { repo: string }) {
  return (
    <a
      href={repo}
      target="_blank"
      rel="noopener"
      aria-label="emulates on GitHub"
      className={`${buttonVariants({ variant: "ghost", size: "sm", isIconOnly: true })} hidden sm:inline-flex`}
    >
      <Icon name="github" />
    </a>
  )
}
