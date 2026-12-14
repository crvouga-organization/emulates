import type { Profile } from "./state.js"

type Content = Record<string, unknown>

// Prefer the explicit query, then the browser's ranked languages. For regional
// tags, also try the base language before falling back to the fixture defaults.
const languages = (language: string | null, acceptLanguage: string | null) => {
  const ranked = (acceptLanguage ?? "")
    .split(",")
    .map((part) => {
      const [tag, weight] = part.split(/;\s*q=/i)
      return { tag: tag ?? "", weight: weight === undefined ? 1 : Number(weight) }
    })
    .filter(({ weight }) => weight > 0 && weight <= 1)
    .sort((a, b) => b.weight - a.weight)
  return [language ?? "", ...ranked.map(({ tag }) => tag)]
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean)
    .flatMap((tag) => (tag.includes("-") ? [tag, tag.slice(0, tag.indexOf("-"))] : [tag]))
}

const localized = (item: Content, tags: string[]): Content => {
  const variants = item.translations
  if (!variants || typeof variants !== "object") return item
  const entries = Object.entries(variants)
  for (const tag of tags) {
    const variant = entries.find(([key]) => key.toLowerCase() === tag)?.[1]
    if (variant && typeof variant === "object") return { ...item, ...variant }
  }
  return item
}

export const subscriptionPreferences = (
  profile: Profile,
  topics: Content[],
  headers: Content[],
  language: string | null,
  acceptLanguage: string | null,
) => {
  const tags = languages(language, acceptLanguage)
  const header = localized(headers[0] ?? {}, tags)
  const choices = profile.preferences.topics
  return {
    customer: {
      id: profile.id,
      identifiers: { id: profile.id, email: profile.email, cio_id: profile.cioId },
      unsubscribed: profile.unsubscribed,
      header: { title: header.title ?? "", subtitle: header.subtitle ?? "" },
      topics: topics.map((topic) => {
        const { name, description } = localized(topic, tags)
        const id = String(topic.id)
        const subscribed = choices[String(topic.identifier)] ?? choices[id]
        return { id, name, description, subscribed }
      }),
    },
  }
}
