import { createRuntime } from "@crvouga/emulates-service-embeds"
import type { Meta, StoryObj } from "@storybook/html-vite"
import { page } from "../../../src/story.js"

/**
 * The seeded iframe widget served by the Generic Embeds emulator (`/embed/widget.html`), which
 * renders a visible placeholder badge and posts its height to the parent window.
 */
export default {
  title: "Emulators/Embeds/Widget",
  parameters: { layout: "fullscreen", sources: ["packages/service/embeds/src/render.ts"] },
} satisfies Meta

const ORIGIN = "https://embeds.example.test"

/** Default seeded iframe widget (`/embed/widget.html`). */
export const DefaultWidget: StoryObj = page(async () => {
  const emulator = createRuntime()
  return { emulator, url: `${ORIGIN}/embed/widget.html` }
})
