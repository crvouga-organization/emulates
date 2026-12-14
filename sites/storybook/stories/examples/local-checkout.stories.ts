import type { Meta, StoryObj } from "@storybook/html-vite"
import { expect, waitFor } from "storybook/test"
import page from "../../../../scripts/awareness/examples/index.html?raw"
import report from "../../../../scripts/awareness/examples/report.html?raw"

export default {
  title: "Examples/Local checkout",
  parameters: {
    layout: "fullscreen",
    sources: [
      "scripts/awareness/examples/report.html",
      "scripts/awareness/examples/index.html",
      "scripts/awareness/examples/demo.ts",
    ],
  },
} satisfies Meta

// Render the actual standalone page. Only its three local HTTP endpoints are fixtures here.
// scripts/awareness/examples/verify.ts exercises the same page against the running Bun app.
type State = "loading" | "ready" | "paid" | "unavailable"

function render(initial: State) {
  return () => {
    const frame = document.createElement("iframe")
    frame.title = "Local checkout"
    frame.style.cssText = "display:block;width:100%;height:100vh;border:0"
    frame.srcdoc = page.replace(
      "</head>",
      `<script>
      window.fetch = async (path) => {
        if (path === "/state" && "${initial}" === "loading") return new Promise(() => {})
        if (path === "/state" && "${initial}" === "unavailable") return Response.error()
        const paid = path === "/checkout" || (path === "/state" && "${initial}" === "paid")
        return Response.json(paid
          ? { orders: 1, stock: 9, payment: "succeeded", emails: 1, receipt: "Receipt for $12.00" }
          : { orders: 0, stock: 10, payment: "—", emails: 0, receipt: "" })
      }
    </script></head>`,
    )
    return frame
  }
}

function check(selector: string, text: string) {
  return async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const frame = canvasElement.querySelector("iframe")
    await waitFor(() =>
      expect(frame?.contentDocument?.querySelector(selector)?.textContent).toContain(text),
    )
  }
}

export const Loading: StoryObj = {
  render: render("loading"),
  play: check("#caption", "Loading local services"),
}
export const Ready: StoryObj = {
  render: render("ready"),
  play: check("#orders", "0"),
}
export const Paid: StoryObj = {
  render: render("paid"),
  play: check("#receipt", "Receipt for $12.00"),
}
export const Unavailable: StoryObj = {
  render: render("unavailable"),
  play: check("#caption", "Checkout unavailable"),
}

function isolationReport(isolated: boolean) {
  return () => {
    const frame = document.createElement("iframe")
    frame.title = "Playwright isolation report"
    frame.width = "1280"
    frame.height = "720"
    frame.style.border = "none"
    frame.onload = () => {
      const doc = frame.contentDocument
      if (!doc) return
      const empty = ["0", "10", "—", "0", ""]
      const paid = ["1", "9", "succeeded", "1", "Receipt for $12.00"]
      const event = doc.createEvent("CustomEvent")
      event.initCustomEvent("snapshot", false, false, {
        stage: isolated ? "02 / 03   Isolated state" : "01 / 03   Shared state",
        title: isolated ? "B resets. A keeps its order." : "B’s cleanup deletes A’s order.",
        detail: "Test B resets its environment. Test A reloads the order.",
        status: isolated ? "PASS" : "FAIL",
        line: `A after B.reset()    expected 1 order    received ${isolated ? 1 : 0}`,
        workers: [
          { host: "127.0.0.1:3100", values: isolated ? paid : empty },
          { host: isolated ? "127.0.0.1:3101" : "127.0.0.1:3100", values: empty },
        ],
      })
      frame.contentWindow?.dispatchEvent(event)
    }
    frame.srcdoc = report
    return frame
  }
}

export const SharedReset: StoryObj = {
  render: isolationReport(false),
  play: check("#result strong", "FAIL"),
}
export const IsolatedReset: StoryObj = {
  render: isolationReport(true),
  play: check("#result strong", "PASS"),
}
