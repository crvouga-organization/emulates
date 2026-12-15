/**
 * emulates’ identity as every UI shows it. The docs site's `IDENTITY`
 * (sites/docs/src/lib/content.ts) is the source of the copy; this package cannot import a private
 * site, so the few values a UI draws are repeated here and kept equal by brand.test.ts.
 */
export const EMULATES = {
  name: "emulates",
  icon: "https://emulates.dev/identity/emulates.svg",
  tagline: "Local emulators. Real API contracts.",
  docs: "https://emulates.dev",
  repo: "https://github.com/crvouga-organization/emulates",
} as const

/** The same display at favicon and poster sizes. Export the file with readme:sync. */
export const MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
  <title>emulates</title>
  <defs>
    <linearGradient id="case" x2="0" y2="1">
      <stop stop-color="#60b5ff"/>
      <stop offset="1" stop-color="#2665ed"/>
    </linearGradient>
  </defs>
  <path fill="#2047ad" d="M19 48h26l3 9H16z"/>
  <rect x="10" y="55" width="44" height="6" rx="3" fill="#438bff"/>
  <rect x="1" y="4" width="62" height="48" rx="10" fill="url(#case)"/>
  <rect x="6" y="9" width="52" height="35" rx="6" fill="#081937"/>
  <path d="m17 19 9 8-9 8" fill="none" stroke="#f2faff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M32 34h13" fill="none" stroke="#5bf2b8" stroke-width="5" stroke-linecap="round"/>
  <circle cx="51" cy="48" r="2" fill="#9fffe0"/>
</svg>`

export const MARK_DATA_URL = `data:image/svg+xml,${encodeURIComponent(MARK_SVG)}`

/** @deprecated The SVG mark no longer requires a font. */
export const MARK_FONT_FAMILY = "inherit"
