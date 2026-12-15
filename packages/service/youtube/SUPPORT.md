# YouTube Data API v3 subset — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **5**
- supported by the emulator: **5**
- parity enabled: **3**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `SearchList` | `GET /youtube/v3/search` | ✅ supported | ✅ |  |
| `VideosList` | `GET /youtube/v3/videos` | ✅ supported | ✅ |  |
| `ChannelsList` | `GET /youtube/v3/channels` | ✅ supported | ✅ |  |
| `GetVideoThumbnail` | `GET /__admin/blobs/vi/{video_id}/{file}` | ✅ supported | ❌ disabled | Local synthetic image bytes standing in for the thumbnail CDN |
| `GetChannelThumbnail` | `GET /__admin/blobs/ch/{channel_id}/{file}` | ✅ supported | ❌ disabled | Local synthetic image bytes standing in for the avatar CDN |
