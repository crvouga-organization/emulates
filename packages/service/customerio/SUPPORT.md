# Customer.io CDP, Track v1 and App API (emulates subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **47**
- supported by the emulator: **47**
- parity enabled: **47**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `TrackUpsertCustomer` | `PUT /api/v1/customers/{identifier}` | ✅ supported | ⚠️ unsafe (opt-in) | Best guess from the Track v1 reference, not oracle-verified (#1296). |
| `TrackCustomerEvent` | `POST /api/v1/customers/{identifier}/events` | ✅ supported | ⚠️ unsafe (opt-in) | Best guess from the Track v1 reference, not oracle-verified (#1296). |
| `ListMessages` | `GET /v1/messages` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `TransactionalMessages` | `GET /v1/transactional/{transactional_id}/messages` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetArchivedMessage` | `GET /v1/messages/{message_id}/archived_message` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `CampaignMetrics` | `GET /v1/campaigns/{campaign_id}/metrics` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `CampaignJourneyMetrics` | `GET /v1/campaigns/{campaign_id}/journey_metrics` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetNewsletterMetrics` | `GET /v1/newsletters/{newsletter_id}/metrics` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetPeopleEmail` | `GET /v1/customers` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetPersonMessages` | `GET /v1/customers/{customer_id}/messages` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetPersonActivities` | `GET /v1/customers/{customer_id}/activities` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `ListActivities` | `GET /v1/activities` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetPersonSubscriptionPreferences` | `GET /v1/customers/{customer_id}/subscription_preferences` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `ListSegments` | `GET /v1/segments` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetPersonSegments` | `GET /v1/customers/{customer_id}/segments` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetSegmentCount` | `GET /v1/segments/{segment_id}/customer_count` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetSegmentMembership` | `GET /v1/segments/{segment_id}/membership` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetCampaign` | `GET /v1/campaigns/{campaign_id}` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `ListCampaignActions` | `GET /v1/campaigns/{campaign_id}/actions` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetCampaignAction` | `GET /v1/campaigns/{campaign_id}/actions/{action_id}` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetNewsletter` | `GET /v1/newsletters/{newsletter_id}` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `ListNewsletterVariants` | `GET /v1/newsletters/{newsletter_id}/contents` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `GetNewsletterVariant` | `GET /v1/newsletters/{newsletter_id}/contents/{content_id}` | ✅ supported | ✅ | Based on the Customer.io App API v1 reference, not live verified. |
| `CdpIdentify` | `POST /v1/identify` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `CdpTrack` | `POST /v1/track` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `CdpBatch` | `POST /v1/batch` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `SendEmail` | `POST /v1/send/email` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `SendSms` | `POST /v1/send/sms` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `SendPush` | `POST /v1/send/push` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `SendInboxMessage` | `POST /v1/send/inbox_message` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListTransactionalMessages` | `GET /v1/transactional` | ✅ supported | ✅ |  |
| `GetTransactionalMessage` | `GET /v1/transactional/{transactional_id}` | ✅ supported | ✅ |  |
| `GetCustomerAttributes` | `GET /v1/customers/{customer_id}/attributes` | ✅ supported | ✅ |  |
| `ListOptOuts` | `GET /v1/optouts` | ✅ supported | ✅ |  |
| `GetCustomerOptOuts` | `GET /v1/customers/{customer_id}/optouts` | ✅ supported | ✅ |  |
| `GetMessage` | `GET /v1/messages/{message_id}` | ✅ supported | ✅ |  |
| `ListReportingWebhooks` | `GET /v1/reporting_webhooks` | ✅ supported | ✅ | Best guess from vendor docs, not oracle-verified. |
| `ListSubscriptionTopics` | `GET /v1/subscription_topics` | ✅ supported | ✅ | Best guess from vendor docs, not oracle-verified. |
| `ExportCustomers` | `POST /v1/exports/customers` | ✅ supported | ⚠️ unsafe (opt-in) | Best guess from vendor docs, not oracle-verified. |
| `GetExport` | `GET /v1/exports/{export_id}` | ✅ supported | ✅ | Best guess from vendor docs, not oracle-verified. |
| `DownloadExport` | `GET /v1/exports/{export_id}/download` | ✅ supported | ✅ | Best guess from vendor docs, not oracle-verified. |
| `ListSnippets` | `GET /v1/snippets` | ✅ supported | ✅ | Best guess from vendor docs, not oracle-verified. |
| `ListCampaigns` | `GET /v1/campaigns` | ✅ supported | ✅ | Best guess from vendor docs, not oracle-verified. |
| `ListNewsletters` | `GET /v1/newsletters` | ✅ supported | ✅ | Best guess from vendor docs, not oracle-verified. |
| `ListSenderIdentities` | `GET /v1/sender_identities` | ✅ supported | ✅ | Best guess from vendor docs, not oracle-verified. |
| `FollowClick` | `GET /click/{linkId}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ReportClick` | `POST /click/{linkId}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
