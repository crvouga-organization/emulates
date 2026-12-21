/**
 * The apps and demos under /examples. Hand-authored (unlike the per-service `emulates.examples`
 * snippets, which the catalog integration derives from each service's own
 * package.json at build time) because there is one of these per app, not
 * per service.
 */
export type AppExample = {
  slug: string
  title: string
  description: string
  /** Service catalog `name`s this app composes, linked to `/services/<name>`. */
  servicesUsed: string[]
  /** Repo-relative path to the app's package, for the "source" link. */
  packagePath: string
  runCommand?: string
  /** The card's main button. Default "Live demo", for apps that run in the page. */
  action?: string
}

export const APP_EXAMPLES: readonly AppExample[] = [
  {
    slug: "free-infra",
    title: "Toy app on free infra",
    description:
      "A sign-up flow on one hosted fleet. It stores the user in PostgreSQL and an avatar in S3, emails a welcome through Resend and verifies the phone with Twilio.",
    servicesUsed: ["postgres", "s3", "resend", "twilio"],
    packagePath: "packages/examples/free-infra",
    runCommand: "cd packages/examples/free-infra\nbun run setup\nbun run start",
    action: "Read the code",
  },
  {
    slug: "medical-testing",
    title: "Lab ordering workspace",
    description:
      "A full lab ordering app that runs in your browser: sign-in, checkout, order tracking, results and staff roles, with every email, text and push it sends.",
    servicesUsed: ["oauth", "junction", "stripe", "twilio", "resend", "fcm", "slack", "postgres"],
    packagePath: "packages/examples/medical-testing",
    runCommand: "bunx turbo run dev --filter=@crvouga/emulates-example-medical-testing",
  },
  {
    slug: "notifications",
    title: "Notifications demo",
    description:
      "Send a text, an email, a push and a Slack message through four emulators and see each one on a device.",
    servicesUsed: ["twilio", "resend", "fcm", "slack"],
    packagePath: "sites/docs/src/client/notificationsDemo",
  },
]
