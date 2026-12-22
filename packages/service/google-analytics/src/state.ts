/** Decoded consent state carried by GA4 (`gcs`/`gcd` or MP `consent`) and Google Ads hits. */
export type ConsentStatus = "granted" | "denied"

export interface ConsentState {
  ad_storage?: ConsentStatus
  analytics_storage?: ConsentStatus
  ad_user_data?: ConsentStatus
  ad_personalization?: ConsentStatus
  raw_gcs?: string
  raw_gcd?: string
}

/** Decoded ecommerce item from GA4 `pr1`..`prN` parameters or Measurement Protocol `items`. */
export interface GA4Item {
  item_id?: string
  item_name?: string
  affiliation?: string
  coupon?: string
  discount?: number
  index?: number
  item_brand?: string
  item_category?: string
  item_category2?: string
  item_category3?: string
  item_category4?: string
  item_category5?: string
  item_list_id?: string
  item_list_name?: string
  item_variant?: string
  location_id?: string
  price?: number
  quantity?: number
  [key: string]: string | number | boolean | undefined
}

/** Decoded GA4 event stored by `/g/collect` or `/mp/collect`. */
export interface GA4Event {
  id: string
  source: "g_collect" | "mp_collect"
  measurementId: string
  clientId?: string
  sessionId?: string
  userId?: string
  eventName: string
  pageLocation?: string
  pageTitle?: string
  value?: number
  currency?: string
  items?: GA4Item[]
  params: Record<string, unknown>
  consent?: ConsentState
  gclid?: string
  nonPersonalizedAds?: boolean
  timestampMicros?: number
  receivedAt: number
}

/** Recorded Google Ads conversion hit from `/pagead/viewthroughconversion/{id}/` or `/pagead/conversion/{id}/`. */
export interface GoogleAdsConversion {
  id: string
  conversionId: string
  kind: "viewthroughconversion" | "conversion"
  label?: string
  value?: number
  currency?: string
  transactionId?: string
  gclid?: string
  url?: string
  consent?: ConsentState
  query: Record<string, string>
  receivedAt: number
}

/** Measurement Protocol debug validation message. */
export interface ValidationMessage {
  fieldPath: string
  description: string
  validationCode: string
}

/** Measurement Protocol request body. */
export interface MeasurementProtocolPayload {
  client_id?: string
  app_instance_id?: string
  user_id?: string
  timestamp_micros?: number
  non_personalized_ads?: boolean
  consent?: {
    ad_user_data?: string
    ad_personalization?: string
    ad_storage?: string
    analytics_storage?: string
  }
  events?: Array<{
    name?: string
    params?: Record<string, unknown>
  }>
}
