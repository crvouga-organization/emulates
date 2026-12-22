import { describe, expect, test } from "bun:test"
import { CARD_CORE } from "./src/card-input.js"
import { createRuntime } from "./src/index.js"
import { stripeJs } from "./src/stripe-js.js"

class FakeElement {
  readonly attributes = new Map<string, string>()
  readonly children: FakeElement[] = []
  readonly listeners = new Map<string, Array<() => void>>()
  name = ""
  parentNode: FakeElement | null = null
  placeholder = ""
  textContent = ""
  value = ""

  constructor(readonly tagName: string) {}

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value)
  }

  appendChild(child: FakeElement) {
    child.parentNode = this
    this.children.push(child)
  }

  removeChild(child: FakeElement) {
    this.children.splice(this.children.indexOf(child), 1)
    child.parentNode = null
  }

  addEventListener(name: string, listener: () => void) {
    const listeners = this.listeners.get(name) ?? []
    listeners.push(listener)
    this.listeners.set(name, listeners)
  }

  dispatch(name: string) {
    for (const listener of this.listeners.get(name) ?? []) listener()
  }

  focus() {
    this.dispatch("focus")
  }

  blur() {
    this.dispatch("blur")
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  querySelectorAll(selector: string): FakeElement[] {
    const matches = (element: FakeElement) => {
      const name = selector.match(/^\[name="(.+)"\]$/)?.[1]
      if (name) return element.name === name
      const testId = selector.match(/^\[data-testid="(.+)"\]$/)?.[1]
      if (testId) return element.attributes.get("data-testid") === testId
      return element.tagName === selector
    }
    return this.children.flatMap((child) => [
      ...(matches(child) ? [child] : []),
      ...child.querySelectorAll(selector),
    ])
  }
}

const loadStripeJs = () => {
  const hosts = new Map<string, FakeElement>()
  const document = {
    createElement: (tagName: string) => new FakeElement(tagName),
    querySelector: (selector: string) => hosts.get(selector) ?? null,
  }
  const window = {} as Record<string, unknown>
  new Function("window", "document", stripeJs("http://stripe.test"))(window, document)
  return {
    host(selector: string) {
      const host = new FakeElement("div")
      hosts.set(selector, host)
      return host
    },
    Stripe: window.Stripe as (key: string) => {
      elements: (options?: Record<string, unknown>) => {
        submit: () => Promise<{ error?: { code: string } }>
        create: (
          type: string,
          options?: Record<string, unknown>,
        ) => {
          mount: (selector: string) => void
          card: () => { number: string; exp_month: number; exp_year: number; cvc: string }
          on: (name: string, handler: (event: Record<string, unknown>) => void) => void
          update: (options: Record<string, unknown>) => void
          focus: () => void
          blur: () => void
          clear: () => void
        }
      }
      createToken: (element: unknown) => Promise<{
        error?: { code: string }
        token?: { id: string }
      }>
    },
  }
}

const inputOf = (host: FakeElement, name: string) => {
  const input = host.querySelector(`[name="${name}"]`)
  if (!input) throw new Error(`input ${name} did not mount`)
  return input
}

const enter = (input: FakeElement, value: string) => {
  input.value = value
  input.dispatch("input")
}

describe("Stripe.js card Elements", () => {
  test("split Elements render one unlabeled semantic control each", () => {
    const browser = loadStripeJs()
    const elements = browser.Stripe("pk_test_emulates").elements()

    for (const [type, name, testId] of [
      ["cardNumber", "card", "stripe-mock-card"],
      ["cardExpiry", "exp", "stripe-mock-exp"],
      ["cardCvc", "cvc", "stripe-mock-cvc"],
    ] as const) {
      const selector = `#${type}`
      const host = browser.host(selector)
      elements.create(type).mount(selector)

      expect(host.querySelectorAll("input")).toHaveLength(1)
      expect(host.querySelector(`[name="${name}"]`)).not.toBeNull()
      expect(host.querySelector(`[data-testid="${testId}"]`)).not.toBeNull()
      expect(host.querySelectorAll("label")).toHaveLength(0)
    }
  })

  test("the combined card Element renders card details once and honors hidePostalCode", () => {
    const browser = loadStripeJs()
    const elements = browser.Stripe("pk_test_emulates").elements()
    const shown = browser.host("#shown")
    const hidden = browser.host("#hidden")

    elements.create("card").mount("#shown")
    elements.create("card", { hidePostalCode: true }).mount("#hidden")

    expect(shown.querySelectorAll("input").map((input) => input.name)).toEqual([
      "card",
      "exp",
      "cvc",
      "zip",
    ])
    expect(hidden.querySelectorAll("input").map((input) => input.name)).toEqual([
      "card",
      "exp",
      "cvc",
    ])
  })

  test("the cardNumber Element tokenizes values from sibling split Elements", () => {
    const browser = loadStripeJs()
    const elements = browser.Stripe("pk_test_emulates").elements()
    const numberHost = browser.host("#number")
    const expiryHost = browser.host("#expiry")
    const cvcHost = browser.host("#cvc")
    const number = elements.create("cardNumber")
    number.mount("#number")
    elements.create("cardExpiry").mount("#expiry")
    elements.create("cardCvc").mount("#cvc")

    const numberInput = numberHost.querySelector('[name="card"]')
    const expiryInput = expiryHost.querySelector('[name="exp"]')
    const cvcInput = cvcHost.querySelector('[name="cvc"]')
    if (!numberInput || !expiryInput || !cvcInput) throw new Error("split inputs did not mount")
    numberInput.value = "4242 4242 4242 4242"
    expiryInput.value = "09/35"
    cvcInput.value = "987"

    expect(number.card()).toEqual({
      number: "4242424242424242",
      exp_month: 9,
      exp_year: 2035,
      cvc: "987",
    })
  })

  test("change events track empty, complete, errors, formatting, and card brand", () => {
    const browser = loadStripeJs()
    const elements = browser.Stripe("pk_test_emulates").elements()
    const host = browser.host("#number")
    const number = elements.create("cardNumber")
    const changes: Array<Record<string, unknown>> = []
    number.on("change", (event) => changes.push(event))
    number.mount("#number")
    const input = inputOf(host, "card")

    enter(input, "4")
    expect(changes.at(-1)).toMatchObject({
      brand: "visa",
      complete: false,
      empty: false,
      error: { code: "incomplete_number" },
    })

    enter(input, "4242424242424242")
    expect(input.value).toBe("4242 4242 4242 4242")
    expect(changes.at(-1)).toMatchObject({ brand: "visa", complete: true, empty: false })
    expect(changes.at(-1)).not.toHaveProperty("error")

    enter(input, "5555555555554444")
    expect(changes.at(-1)).toMatchObject({ brand: "mastercard", complete: true })

    number.clear()
    expect(input.value).toBe("")
    expect(changes.at(-1)).toMatchObject({
      brand: "unknown",
      complete: false,
      empty: true,
      error: { code: "incomplete_number" },
    })
  })

  test("expiry and CVC inputs format and validate according to the card brand", () => {
    const browser = loadStripeJs()
    const elements = browser.Stripe("pk_test_emulates").elements()
    const numberHost = browser.host("#number")
    const expiryHost = browser.host("#expiry")
    const cvcHost = browser.host("#cvc")
    elements.create("cardNumber").mount("#number")
    const expiry = elements.create("cardExpiry")
    expiry.mount("#expiry")
    const cvc = elements.create("cardCvc")
    cvc.mount("#cvc")
    const expiryChanges: Array<Record<string, unknown>> = []
    const cvcChanges: Array<Record<string, unknown>> = []
    expiry.on("change", (event) => expiryChanges.push(event))
    cvc.on("change", (event) => cvcChanges.push(event))

    enter(inputOf(expiryHost, "exp"), "1299")
    expect(inputOf(expiryHost, "exp").value).toBe("12 / 99")
    expect(expiryChanges.at(-1)).toMatchObject({ complete: true, empty: false })

    enter(inputOf(numberHost, "card"), "4242424242424242")
    enter(inputOf(cvcHost, "cvc"), "1234")
    expect(inputOf(cvcHost, "cvc").value).toBe("123")
    expect(cvcChanges.at(-1)).toMatchObject({ complete: true })

    enter(inputOf(numberHost, "card"), "378282246310005")
    enter(inputOf(cvcHost, "cvc"), "123")
    expect(cvcChanges.at(-1)).toMatchObject({
      complete: false,
      error: { code: "incomplete_cvc" },
    })
    enter(inputOf(cvcHost, "cvc"), "1234")
    expect(cvcChanges.at(-1)).toMatchObject({ complete: true })
  })

  test("createToken rejects missing and invalid split values without substituting defaults", async () => {
    const browser = loadStripeJs()
    const stripe = browser.Stripe("pk_test_emulates")
    const elements = stripe.elements()
    const numberHost = browser.host("#number")
    const expiryHost = browser.host("#expiry")
    const cvcHost = browser.host("#cvc")
    const number = elements.create("cardNumber")
    number.mount("#number")
    elements.create("cardExpiry").mount("#expiry")
    elements.create("cardCvc").mount("#cvc")

    expect(await stripe.createToken(number)).toMatchObject({ error: { code: "incomplete_number" } })
    enter(inputOf(numberHost, "card"), "4242424242424241")
    expect(await stripe.createToken(number)).toMatchObject({ error: { code: "invalid_number" } })
    enter(inputOf(numberHost, "card"), "4242424242424242")
    enter(inputOf(expiryHost, "exp"), "0120")
    enter(inputOf(cvcHost, "cvc"), "123")
    expect(await stripe.createToken(number)).toMatchObject({
      error: { code: "invalid_expiry_year_past" },
    })
    enter(inputOf(expiryHost, "exp"), "1299")
    enter(inputOf(cvcHost, "cvc"), "12")
    expect(await stripe.createToken(number)).toMatchObject({ error: { code: "incomplete_cvc" } })
    enter(inputOf(cvcHost, "cvc"), "123")
    expect(await stripe.createToken(number)).toMatchObject({ token: { id: "tok_visa" } })
  })

  test("focus, blur, clear, and update keep Element state events coherent", () => {
    const browser = loadStripeJs()
    const elements = browser.Stripe("pk_test_emulates").elements()
    const host = browser.host("#number")
    const number = elements.create("cardNumber")
    const events: string[] = []
    number.on("focus", () => events.push("focus"))
    number.on("blur", () => events.push("blur"))
    number.on("change", (event) => events.push(`change:${event.empty}`))
    number.mount("#number")

    number.focus()
    number.blur()
    enter(inputOf(host, "card"), "4242424242424242")
    number.update({})
    number.clear()

    expect(events).toEqual(["focus", "blur", "change:false", "change:false", "change:true"])
  })
})

type Core = {
  format: (name: string, value: string, ctx?: Record<string, unknown>) => string
  validate: (name: string, value: string, ctx?: Record<string, unknown>) => { code: string } | null
}
const core = new Function(`${CARD_CORE}; return MBCard;`)() as Core

describe("shared card-field core", () => {
  test("masks numbers per brand, expiry as MM / YY, and CVC per brand", () => {
    expect(core.format("card", "4242424242424242424242424242")).toBe("4242 4242 4242 4242")
    expect(core.format("card", "378282246310005")).toBe("3782 822463 10005")
    expect(core.format("exp", "4")).toBe("04 / ")
    expect(core.format("exp", "13")).toBe("01 / 3")
    expect(core.format("exp", "12", { deleting: true })).toBe("12")
    expect(core.format("exp", "12/345")).toBe("12 / 34")
    expect(core.format("cvc", "12345", { brand: "amex" })).toBe("1234")
    expect(core.format("cvc", "12345", { brand: "visa" })).toBe("123")
  })

  test("validates with Stripe's codes", () => {
    expect(core.validate("card", "4242 4242 4242 4242")).toBeNull()
    expect(core.validate("card", "4242 4242")?.code).toBe("incomplete_number")
    expect(core.validate("card", "4242 4242 4242 4241")?.code).toBe("invalid_number")
    expect(core.validate("exp", "13 / 30")?.code).toBe("invalid_expiry_month")
    expect(core.validate("zip", "941", { country: "US" })?.code).toBe("incomplete_zip")
    expect(core.validate("zip", "SW1A 1AA", { country: "GB" })).toBeNull()
  })
})

describe("Stripe.js Payment Element", () => {
  test("renders labelled card and billing fields themed by the Appearance API", () => {
    const browser = loadStripeJs()
    const host = browser.host("#payment")
    browser
      .Stripe("pk_test_emulates")
      .elements({
        appearance: {
          theme: "night",
          variables: { colorPrimary: "#ff0066" },
          rules: { ".Input:focus": { borderColor: "#ff0066" } },
        },
      })
      .create("payment")
      .mount("#payment")

    expect(host.querySelectorAll("input").map((input) => input.name)).toEqual([
      "card",
      "exp",
      "cvc",
      "zip",
    ])
    expect(host.querySelector('[name="country"]')?.value).toBe("US")
    const css = host.querySelectorAll("style")[0]?.textContent ?? ""
    expect(css).toContain("--colorPrimary:#ff0066")
    expect(css).toContain("--colorBackground:#30313d")
    expect(css).toMatch(/\.mb-Input:focus\{border-color:#ff0066\}/)
  })

  test("elements.submit() reports the first invalid field and reveals every error", async () => {
    const browser = loadStripeJs()
    const host = browser.host("#payment")
    const elements = browser.Stripe("pk_test_emulates").elements()
    elements.create("payment").mount("#payment")

    expect(await elements.submit()).toMatchObject({ error: { code: "incomplete_number" } })
    const shown = host
      .querySelectorAll("div")
      .filter((node) => (node.attributes.get("class") ?? "").split(" ").includes("mb-Error"))
      .map((node) => node.textContent)
      .filter(Boolean)
    expect(shown).toContain("Your card number is incomplete.")

    enter(inputOf(host, "card"), "4242424242424242")
    enter(inputOf(host, "exp"), "1234")
    enter(inputOf(host, "cvc"), "123")
    enter(inputOf(host, "zip"), "94107")
    expect(await elements.submit()).toEqual({})
  })
})

type RuntimeFetch = (input: string, init?: RequestInit) => Promise<Response>

const loadScript = (
  source: string,
  opts: {
    fetch?: RuntimeFetch
    navigator?: { languages?: string[]; language?: string }
  } = {},
) => {
  const hosts = new Map<string, FakeElement>()
  const windowListeners = new Map<string, Array<(event: unknown) => void>>()
  const document = {
    createElement: (tagName: string) => new FakeElement(tagName),
    querySelector: (selector: string) => hosts.get(selector) ?? null,
    getElementById: (id: string) => hosts.get(`#${id}`) ?? null,
    documentElement: { scrollHeight: 120 },
    body: { scrollHeight: 120 },
  }
  const win: Record<string, unknown> = {
    addEventListener: (name: string, fn: (event: unknown) => void) => {
      const list = windowListeners.get(name) ?? []
      list.push(fn)
      windowListeners.set(name, list)
    },
    removeEventListener: (name: string, fn: (event: unknown) => void) => {
      const list = windowListeners.get(name) ?? []
      windowListeners.set(
        name,
        list.filter((item) => item !== fn),
      )
    },
    dispatchWindowMessage: (event: unknown) => {
      for (const fn of windowListeners.get("message") ?? []) fn(event)
    },
  }
  new Function("window", "document", "fetch", "navigator", source)(
    win,
    document,
    opts.fetch ?? (() => Promise.reject(new Error("unexpected fetch"))),
    opts.navigator ?? { languages: ["en-US"], language: "en-US" },
  )
  return {
    window: win,
    host(selector: string) {
      const host = new FakeElement("div")
      hosts.set(selector, host)
      return host
    },
    // biome-ignore lint/suspicious/noExplicitAny: dynamic Stripe.js stand-in surface in tests
    Stripe: win.Stripe as any,
  }
}

const createIntent = async (
  runtime: ReturnType<typeof createRuntime>,
  path: "/v1/payment_intents" | "/v1/setup_intents",
  body: string,
) => {
  const res = await runtime.fetch(
    new Request(`http://emulator${path}`, {
      method: "POST",
      headers: {
        authorization: "Bearer sk_test_emulates",
        "content-type": "application/x-www-form-urlencoded",
      },
      body,
    }),
  )
  return (await res.json()) as Record<string, unknown>
}

describe("Issue #1322: /v3/ and versioned Stripe.js addresses", () => {
  test("serves /v3, /v3/, and release-train addresses with text/javascript without auth", async () => {
    const runtime = createRuntime()
    for (const path of [
      "/v3",
      "/v3/",
      "/clover/stripe.js",
      "/basil/stripe.js",
      "/dahlia/stripe.js",
      "/acacia/stripe.js",
    ]) {
      const res = await runtime.fetch(new Request(`http://emulator${path}`))
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toBe("text/javascript; charset=utf-8")
      const text = await res.text()
      expect(text).toContain("window.Stripe = Stripe")
    }
    const apiPath = await runtime.fetch(new Request("http://emulator/v1/stripe.js"))
    expect(apiPath.status).toBe(401)
  })
})

describe("Issue #1323: separate apiUrl and publicUrl", () => {
  test("uses apiUrl for Stripe.js BASE while keeping publicUrl for Checkout Session URLs", async () => {
    const runtime = createRuntime({
      publicUrl: "https://checkout.stripe.test",
      apiUrl: "https://api.stripe.test",
    })

    const sessionRes = await runtime.fetch(
      new Request("http://emulator/v1/checkout/sessions", {
        method: "POST",
        headers: {
          authorization: "Bearer sk_test_emulates",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "mode=payment&success_url=https://app.test/ok&line_items[0][price_data][currency]=usd&line_items[0][price_data][unit_amount]=1200&line_items[0][price_data][product_data][name]=Plan&line_items[0][quantity]=1",
      }),
    )
    const session = (await sessionRes.json()) as { url: string }
    expect(session.url).toStartWith("https://checkout.stripe.test/c/pay/")

    const intent = await createIntent(runtime, "/v1/payment_intents", "amount=1200&currency=usd")
    const jsSource = await (await runtime.fetch(new Request("http://emulator/v3"))).text()
    const calledUrls: string[] = []
    const browser = loadScript(jsSource, {
      fetch: async (url, init) => {
        calledUrls.push(url)
        const parsed = new URL(url)
        return runtime.fetch(new Request(`http://emulator${parsed.pathname}${parsed.search}`, init))
      },
    })
    const stripe = browser.Stripe("pk_test_emulates")
    const elements = stripe.elements({ clientSecret: intent.client_secret })
    const host = browser.host("#payment")
    elements.create("payment").mount("#payment")
    enter(inputOf(host, "card"), "4242424242424242")
    enter(inputOf(host, "exp"), "1234")
    enter(inputOf(host, "cvc"), "123")
    enter(inputOf(host, "zip"), "94107")

    const result = await stripe.confirmPayment({ elements, redirect: "if_required" })
    expect(result.paymentIntent?.status).toBe("succeeded")
    expect(calledUrls[0]).toStartWith("https://api.stripe.test/v1/payment_intents/")
  })

  test("defaults Stripe.js BASE to publicUrl when apiUrl is omitted", async () => {
    const runtime = createRuntime({ publicUrl: "https://checkout.stripe.test" })
    const jsSource = await (await runtime.fetch(new Request("http://emulator/v3"))).text()
    expect(jsSource).toContain('var BASE = "https://checkout.stripe.test"')
  })
})

describe("Issue #1324: honour locale in Elements", () => {
  test("renders Spanish labels and Spanish validation messages with unchanged error codes", async () => {
    const browser = loadScript(stripeJs("http://stripe.test"))
    const host = browser.host("#payment")
    const elements = browser.Stripe("pk_test_emulates").elements({ locale: "es" })
    elements.create("payment").mount("#payment")

    const labels = host.querySelectorAll("label").map((node) => node.textContent)
    expect(labels).toEqual([
      "Número de tarjeta",
      "Fecha de caducidad",
      "Código de seguridad",
      "País",
      "Código postal",
    ])
    expect(inputOf(host, "exp").placeholder).toBe("MM / AA")

    const submit = await elements.submit()
    expect(submit.error).toEqual({
      type: "validation_error",
      code: "incomplete_number",
      message: "El número de tu tarjeta está incompleto.",
    })
  })

  test("honours locale on Stripe(key, { locale }), auto via navigator.languages, and fallback", () => {
    const fromStripeOpts = loadScript(stripeJs("http://stripe.test"))
    const host1 = fromStripeOpts.host("#p1")
    fromStripeOpts
      .Stripe("pk_test_emulates", { locale: "es" })
      .elements()
      .create("payment")
      .mount("#p1")
    expect(host1.querySelectorAll("label")[0]?.textContent).toBe("Número de tarjeta")

    const fromAuto = loadScript(stripeJs("http://stripe.test"), {
      navigator: { languages: ["es-MX", "en-US"] },
    })
    const host2 = fromAuto.host("#p2")
    fromAuto.Stripe("pk_test_emulates").elements({ locale: "auto" }).create("payment").mount("#p2")
    expect(host2.querySelectorAll("label")[0]?.textContent).toBe("Número de tarjeta")

    const fallback = loadScript(stripeJs("http://stripe.test"), {
      navigator: { languages: ["xx-YY"] },
    })
    const host3 = fallback.host("#p3")
    fallback.Stripe("pk_test_emulates").elements({ locale: "xx" }).create("payment").mount("#p3")
    expect(host3.querySelectorAll("label")[0]?.textContent).toBe("Card number")
  })

  test("elements.update({ locale }) re-labels a mounted Payment Element", () => {
    const browser = loadScript(stripeJs("http://stripe.test"))
    const host = browser.host("#payment")
    const elements = browser.Stripe("pk_test_emulates").elements({ locale: "en" })
    elements.create("payment").mount("#payment")
    expect(host.querySelectorAll("label")[0]?.textContent).toBe("Card number")
    elements.update({ locale: "es" })
    expect(host.querySelectorAll("label")[0]?.textContent).toBe("Número de tarjeta")
  })
})

describe("Issue #1307: Apple Pay and Google Pay in Payment Element", () => {
  test("hides wallets by default and respects wallets.*.never and paymentMethodOrder", async () => {
    const runtime = createRuntime()
    const defaultJs = await (await runtime.fetch(new Request("http://emulator/v3"))).text()
    const defaultBrowser = loadScript(defaultJs)
    const defaultHost = defaultBrowser.host("#default")
    const defaultStripe = defaultBrowser.Stripe("pk_test_emulates")
    defaultStripe.elements().create("payment").mount("#default")
    expect(defaultHost.querySelector('[data-testid="stripe-mock-method-tabs"]')).toBeNull()
    expect(await defaultStripe.paymentRequest().canMakePayment()).toBeNull()

    const putRes = await runtime.fetch(
      new Request("http://emulator/__admin/stripe-js", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallets: { applePay: true, googlePay: true } }),
      }),
    )
    expect(putRes.status).toBe(200)

    const walletJs = await (await runtime.fetch(new Request("http://emulator/v3"))).text()
    const browser = loadScript(walletJs)
    const stripe = browser.Stripe("pk_test_emulates")
    expect(await stripe.paymentRequest().canMakePayment()).toEqual({
      applePay: true,
      googlePay: true,
      link: false,
    })

    const orderedHost = browser.host("#ordered")
    stripe
      .elements()
      .create("payment", { paymentMethodOrder: ["apple_pay", "google_pay", "card"] })
      .mount("#ordered")
    const tabs = orderedHost
      .querySelectorAll("button")
      .map((b) => b.attributes.get("data-payment-method"))
    expect(tabs).toEqual(["apple_pay", "google_pay", "card"])

    const neverHost = browser.host("#never")
    stripe
      .elements()
      .create("payment", { wallets: { applePay: "never" } })
      .mount("#never")
    expect(neverHost.querySelector('[data-testid="stripe-mock-method-apple_pay"]')).toBeNull()
    expect(neverHost.querySelector('[data-testid="stripe-mock-method-google_pay"]')).not.toBeNull()
  })

  test("interactive Apple Pay sheet supports cancel, approve with wallet details, decline, and confirmSetup", async () => {
    const runtime = createRuntime()
    await runtime.fetch(
      new Request("http://emulator/__admin/stripe-js", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallets: { applePay: true, googlePay: true } }),
      }),
    )
    const jsSource = await (await runtime.fetch(new Request("http://emulator/v3"))).text()
    const browser = loadScript(jsSource, {
      fetch: (url, init) => {
        const parsed = new URL(url)
        return runtime.fetch(new Request(`http://emulator${parsed.pathname}${parsed.search}`, init))
      },
    })
    const stripe = browser.Stripe("pk_test_emulates")
    const intent = await createIntent(runtime, "/v1/payment_intents", "amount=2500&currency=usd")
    const elements = stripe.elements({ clientSecret: intent.client_secret })
    const host = browser.host("#payment")
    const payment = elements.create("payment")
    const changes: Array<Record<string, unknown>> = []
    payment.on("change", (ev: Record<string, unknown>) => changes.push(ev))
    payment.mount("#payment")

    const appleTab = host.querySelector('[data-testid="stripe-mock-method-apple_pay"]')
    expect(appleTab).not.toBeNull()
    appleTab?.dispatch("click")
    expect(changes.at(-1)).toMatchObject({ complete: true, value: { type: "apple_pay" } })

    // 1. Dismiss sheet -> error, nothing charged, intent stays requires_payment_method
    const cancelPromise = stripe.confirmPayment({ elements, redirect: "if_required" })
    await Promise.resolve()
    const cancelBtn = host.querySelector('[data-testid="stripe-mock-wallet-cancel"]')
    expect(cancelBtn).not.toBeNull()
    cancelBtn?.dispatch("click")
    const canceled = await cancelPromise
    expect(canceled.error).toBeDefined()
    const afterCancel = await stripe.retrievePaymentIntent(intent.client_secret)
    expect(afterCancel.paymentIntent.status).toBe("requires_payment_method")
    expect(afterCancel.paymentIntent.latest_charge).toBeNull()

    // 2. Decline sheet -> card_error, same as a declined card
    const declinePromise = stripe.confirmPayment({ elements, redirect: "if_required" })
    await Promise.resolve()
    host.querySelector('[data-testid="stripe-mock-wallet-decline"]')?.dispatch("click")
    const declined = await declinePromise
    expect(declined.error).toMatchObject({ type: "card_error", code: "card_declined" })

    // 3. Second attempt approves -> succeeds with wallet.type and dynamic_last4 on Charge
    const approvePromise = stripe.confirmPayment({ elements, redirect: "if_required" })
    await Promise.resolve()
    host.querySelector('[data-testid="stripe-mock-wallet-approve"]')?.dispatch("click")
    const approved = await approvePromise
    expect(approved.paymentIntent.status).toBe("succeeded")
    const chargeRes = await runtime.fetch(
      new Request(`http://emulator/__admin/charges/${approved.paymentIntent.latest_charge}`),
    )
    const charge = (await chargeRes.json()) as {
      payment_method_details: { card: { wallet: { type: string; dynamic_last4: string } } }
    }
    expect(charge.payment_method_details.card.wallet.type).toBe("apple_pay")
    expect(charge.payment_method_details.card.wallet.dynamic_last4).toMatch(/^\d{4}$/)

    // 4. confirmSetup saves a PaymentMethod with card.wallet.type set
    const setupIntent = await createIntent(runtime, "/v1/setup_intents", "")
    const setupElements = stripe.elements({ clientSecret: setupIntent.client_secret })
    const setupHost = browser.host("#setup")
    setupElements.create("payment").mount("#setup")
    setupHost.querySelector('[data-testid="stripe-mock-method-google_pay"]')?.dispatch("click")
    const setupPromise = stripe.confirmSetup({ elements: setupElements, redirect: "if_required" })
    await Promise.resolve()
    setupHost.querySelector('[data-testid="stripe-mock-wallet-approve"]')?.dispatch("click")
    const setupResult = await setupPromise
    expect(setupResult.setupIntent.status).toBe("succeeded")
    const pmRes = await runtime.fetch(
      new Request(`http://emulator/v1/payment_methods/${setupResult.setupIntent.payment_method}`, {
        headers: { authorization: "Bearer sk_test_emulates" },
      }),
    )
    const pm = (await pmRes.json()) as { card: { wallet: { type: string; dynamic_last4: string } } }
    expect(pm.card.wallet.type).toBe("google_pay")
    expect(pm.card.wallet.dynamic_last4).toMatch(/^\d{4}$/)
  })
})

describe("Issue #1325: Link in Payment Element", () => {
  test("supports scripted accept, cancel, and OTP failure, returning a link PaymentMethod on accept", async () => {
    const runtime = createRuntime()
    await runtime.fetch(
      new Request("http://emulator/__admin/stripe-js", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          wallets: { link: true },
          linkOutcome: "approve",
          linkEmail: "ada@example.com",
        }),
      }),
    )
    const jsSource = await (await runtime.fetch(new Request("http://emulator/v3"))).text()
    const browser = loadScript(jsSource, {
      fetch: (url, init) => {
        const parsed = new URL(url)
        return runtime.fetch(new Request(`http://emulator${parsed.pathname}${parsed.search}`, init))
      },
    })
    const stripe = browser.Stripe("pk_test_emulates")
    const intent = await createIntent(runtime, "/v1/payment_intents", "amount=1900&currency=usd")
    const elements = stripe.elements({ clientSecret: intent.client_secret })
    const host = browser.host("#payment")
    const payment = elements.create("payment")
    const changes: Array<Record<string, unknown>> = []
    payment.on("change", (ev: Record<string, unknown>) => changes.push(ev))
    payment.mount("#payment")

    const linkTab = host.querySelector('[data-testid="stripe-mock-method-link"]')
    expect(linkTab).not.toBeNull()
    linkTab?.dispatch("click")
    expect(changes.at(-1)).toMatchObject({ complete: true, value: { type: "link" } })

    // Scripted cancel
    browser.Stripe.__emulates.setLinkOutcome("cancel")
    const canceled = await stripe.confirmPayment({ elements, redirect: "if_required" })
    expect(canceled.error).toMatchObject({ code: "link_canceled" })

    // Scripted OTP failure
    browser.Stripe.__emulates.setLinkOutcome("otp_failed")
    const otpFailed = await stripe.confirmPayment({ elements, redirect: "if_required" })
    expect(otpFailed.error).toMatchObject({ code: "link_otp_failed" })

    // Scripted accept -> PaymentIntent succeeds with a `link` PaymentMethod
    browser.Stripe.__emulates.setLinkOutcome("approve", { email: "ada@example.com" })
    const accepted = await stripe.confirmPayment({ elements, redirect: "if_required" })
    expect(accepted.paymentIntent.status).toBe("succeeded")
    const pmRes = await runtime.fetch(
      new Request(`http://emulator/v1/payment_methods/${accepted.paymentIntent.payment_method}`, {
        headers: { authorization: "Bearer sk_test_emulates" },
      }),
    )
    const pm = (await pmRes.json()) as { type: string; link: { email: string } }
    expect(pm.type).toBe("link")
    expect(pm.link).toEqual({ email: "ada@example.com" })
  })
})

describe("Issue #1308: Elements inside a cross-origin iframe", () => {
  test("mounts an iframe on the configured origin, hides inputs from host DOM, and gates ready on frame boot", async () => {
    const runtime = createRuntime({
      elementsFrameMode: true,
      elementsFrameOrigin: "https://js.stripe.test",
    })
    const jsSource = await (await runtime.fetch(new Request("http://emulator/v3"))).text()
    const browser = loadScript(jsSource, {
      fetch: (url, init) => {
        const parsed = new URL(url)
        return runtime.fetch(new Request(`http://emulator${parsed.pathname}${parsed.search}`, init))
      },
    })
    const stripe = browser.Stripe("pk_test_emulates")
    const intent = await createIntent(runtime, "/v1/payment_intents", "amount=1500&currency=usd")
    const elements = stripe.elements({ clientSecret: intent.client_secret })
    const host = browser.host("#payment")
    const payment = elements.create("payment")
    const events: string[] = []
    payment.on("ready", () => events.push("ready"))
    payment.on("focus", () => events.push("focus"))
    payment.on("blur", () => events.push("blur"))
    payment.on("change", () => events.push("change"))
    payment.on("loaderror", () => events.push("loaderror"))
    payment.mount("#payment")

    // Inputs are NOT in host document; an iframe pointing to frameOrigin is mounted instead.
    expect(host.querySelector('[data-testid="stripe-mock-card"]')).toBeNull()
    expect(host.querySelectorAll("input")).toHaveLength(0)
    const iframe = host.querySelector('[data-testid="stripe-mock-frame"]')
    expect(iframe).not.toBeNull()
    const src = iframe?.attributes.get("src") ?? ""
    expect(new URL(src).origin).toBe("https://js.stripe.test")
    expect(new URL(src).pathname).toBe("/c/elements/frame")

    // Without the iframe loading (e.g. blocked by CSP frame-src), ready never fires.
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect(events).not.toContain("ready")

    // Now load the real /c/elements/frame HTML+JS in a separate document wired via postMessage.
    const frameHtml = await (
      await runtime.fetch(new Request("http://emulator/c/elements/frame"))
    ).text()
    const scriptMatch = frameHtml.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).not.toBeNull()
    const frameRoot = new FakeElement("div")
    const frameListeners = new Map<string, Array<(event: unknown) => void>>()
    const frameWindow = {
      location: { search: new URL(src).search },
      parent: {
        postMessage: (data: unknown) => {
          ;(browser.window.dispatchWindowMessage as (ev: unknown) => void)({
            data,
            source: frameWindow,
          })
        },
      },
      addEventListener: (name: string, fn: (event: unknown) => void) => {
        const list = frameListeners.get(name) ?? []
        list.push(fn)
        frameListeners.set(name, list)
      },
      postMessage: (data: unknown) => {
        for (const fn of frameListeners.get("message") ?? []) fn({ data })
      },
    }
    ;(iframe as unknown as { contentWindow: typeof frameWindow }).contentWindow = frameWindow
    const frameDocument = {
      createElement: (tag: string) => new FakeElement(tag),
      getElementById: (id: string) => (id === "root" ? frameRoot : null),
      querySelector: () => null,
      documentElement: { scrollHeight: 200 },
      body: { scrollHeight: 200 },
    }
    new Function("window", "document", "URLSearchParams", scriptMatch?.[1] ?? "")(
      frameWindow,
      frameDocument,
      URLSearchParams,
    )

    // Frame booted -> ready fired, and existing data-testids exist inside the iframe document.
    expect(events).toContain("ready")
    const cardInput = frameRoot.querySelector('[data-testid="stripe-mock-card"]')
    const expInput = frameRoot.querySelector('[data-testid="stripe-mock-exp"]')
    const cvcInput = frameRoot.querySelector('[data-testid="stripe-mock-cvc"]')
    const zipInput = frameRoot.querySelector('[data-testid="stripe-mock-zip"]')
    expect(cardInput).not.toBeNull()
    expect(expInput).not.toBeNull()
    expect(cvcInput).not.toBeNull()
    expect(zipInput).not.toBeNull()

    // Focus, blur, submit validation, change, and confirmPayment work across the iframe bridge.
    cardInput?.focus()
    cardInput?.blur()
    expect(events).toContain("focus")
    expect(events).toContain("blur")

    const invalidSubmit = await elements.submit()
    expect(invalidSubmit.error).toMatchObject({ code: "incomplete_number" })

    enter(cardInput as FakeElement, "4242424242424242")
    enter(expInput as FakeElement, "1234")
    enter(cvcInput as FakeElement, "123")
    enter(zipInput as FakeElement, "94107")
    expect(events).toContain("change")
    expect(await elements.submit()).toEqual({})

    const confirmed = await stripe.confirmPayment({ elements, redirect: "if_required" })
    expect(confirmed.paymentIntent.status).toBe("succeeded")

    // Error on iframe emits loaderror.
    iframe?.dispatch("error")
    expect(events).toContain("loaderror")
  })
})
