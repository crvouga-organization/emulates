export type WalletType = "apple_pay" | "google_pay"
export type WalletOutcome = "interactive" | "approve" | "cancel" | "decline"
export type LinkOutcome = "interactive" | "approve" | "cancel" | "otp_failed"

export type StripeJsConfig = {
  wallets: {
    applePay: boolean
    googlePay: boolean
    link: boolean
  }
  walletOutcome: WalletOutcome
  walletDeclineCard: string | null
  linkOutcome: LinkOutcome
  linkEmail: string | null
  iframe: boolean
  frameOrigin: string | null
}

export type StripeJsConfigPatch = {
  wallets?: Partial<StripeJsConfig["wallets"]>
  walletOutcome?: WalletOutcome
  walletDeclineCard?: string | null
  linkOutcome?: LinkOutcome
  linkEmail?: string | null
  iframe?: boolean
  frameOrigin?: string | null
}

export const defaultStripeJsConfig = (defaults?: {
  iframe?: boolean
  frameOrigin?: string | undefined
}): StripeJsConfig => ({
  wallets: {
    applePay: false,
    googlePay: false,
    link: false,
  },
  walletOutcome: "interactive",
  walletDeclineCard: null,
  linkOutcome: "interactive",
  linkEmail: null,
  iframe: defaults?.iframe ?? false,
  frameOrigin: defaults?.frameOrigin ?? null,
})

/** Per-namespace runtime controls for the Stripe.js stand-in (`/__admin/stripe-js`). */
export class StripeJsSettings {
  private readonly defaults: { iframe: boolean; frameOrigin: string | undefined }
  private current: StripeJsConfig

  constructor(defaults?: { iframe?: boolean; frameOrigin?: string }) {
    this.defaults = {
      iframe: defaults?.iframe ?? false,
      frameOrigin: defaults?.frameOrigin,
    }
    this.current = defaultStripeJsConfig(defaults)
  }

  get(): StripeJsConfig {
    return {
      ...this.current,
      wallets: { ...this.current.wallets },
    }
  }

  update(patch: StripeJsConfigPatch): StripeJsConfig {
    this.current = {
      ...this.current,
      ...(patch.walletOutcome !== undefined ? { walletOutcome: patch.walletOutcome } : {}),
      ...(patch.walletDeclineCard !== undefined
        ? { walletDeclineCard: patch.walletDeclineCard }
        : {}),
      ...(patch.linkOutcome !== undefined ? { linkOutcome: patch.linkOutcome } : {}),
      ...(patch.linkEmail !== undefined ? { linkEmail: patch.linkEmail } : {}),
      ...(patch.iframe !== undefined ? { iframe: patch.iframe } : {}),
      ...(patch.frameOrigin !== undefined ? { frameOrigin: patch.frameOrigin } : {}),
      wallets: {
        ...this.current.wallets,
        ...(patch.wallets?.applePay !== undefined ? { applePay: patch.wallets.applePay } : {}),
        ...(patch.wallets?.googlePay !== undefined ? { googlePay: patch.wallets.googlePay } : {}),
        ...(patch.wallets?.link !== undefined ? { link: patch.wallets.link } : {}),
      },
    }
    return this.get()
  }

  reset(): void {
    this.current = defaultStripeJsConfig(this.defaults)
  }
}

export type StripeJsLocaleStrings = {
  labels: {
    card: string
    exp: string
    cvc: string
    country: string
    zip: string
    postalCode: string
    cardGroup: string
    billingGroup: string
    methodCard: string
    methodApplePay: string
    methodGooglePay: string
    methodLink: string
    linkEmail: string
    linkCode: string
  }
  aria: {
    card: string
    exp: string
    cvc: string
    country: string
    zip: string
    linkEmail: string
    linkCode: string
  }
  placeholders: {
    cardElement: string
    cardPayment: string
    exp: string
    cvc: string
    zipCard: string
    linkEmail: string
    linkCode: string
  }
  wallet: {
    applePayReady: string
    googlePayReady: string
    linkHint: string
    sheetTitleApplePay: string
    sheetTitleGooglePay: string
    sheetTitleLink: string
    approve: string
    cancel: string
    decline: string
    otpFail: string
  }
  errors: Record<string, string>
}

/**
 * Localized labels, placeholders and validation messages for Elements.
 * English and Spanish are modelled; regional tags (e.g. `es-MX`, `es-419`) resolve to their
 * base language and unknown locales fall back to English, matching Stripe's fallback behavior.
 */
export const STRIPE_JS_LOCALES: Record<string, StripeJsLocaleStrings> = {
  en: {
    labels: {
      card: "Card number",
      exp: "Expiration date",
      cvc: "Security code",
      country: "Country",
      zip: "ZIP code",
      postalCode: "Postal code",
      cardGroup: "Card information",
      billingGroup: "Country or region",
      methodCard: "Card",
      methodApplePay: "Apple Pay",
      methodGooglePay: "Google Pay",
      methodLink: "Link",
      linkEmail: "Email",
      linkCode: "Verification code",
    },
    aria: {
      card: "Credit or debit card number",
      exp: "Credit or debit card expiration date",
      cvc: "Credit or debit card CVC/CVV",
      country: "Country",
      zip: "ZIP",
      linkEmail: "Email address",
      linkCode: "Verification code",
    },
    placeholders: {
      cardElement: "Card number",
      cardPayment: "1234 1234 1234 1234",
      exp: "MM / YY",
      cvc: "CVC",
      zipCard: "ZIP",
      linkEmail: "email@example.com",
      linkCode: "000000",
    },
    wallet: {
      applePayReady: "Apple Pay is selected. Confirm payment to continue.",
      googlePayReady: "Google Pay is selected. Confirm payment to continue.",
      linkHint: "Pay faster with Link.",
      sheetTitleApplePay: "Apple Pay",
      sheetTitleGooglePay: "Google Pay",
      sheetTitleLink: "Link verification",
      approve: "Approve",
      cancel: "Cancel",
      decline: "Decline card",
      otpFail: "Fail verification code",
    },
    errors: {
      incomplete_number: "Your card number is incomplete.",
      invalid_number: "Your card number is invalid.",
      incomplete_expiry: "Your card's expiration date is incomplete.",
      invalid_expiry_month: "Your card's expiration month is invalid.",
      invalid_expiry_year_past: "Your card's expiration year is in the past.",
      incomplete_cvc: "Your card's security code is incomplete.",
      invalid_cvc: "Your card's security code is invalid.",
      incomplete_zip: "Your postal code is incomplete.",
      incomplete_email: "Your email address is incomplete.",
      invalid_email: "Your email address is invalid.",
      wallet_canceled: "Payment was canceled.",
      link_canceled: "Link checkout was canceled.",
      link_otp_failed: "The verification code you entered is incorrect.",
    },
  },
  es: {
    labels: {
      card: "Número de tarjeta",
      exp: "Fecha de caducidad",
      cvc: "Código de seguridad",
      country: "País",
      zip: "Código postal",
      postalCode: "Código postal",
      cardGroup: "Información de la tarjeta",
      billingGroup: "País o región",
      methodCard: "Tarjeta",
      methodApplePay: "Apple Pay",
      methodGooglePay: "Google Pay",
      methodLink: "Link",
      linkEmail: "Correo electrónico",
      linkCode: "Código de verificación",
    },
    aria: {
      card: "Número de tarjeta de crédito o débito",
      exp: "Fecha de caducidad de la tarjeta de crédito o débito",
      cvc: "Código de seguridad CVC/CVV de la tarjeta",
      country: "País",
      zip: "Código postal",
      linkEmail: "Dirección de correo electrónico",
      linkCode: "Código de verificación",
    },
    placeholders: {
      cardElement: "Número de tarjeta",
      cardPayment: "1234 1234 1234 1234",
      exp: "MM / AA",
      cvc: "CVC",
      zipCard: "Código postal",
      linkEmail: "correo@ejemplo.com",
      linkCode: "000000",
    },
    wallet: {
      applePayReady: "Apple Pay seleccionado. Confirma el pago para continuar.",
      googlePayReady: "Google Pay seleccionado. Confirma el pago para continuar.",
      linkHint: "Paga más rápido con Link.",
      sheetTitleApplePay: "Apple Pay",
      sheetTitleGooglePay: "Google Pay",
      sheetTitleLink: "Verificación de Link",
      approve: "Aprobar",
      cancel: "Cancelar",
      decline: "Rechazar tarjeta",
      otpFail: "Fallar código de verificación",
    },
    errors: {
      incomplete_number: "El número de tu tarjeta está incompleto.",
      invalid_number: "El número de tu tarjeta no es válido.",
      incomplete_expiry: "La fecha de caducidad de tu tarjeta está incompleta.",
      invalid_expiry_month: "El mes de caducidad de tu tarjeta no es válido.",
      invalid_expiry_year_past: "El año de caducidad de tu tarjeta ya pasó.",
      incomplete_cvc: "El código de seguridad de tu tarjeta está incompleto.",
      invalid_cvc: "El código de seguridad de tu tarjeta no es válido.",
      incomplete_zip: "Tu código postal está incompleto.",
      incomplete_email: "Tu dirección de correo electrónico está incompleta.",
      invalid_email: "Tu dirección de correo electrónico no es válida.",
      wallet_canceled: "Se canceló el pago.",
      link_canceled: "Se canceló el pago con Link.",
      link_otp_failed: "El código de verificación que ingresaste es incorrecto.",
    },
  },
}
