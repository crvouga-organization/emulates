# TMDB API v3 subset — operation support

Generated from `openapi.yaml`; do not edit by hand.

- operations in spec: **22**
- supported by the emulator: **22**
- parity enabled: **21**

| operationId | route | emulator | parity | notes |
| --- | --- | --- | --- | --- |
| `GetConfiguration` | `GET /3/configuration` | ✅ supported | ✅ |  |
| `SearchMovie` | `GET /3/search/movie` | ✅ supported | ✅ |  |
| `SearchTv` | `GET /3/search/tv` | ✅ supported | ✅ |  |
| `SearchMulti` | `GET /3/search/multi` | ✅ supported | ✅ |  |
| `DiscoverMovie` | `GET /3/discover/movie` | ✅ supported | ✅ |  |
| `MoviePopular` | `GET /3/movie/popular` | ✅ supported | ✅ |  |
| `MovieTopRated` | `GET /3/movie/top_rated` | ✅ supported | ✅ |  |
| `MovieNowPlaying` | `GET /3/movie/now_playing` | ✅ supported | ✅ |  |
| `MovieUpcoming` | `GET /3/movie/upcoming` | ✅ supported | ✅ |  |
| `TrendingMovies` | `GET /3/trending/movie/{time_window}` | ✅ supported | ✅ |  |
| `GenreMovieList` | `GET /3/genre/movie/list` | ✅ supported | ✅ |  |
| `GenreTvList` | `GET /3/genre/tv/list` | ✅ supported | ✅ |  |
| `GetMovie` | `GET /3/movie/{movie_id}` | ✅ supported | ✅ |  |
| `GetMovieVideos` | `GET /3/movie/{movie_id}/videos` | ✅ supported | ✅ |  |
| `GetMovieCredits` | `GET /3/movie/{movie_id}/credits` | ✅ supported | ✅ |  |
| `GetMovieImages` | `GET /3/movie/{movie_id}/images` | ✅ supported | ✅ |  |
| `GetMovieSimilar` | `GET /3/movie/{movie_id}/similar` | ✅ supported | ✅ |  |
| `GetMovieRecommendations` | `GET /3/movie/{movie_id}/recommendations` | ✅ supported | ✅ |  |
| `GetMovieReleaseDates` | `GET /3/movie/{movie_id}/release_dates` | ✅ supported | ✅ |  |
| `GetPerson` | `GET /3/person/{person_id}` | ✅ supported | ✅ |  |
| `GetTv` | `GET /3/tv/{series_id}` | ✅ supported | ✅ |  |
| `GetImage` | `GET /__admin/blobs/t/p/{size}/{file_path}` | ✅ supported | ❌ disabled | Local placeholder bytes standing in for the TMDB image CDN |
