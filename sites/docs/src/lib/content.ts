/**
 * The copy the repo README and the docs site both show. `scripts/readme.ts` renders it into
 * README.md (CI fails when README.md is stale); the site uses the same text. Inline
 * markdown only: backticks, **bold** and [links](url).
 */

const DOCS_PUBLIC = "sites/docs/public/"
const HOME = "https://github.com/crvouga-organization/emulates"

/** Emulator display SVG used for the docs favicon. */
export const MARK_REPO_PATH = `${DOCS_PUBLIC}identity/emulates.svg`

function docsPublicHref(repoFile: string): string {
  if (!repoFile.startsWith(DOCS_PUBLIC)) {
    throw new Error(`identity art must live under ${DOCS_PUBLIC}`)
  }
  return `/${repoFile.slice(DOCS_PUBLIC.length)}`
}

/** Path the docs site serves for `MARK_REPO_PATH`. */
export const MARK_HREF = docsPublicHref(MARK_REPO_PATH)

/** Shared identity for the site, GitHub and the READMEs published to npm. */
export const IDENTITY = {
  name: "emulates",
  icon: `https://emulates.dev${MARK_HREF}`,
  tagline: "Local emulators. Real API contracts.",
  /** The social card's summary (identity/social-card.png is a screenshot of it). */
  note: "Emulators for Stripe, Postgres, S3, Twilio, Redis and more, in TypeScript. Each runs in-process in your tests: no Docker, no network.",
  guide: `${HOME}/blob/main/docs/DESIGN.md`,
  home: HOME,
  /** Public docs site, including the service catalog at `/services`. */
  docs: "https://emulates.dev",
}

/**
 * The card a link preview shows for every page (X, Slack, iMessage, LinkedIn). A raster, because
 * X does not render SVG; a screenshot of `/identity/social-card`, which draws it from this copy.
 */
export const SOCIAL_CARD = {
  href: docsPublicHref(`${DOCS_PUBLIC}identity/social-card.png`),
  width: 1200,
  height: 630,
  alt: `${IDENTITY.name}. ${IDENTITY.tagline}`,
}

/** Plain-text overview shared by the README and machine-readable indexes. */
export const DEFINITION =
  "emulates is a TypeScript package for testing against local emulators of Stripe, S3, Twilio, Postgres, Redis, and more. Run them in your test process, in a browser, or in a Worker."

/** The free hosted fleet: one line for the README and the homepage. */
export const FREE_INFRA = {
  title: "Free infra for side projects",
  page: "https://emulates.dev/fleet",
  guide: "docs/FREE_INFRA.md",
  body: "[emulates.dev/fleet](https://emulates.dev/fleet) hosts the Postgres, S3, Resend, Twilio, Stripe and other emulators for toy projects and CI, with no signup. Point your SDKs at the URLs it gives you. Email and texts go to an inbox you can read and are never delivered.",
}

/** What "isomorphic" means, for the line that follows the word. */
export const RUNTIMES = "Node, Bun, browsers, and Workers"

/** Opening line of every published package README that is not a service. `pack:check` requires it verbatim. */
export const EPIGRAPH = `> ${IDENTITY.tagline} Part of [${IDENTITY.name}](${IDENTITY.docs}), a catalog of emulators for the services your code depends on, written in isomorphic TypeScript.`

/**
 * Opening line of a service package README (line 3): what it is, where it runs, and a link back
 * to its page on the docs site. `pack:check` requires it verbatim, from the package's
 * `emulates.displayName`.
 */
export const serviceEpigraph = (name: string, displayName: string): string =>
  `> **${displayName} emulator** in isomorphic TypeScript: it runs in-process in ${RUNTIMES}, with no Docker and no network. Part of [${IDENTITY.name}](${IDENTITY.docs}), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](${IDENTITY.docs}/services/${name}).`

/**
 * Single toggle for the "use at your own risk" banner shown at the top of the README and every
 * docs site page. Flip `enabled` to `false` once the project is stable enough to drop it.
 */
export const RISK_DISCLAIMER = {
  enabled: false,
  text: "**Use at your own risk.** emulates is under active development — APIs, behavior and package names may change without notice.",
}

export const HEADLINE = {
  lead: "In-process",
  accent: "emulators",
}

/**
 * The fleet quick start lives in docs/FLEETS.md. Keep the examples here in sync.
 */
export const FLEET = {
  intro:
    "A fleet runs several emulators in one process. List them in `emulates.json`; each gets its own port, and one controller resets or snapshots them together.",
  guide: "docs/FLEETS.md",
  packages: ["emulates"],
  configFile: "emulates.json",
  config: `{
  "control": { "port": 9000 },
  "services": {
    "stripe": { "port": 9001 },
    "twilio": { "port": 9002 },
    "resend": { "port": 9003 }
  }
}`,
  serve: `npx emulates serve --config emulates.json --dashboard --ready-file ready.json
# fleet ready: http://127.0.0.1:9000/__admin/fleet
# dashboard:   http://127.0.0.1:8790`,
  control: `# Every emulator back to its boot state, in one call
curl -X POST http://127.0.0.1:9000/__admin/fleet/namespaces/default/reset`,
} as const

/**
 * The admin controls guide: `docs/ADMIN_CONTROLS.md`, with a page per control in
 * `docs/admin-controls/`.
 */
export const ADMIN_CONTROLS = {
  guide: "docs/ADMIN_CONTROLS.md",
  /** Where each control's own page lives: `<pages>/<page>.md`, served at `/docs/admin-controls/<page>`. */
  pages: "docs/admin-controls",
} as const

export const AGENTS =
  "Find a service in [`llms.txt`](llms.txt), then open `node_modules/emulates/<service>/DISCOVERY.md` for supported operations, known gaps, types, and parity evidence. For a [local fleet](docs/FLEETS.md), pass `--ready-file ready.json` and read each service URL from that file. For a public URL with no process to run, follow the agent contract in [`llms.txt`](llms.txt) and [free infra](docs/FREE_INFRA.md): one `POST https://fleet.emulates.dev/v1/fleets`, then point each SDK at the returned URL. [Report a mismatch or request a service](docs/REPORTING_ISSUES.md) with a reproducible example."

/**
 * The pages of a guide that has them: `docs/ADMIN_CONTROLS.md` is the hub, and each control is
 * a file in `docs/admin-controls/`. Listed in reading order.
 */
export const GUIDE_CHILDREN = {
  ADMIN_CONTROLS: [
    "NAMESPACES",
    "RESET",
    "SNAPSHOT_AND_RESTORE",
    "CLOCK",
    "CHECKPOINTS_AND_BRANCHES",
    "FAULTS",
    "LATENCY_AND_TIMEOUTS",
    "SEED_AND_DETERMINISM",
    "CONTROL_DOCUMENT",
    "BOOT",
    "REQUEST_HEADERS",
    "JOURNAL_AND_STATE",
    "REFERENCE",
  ],
  NOTIFICATIONS: [
    "RUN_AGAINST_A_FLEET",
    "DEVICES",
    "END_TO_END_TESTS",
    "CLIENT",
    "EMBED",
    "HTTP_API",
    "REFERENCE",
  ],
  FLEETS: ["CONFIGURATION", "CONTROLLER", "ARCHIVES", "NODE_API", "CLOUDFLARE"],
} as const satisfies Record<string, readonly string[]>

/** The docs navigation: the site's sidebar and index, and the README, list guides in this order. */
export const GUIDE_GROUPS = {
  Start: ["GETTING_STARTED", "WHY"],
  Guides: [
    "FREE_INFRA",
    "FLEETS",
    "ADMIN_CONTROLS",
    "NOTIFICATIONS",
    "DEV_RESOURCES",
    "CUSTOM_EMULATORS",
  ],
  Recipes: [
    "POSTGRES_STRIPE_CHECKOUT",
    "SEED_DATA",
    "PARALLEL_POSTGRES",
    "STRIPE_WEBHOOKS_LOCALLY",
    "S3_WITHOUT_AWS",
    "PLAYWRIGHT_WITHOUT_DOCKER",
    "DISPOSABLE_DEMO",
  ],
  Project: ["TESTING", "REPORTING_ISSUES"],
} as const satisfies Record<string, readonly string[]>

/**
 * Maintainer notes in `docs/` that the site does not publish. Links to them go to GitHub, and
 * their old `/docs/<slug>` addresses redirect there.
 */
export const REPO_GUIDES: readonly string[] = [
  "DEVELOPMENT",
  "AUTHORING_A_SERVICE",
  "DESIGN",
  "PARITY",
  "SECRETS",
  "RELEASING",
  "AWS_COVERAGE",
  "EMULATE_COVERAGE",
  "INFRASTRUCTURE_EMULATORS",
]

export const GUIDE_ORDER: readonly string[] = [
  ...Object.values(GUIDE_GROUPS).flat(),
  ...REPO_GUIDES,
]
