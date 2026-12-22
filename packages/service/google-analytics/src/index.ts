export {
  credential,
  GOOGLE_ANALYTICS_NAMESPACE,
  GoogleAnalyticsAPI,
} from "./api.js"
export {
  corsMethodsFor,
  corsPreflightResponse,
  stripNamespacePrefix,
  withCorsHeaders,
} from "./cors.js"
export {
  decodeCollectHit,
  decodeCollectRequest,
  decodeConsentParams,
  decodeGA4Item,
  decodeMpConsent,
  extractGclidFromUrl,
  parseGaClientId,
  parseGlClientId,
  validateMeasurementProtocol,
} from "./decoder.js"
export * from "./generated/openapi.js"
export { buildGtagScript } from "./gtag.js"
export {
  createRuntime,
  GOOGLE_ANALYTICS_PRESETS,
  type GoogleAnalyticsRuntime,
  type GoogleAnalyticsRuntimeOptions,
} from "./runtime.js"
export type {
  ConsentState,
  ConsentStatus,
  GA4Event,
  GA4Item,
  GoogleAdsConversion,
  MeasurementProtocolPayload,
  ValidationMessage,
} from "./state.js"
