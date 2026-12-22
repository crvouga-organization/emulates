# FirstPromoter API v2 (emulates subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **44**
- supported by the emulator: **43**
- parity enabled: **32**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `TrackSignup` | `POST /v2/track/signup` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListPromoters` | `GET /v2/company/promoters` | ✅ supported | ✅ |  |
| `CreatePromoter` | `POST /v2/company/promoters` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ArchivePromoters` | `POST /v2/company/promoters/archive` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `RestorePromoters` | `POST /v2/company/promoters/restore` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetPromoterReferralLinks` | `GET /v2/company/promoters/{id}/referral_links` | ✅ supported | ✅ |  |
| `PromoterChart` | `GET /v2/company/promoters/{id}/chart_data` | ✅ supported | ✅ |  |
| `PromoterOverview` | `GET /v2/company/promoters/{id}/overview_report` | ✅ supported | ✅ |  |
| `PromoterSources` | `GET /v2/company/promoters/{id}/traffic_sources_report` | ✅ supported | ✅ |  |
| `PromoterUrls` | `GET /v2/company/promoters/{id}/urls_report` | ✅ supported | ✅ |  |
| `GetPromoter` | `GET /v2/company/promoters/{id}` | ✅ supported | ✅ | `find_by=promo_code` matches case-insensitively: best guess from a reporter's live observation (#970), not in the vendor docs and not oracle-verified by us. |
| `UpdatePromoter` | `PUT /v2/company/promoters/{id}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `IframeLogin` | `POST /v2/promoters/iframe_login` | ✅ supported | ✅ |  |
| `ListReferrals` | `GET /v2/company/referrals` | ✅ supported | ✅ |  |
| `GetReferral` | `GET /v2/company/referrals/{id}` | ✅ supported | ✅ |  |
| `ListPayouts` | `GET /v2/company/payouts` | ✅ supported | ✅ |  |
| `PayoutStats` | `GET /v2/company/payouts/stats` | ✅ supported | ✅ |  |
| `PayoutDueStats` | `GET /v2/company/payouts/due_stats` | ✅ supported | ✅ |  |
| `PayoutsByPromoter` | `GET /v2/company/payouts/group_by_promoters` | ✅ supported | ✅ |  |
| `ListCommissions` | `GET /v2/company/commissions` | ✅ supported | ✅ |  |
| `FulfillCommissions` | `POST /v2/company/commissions/mark_fulfilled` | ✅ supported | ⚠️ unsafe (opt-in) | Changed commissions emit commission.updated. Best guess, not oracle-verified (see README). |
| `UnfulfillCommissions` | `POST /v2/company/commissions/mark_unfulfilled` | ✅ supported | ⚠️ unsafe (opt-in) | Changed commissions emit commission.updated. Best guess, not oracle-verified (see README). |
| `DestroyCommissions` | `DELETE /v2/company/commissions/destroy` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `UpdateCommission` | `PUT /v2/company/commissions/{id}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListBatchProcesses` | `GET /v2/company/batch_processes` | ✅ supported | ✅ |  |
| `BatchProcessProgress` | `GET /v2/company/batch_processes/progress` | ✅ supported | ✅ |  |
| `GetBatchProcess` | `GET /v2/company/batch_processes/{id}` | ✅ supported | ✅ |  |
| `TrackRefund` | `POST /v2/track/refund` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `TrackCancellation` | `POST /v2/track/cancellation` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `TrackSale` | `POST /v2/track/sale` | ✅ supported | ⚠️ unsafe (opt-in) | Emits commission.created then commission.updated for auto-approval. Best guess, not oracle-verified (see README). |
| `ListCampaigns` | `GET /v2/company/campaigns` | ✅ supported | ✅ | Best guess from the vendor docs, not oracle-verified (see README). |
| `ListRewards` | `GET /v2/company/rewards` | ✅ supported | ✅ | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1ListPromoters` | `GET /v1/promoters/list` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1ShowPromoter` | `GET /v1/promoters/show` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1CreatePromoter` | `POST /v1/promoters/create` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1UpdatePromoter` | `PUT /v1/promoters/update` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1DeletePromoter` | `DELETE /v1/promoters/delete` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1IframeLogin` | `POST /v1/promoters/iframe_login` | ❌ unsupported | — | Undocumented in the vendor's v1 API reference; use the v2 iframe_login. |
| `V1TrackSignup` | `POST /v1/track/signup` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `V1CampaignsReport` | `GET /v1/reports/campaigns` | ✅ supported | ❌ disabled | Best guess from the vendor docs, not oracle-verified (see README). |
| `GetFprScript` | `GET /fpr.js` | ✅ supported | ❌ disabled | Served from cdn.firstpromoter.com, outside the api.firstpromoter.com parity target. |
| `TrackBrowserEvent` | `POST /tr` | ✅ supported | ❌ disabled | Served from t.firstpromoter.com, outside the api.firstpromoter.com parity target. |
| `TrackRepeatClick` | `POST /rc` | ✅ supported | ❌ disabled | Served from t.firstpromoter.com, outside the api.firstpromoter.com parity target. |
| `GetTrackingDetails` | `POST /get_details` | ✅ supported | ❌ disabled | Served from t.firstpromoter.com, outside the api.firstpromoter.com parity target. |
