# Intercom REST API 2.11 (Mockingbird subset) — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **26**
- supported by the emulator: **26**
- parity enabled: **25**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `SearchContacts` | `POST /contacts/search` | ✅ supported | ✅ |  |
| `ListContacts` | `GET /contacts` | ✅ supported | ✅ |  |
| `CreateContact` | `POST /contacts` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetContact` | `GET /contacts/{contact_id}` | ✅ supported | ✅ |  |
| `UpdateContact` | `PUT /contacts/{contact_id}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListConversations` | `GET /conversations` | ✅ supported | ✅ |  |
| `CreateConversation` | `POST /conversations` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `SearchConversations` | `POST /conversations/search` | ✅ supported | ✅ |  |
| `RedactConversationPart` | `POST /conversations/redact` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `GetConversation` | `GET /conversations/{conversation_id}` | ✅ supported | ✅ |  |
| `UpdateConversation` | `PUT /conversations/{conversation_id}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ReplyConversation` | `POST /conversations/{conversation_id}/reply` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ManageConversation` | `POST /conversations/{conversation_id}/parts` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListAdmins` | `GET /admins` | ✅ supported | ✅ |  |
| `GetMe` | `GET /me` | ✅ supported | ✅ |  |
| `ListTags` | `GET /tags` | ✅ supported | ✅ |  |
| `CreateTag` | `POST /tags` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `AttachTagToConversation` | `POST /conversations/{conversation_id}/tags` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `DetachTagFromConversation` | `DELETE /conversations/{conversation_id}/tags/{tag_id}` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListTeams` | `GET /teams` | ✅ supported | ✅ |  |
| `CreateMessage` | `POST /messages` | ✅ supported | ⚠️ unsafe (opt-in) |  |
| `ListMacros` | `GET /macros` | ✅ supported | ✅ |  |
| `GetMacro` | `GET /macros/{id}` | ✅ supported | ✅ |  |
| `SearchCalls` | `POST /calls/search` | ✅ supported | ✅ |  |
| `GetCallRecording` | `GET /calls/{id}/recording` | ✅ supported | ✅ |  |
| `DownloadAttachment` | `GET /__admin/blobs/attachments/{token}` | ✅ supported | ❌ disabled | Local attachment fixture |
