# Google Calendar v3 + Google OAuth (Mockingbird subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **13**
- supported by the emulator: **13**
- parity enabled: **13**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `OAuthToken` | `POST /token` | ✅ supported | ✅ |  |
| `OAuthRevoke` | `POST /revoke` | ✅ supported | ✅ |  |
| `UserInfo` | `GET /oauth2/v3/userinfo` | ✅ supported | ✅ |  |
| `CalendarListList` | `GET /calendar/v3/users/me/calendarList` | ✅ supported | ✅ |  |
| `CalendarsInsert` | `POST /calendar/v3/calendars` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `EventsList` | `GET /calendar/v3/calendars/{calendarId}/events` | ✅ supported | ✅ | Bounded DAILY/WEEKLY expansion, zoned times, attendee and tag filters, and timeRangeEmpty — best guess, not oracle-verified. |
| `EventsInsert` | `POST /calendar/v3/calendars/{calendarId}/events` | ✅ supported | ⚠️ unsafe (opt-in) | Time and address validation, guest permissions and scripted Meet — best guess, not oracle-verified. |
| `EventsGet` | `GET /calendar/v3/calendars/{calendarId}/events/{eventId}` | ✅ supported | ✅ |  |
| `EventsUpdate` | `PUT /calendar/v3/calendars/{calendarId}/events/{eventId}` | ✅ supported | ⚠️ unsafe (opt-in) | Time and address validation, guest permissions, If-Match and scripted Meet — best guess, not oracle-verified. |
| `EventsDelete` | `DELETE /calendar/v3/calendars/{calendarId}/events/{eventId}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `EventsPatch` | `PATCH /calendar/v3/calendars/{calendarId}/events/{eventId}` | ✅ supported | ⚠️ unsafe (opt-in) | Field clearing, If-Match and scripted Meet — best guess, not oracle-verified. |
| `EventsWatch` | `POST /calendar/v3/calendars/{calendarId}/events/watch` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ChannelsStop` | `POST /calendar/v3/channels/stop` | ✅ supported | ⚠️ unsafe (opt-in) |  |
