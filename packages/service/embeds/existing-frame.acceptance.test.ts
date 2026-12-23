import { describe, expect, test } from "bun:test"
import { createRuntime, type EmbedInput, parseBootSettings } from "./src/index.js"

const SCRIPT: EmbedInput = {
  path: "/widgets/reviews.js",
  kind: "script",
  resizeSelector: "#reviews-frame",
  messageType: "RESIZE_HEIGHT",
  messageTypeKey: "name",
}
const FRAME: EmbedInput = {
  path: "/widgets/reviews.html",
  kind: "iframe",
  height: 280,
  message: { name: "RESIZE_HEIGHT", height: 280 },
}

type Listener = (event: { data: unknown; source: unknown }) => void
type Frame = { height: string; style: Record<string, string>; contentWindow: PageWindow }

/** A window whose `postMessage` reports `sender` as the source. */
class PageWindow {
  readonly listeners: Listener[] = []
  parent: unknown = null
  addEventListener(type: string, listener: Listener) {
    if (type === "message") this.listeners.push(listener)
  }
  receive(data: unknown, source: unknown) {
    for (const listener of this.listeners) listener({ data, source })
  }
}

/** A page that already has zero-height frames, and no way to insert another. */
const openPage = (runtime: ReturnType<typeof createRuntime>, ids: readonly string[]) => {
  const page = new PageWindow()
  const text = async (path: string) =>
    (await runtime.fetch(new Request(`https://embeds.test${path}`))).text()
  const frames = ids.map((id) => {
    const contentWindow = new PageWindow()
    contentWindow.parent = { postMessage: (data: unknown) => page.receive(data, contentWindow) }
    Object.assign(contentWindow, {
      postMessage: (data: unknown) => contentWindow.receive(data, page),
    })
    return { id, frame: { height: "0", style: {}, contentWindow } as Frame }
  })
  return {
    page,
    frames: frames.map(({ frame }) => frame),
    async loadFrame(index: number) {
      const window = frames[index]?.frame.contentWindow as PageWindow
      const script = /<script>([\s\S]*?)<\/script>/i.exec(await text("/widgets/reviews.html"))
      // The child sees its parent page as the sender, as a browser reports it.
      const child = new Proxy(window, {
        get: (target, key) =>
          key === "parent"
            ? Object.assign(page, { postMessage: (data: unknown) => page.receive(data, window) })
            : Reflect.get(target, key),
      })
      new Function("window", "document", script?.[1] ?? "")(child, { readyState: "complete" })
    },
    async loadScript() {
      new Function("window", "document", await text("/widgets/reviews.js"))(page, {
        querySelectorAll: (selector: string) =>
          frames.filter(({ id }) => `#${id}` === selector).map(({ frame }) => frame),
      })
    },
  }
}

const createWidget = (script: EmbedInput = SCRIPT) =>
  createRuntime({ settings: { seedDefaults: false, embeds: [script, FRAME] } })

describe("a script that sizes a frame the page already has (#1347)", () => {
  test("sizes the frame when the script loads first", async () => {
    const { frames, loadFrame, loadScript } = openPage(createWidget(), ["reviews-frame"])
    await loadScript()
    expect(frames[0]?.height).toBe("0")
    await loadFrame(0)
    expect(frames[0]).toMatchObject({ height: "280", style: { height: "280px" } })
  })

  test("sizes the frame when it reported before the script loaded", async () => {
    const { frames, loadFrame, loadScript } = openPage(createWidget(), ["reviews-frame"])
    await loadFrame(0)
    expect(frames[0]?.height).toBe("0")
    await loadScript()
    expect(frames[0]).toMatchObject({ height: "280", style: { height: "280px" } })
  })

  test("sizes only the matching frame that sent the message", async () => {
    const { frames, loadFrame, loadScript, page } = openPage(createWidget(), [
      "reviews-frame",
      "reviews-frame",
      "other-frame",
    ])
    await loadScript()
    await loadFrame(1)
    await loadFrame(2)
    page.receive({ name: "RESIZE_HEIGHT", height: 999 }, page)
    expect(frames.map((frame) => frame.height)).toEqual(["0", "280", "0"])
  })

  test("a message with no sender, as in jsdom, sizes the frame only when there is one", async () => {
    const message = { name: "RESIZE_HEIGHT", height: 280 }
    const single = openPage(createWidget(), ["reviews-frame"])
    await single.loadScript()
    single.page.receive(message, null)
    expect(single.frames[0]?.height).toBe("280")

    const several = openPage(createWidget(), ["reviews-frame", "reviews-frame"])
    await several.loadScript()
    several.page.receive(message, null)
    expect(several.frames.map((frame) => frame.height)).toEqual(["0", "0"])
  })

  test("reads the message type from `type` unless told otherwise", async () => {
    const { messageTypeKey: _, ...script } = SCRIPT
    const { frames, loadFrame, loadScript } = openPage(createWidget(script), ["reviews-frame"])
    await loadScript()
    await loadFrame(0)
    expect(frames[0]?.height).toBe("0")
  })

  test("refuses settings that cannot work", () => {
    const parse = (embed: object) => () => parseBootSettings({ embeds: [{ ...SCRIPT, ...embed }] })
    expect(parse({})).not.toThrow()
    expect(parse({ resizeSelector: null })).not.toThrow()
    expect(parse({ resizeSelector: " " })).toThrow("settings.embeds[0].resizeSelector")
    expect(parse({ kind: "iframe" })).toThrow('needs kind "script"')
    expect(parse({ targetSelector: "#slot" })).toThrow("omit targetSelector")
    expect(parse({ messageTypeKey: 1 })).toThrow("settings.embeds[0].messageTypeKey")
  })
})
