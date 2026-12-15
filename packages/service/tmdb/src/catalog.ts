/**
 * Builds the catalog from the Faker vocabulary and the seed, then expands it into TMDB v3
 * response objects. Everything is a pure function of the corpus and the emulator clock's
 * current day: the same inputs give the same bytes.
 */
import {
  type CastEntry,
  COUNTRY_OF_LANGUAGE,
  CREW_JOBS,
  LANGUAGES,
  MOVIE_GENRES,
  type MovieRecord,
  type PersonRecord,
  type ShowRecord,
  TV_GENRES,
} from "./corpus-types.js"
import { CORPUS } from "./generated/corpus.js"
import { hex, token, unit } from "./hash.js"
import {
  between,
  buildSpine,
  createRng,
  isoDay,
  languageOf,
  makeTitle,
  pick,
  type Rng,
  VIDEO_TYPES,
} from "./spine.js"

export { CORPUS, isoDay }

const DAY = 86_400_000
const SEED = CORPUS.seed
const words = CORPUS.words
const word = (pool: string[], index: number | undefined) => pool[index ?? 0] ?? ""
/** "a" or "an" before a word. */
const an = (next: string, capital = false) =>
  `${capital ? "A" : "a"}${/^[aeiou]/i.test(next) ? "n" : ""} ${next}`
export const dayOf = (now: number): number => Math.floor(now / DAY)
export const dayOfIso = (iso: string): number => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY)
/** `p`oster, `b`ackdrop, p`r`ofile, `l`ogo, `s`till: the first letter says the aspect. */
export const imagePath = (kind: "p" | "b" | "r" | "l" | "s", seed: string): string =>
  `/${kind}${token(seed, 15)}.svg`

const genreNames = new Map([...MOVIE_GENRES, ...TV_GENRES].map((g) => [g.id, g.name]))
const genreObjects = (ids: number[]) => ids.map((id) => ({ id, name: genreNames.get(id) ?? "" }))

const round3 = (value: number) => Math.round(value * 1000) / 1000
const float = (rng: Rng, min: number, max: number) => round3(min + rng() * (max - min))
const sample = <T>(rng: Rng, list: readonly T[], min: number, max: number): T[] => {
  const copy = [...list]
  for (let index = copy.length - 1; index > 0; index--) {
    const other = between(rng, 0, index)
    ;[copy[index], copy[other]] = [copy[other] as T, copy[index] as T]
  }
  return copy.slice(0, between(rng, min, max))
}
const index = (rng: Rng, pool: readonly unknown[]) => between(rng, 0, pool.length - 1)
const uniqueId = (rng: Rng, seen: Set<number>, min: number, max: number) => {
  let id = between(rng, min, max)
  while (seen.has(id)) id = between(rng, min, max)
  seen.add(id)
  return id
}
const dayOfDate = (year: number, month: number, date: number) =>
  Date.UTC(year, month - 1, date) / DAY
const plotIndexes = (rng: Rng) => [
  between(rng, 0, 3),
  index(rng, words.places),
  index(rng, words.adjectives),
  index(rng, words.nouns),
  index(rng, words.firstNames),
  index(rng, words.lastNames),
  index(rng, words.jobs),
  index(rng, words.verbs),
  index(rng, words.nouns),
  index(rng, words.adjectives),
]

const DEPARTMENTS: readonly (readonly [string, number])[] = [
  ["Acting", 118],
  ["Directing", 12],
  ["Writing", 10],
  ["Production", 4],
  ["Sound", 3],
  ["Camera", 3],
]
const buildPeople = (): PersonRecord[] => {
  const rng = createRng(`people:${SEED}`)
  const departments = sample(
    rng,
    DEPARTMENTS.flatMap(([name, count]) => Array<string>(count).fill(name)),
    150,
    150,
  )
  const ids = new Set<number>(),
    names = new Set<string>()
  return departments.map((dept) => {
    const id = uniqueId(rng, ids, 10_000, 4_999_999)
    const female = rng() < 0.5
    let name = ""
    while (!name || names.has(name))
      name = `${pick(rng, female ? words.femaleNames : words.maleNames)} ${pick(rng, words.lastNames)}`
    names.add(name)
    const born = between(rng, dayOfDate(1936, 1, 1), dayOfDate(2006, 12, 31))
    const died = born < dayOfDate(1950, 1, 1) && rng() < 0.4
    return {
      id,
      name,
      gender: female ? 1 : 2,
      dept,
      birthday: isoDay(born),
      deathday: died ? isoDay(between(rng, dayOfDate(2005, 1, 1), dayOfDate(2025, 12, 31))) : null,
      place: index(rng, words.places),
      pop: float(rng, 0.6, 90),
      bio: [
        between(rng, 0, 2),
        index(rng, words.adjectives),
        index(rng, words.nouns),
        index(rng, words.adjectives),
      ],
    }
  })
}
export const people: PersonRecord[] = buildPeople()
const inDepartment = (department: string) =>
  people.flatMap((person, position) => (person.dept === department ? [position] : []))
const actors = inDepartment("Acting")
const castOf = (rng: Rng, min: number, max: number): CastEntry[] =>
  sample(rng, actors, min, max).map((person) => [
    person,
    index(rng, words.firstNames),
    index(rng, words.lastNames),
  ])

const spine = buildSpine(words, SEED)
export const movies: MovieRecord[] = spine.map((entry) => {
  const rng = createRng(`movie:${SEED}:${entry.id}`)
  const current = typeof entry.date === "number"
  const unreleased = current && Number(entry.date) > 0
  const budget = between(rng, 0, 250) * 1_000_000
  return {
    id: entry.id,
    title: entry.title,
    lang: entry.lang,
    date: entry.date,
    runtime: between(rng, 78, 172),
    genres: sample(rng, MOVIE_GENRES, 1, 3).map((genre) => genre.id),
    pop: float(rng, current ? 40 : 0.6, current ? 900 : 180),
    vote: unreleased ? 0 : float(rng, 3.8, 8.9),
    votes: unreleased ? 0 : between(rng, current ? 0 : 20, current ? 1_500 : 32_000),
    budget,
    revenue: unreleased || budget === 0 ? 0 : Math.round(budget * (0.2 + rng() * 6.3)),
    cert: pick(rng, ["G", "PG", "PG-13", "PG-13", "R", "R", "NR"]),
    plot: plotIndexes(rng),
    tag: [
      between(rng, 0, 3),
      index(rng, words.nouns),
      index(rng, words.adjectives),
      index(rng, words.nouns),
    ],
    companies: sample(
      rng,
      words.companies.map((_, position) => position),
      1,
      3,
    ),
    cast: castOf(rng, 4, 9),
    crew: CREW_JOBS.map(({ department }, job) => {
      const pool = inDepartment(department)
      return [pick(rng, pool.length > 0 ? pool : actors), job]
    }),
    videos: entry.videos,
  }
})
const buildShows = (): ShowRecord[] => {
  const rng = createRng(`tv:${SEED}`)
  const ids = new Set<number>(),
    titles = new Set(movies.map((movie) => movie.title))
  return Array.from({ length: 40 }, () => {
    const id = uniqueId(rng, ids, 1_000, 299_999)
    let name = makeTitle(rng, words)
    while (titles.has(name)) name = makeTitle(rng, words)
    titles.add(name)
    const first = between(rng, dayOfDate(1990, 1, 1), dayOfDate(2025, 6, 30))
    const last = between(rng, first, dayOfDate(2025, 12, 31))
    return {
      id,
      name,
      lang: languageOf(rng),
      date: isoDay(first),
      lastDate: isoDay(last),
      genres: sample(rng, TV_GENRES, 1, 2).map((genre) => genre.id),
      seasons: Array.from({ length: between(rng, 1, 7) }, () => between(rng, 6, 22)),
      ended: rng() < 0.5,
      pop: float(rng, 0.6, 400),
      vote: float(rng, 4.5, 8.9),
      votes: between(rng, 5, 12_000),
      plot: plotIndexes(rng),
      networks: [index(rng, words.networks)],
      cast: castOf(rng, 3, 6),
      creators: sample(rng, actors, 1, 2),
    }
  })
}
export const shows: ShowRecord[] = buildShows()
export const movieById = new Map(movies.map((movie) => [movie.id, movie]))
export const personById = new Map(people.map((person) => [person.id, person]))
export const showById = new Map(shows.map((show) => [show.id, show]))

export const releaseDay = (movie: MovieRecord, today: number): number =>
  typeof movie.date === "number" ? today + movie.date : dayOfIso(movie.date)
export const releaseDate = (movie: MovieRecord, today: number): string =>
  isoDay(releaseDay(movie, today))

const plotText = (plot: number[]) => {
  const place = word(words.places, plot[1])
  const adjective = word(words.adjectives, plot[2])
  const noun = word(words.nouns, plot[3])
  const hero = `${word(words.firstNames, plot[4])} ${word(words.lastNames, plot[5])}`
  const job = word(words.jobs, plot[6])
  const verb = word(words.verbs, plot[7])
  const other = word(words.nouns, plot[8])
  const second = word(words.adjectives, plot[9])
  switch (plot[0]) {
    case 1:
      return `When ${an(adjective)} ${noun} turns up in ${place}, ${hero} sets out to ${verb} the truth about the ${other}.`
    case 2:
      return `${hero} never meant to ${verb} anything. Then ${an(adjective)} ${noun} arrives in ${place}, and the ${second} ${other} follows.`
    case 3:
      return `${an(adjective, true)} ${job} named ${hero} has one week to ${verb} the ${noun} of ${place} while the ${second} ${other} closes in.`
    default:
      return `In ${place}, ${hero}, ${an(adjective)} ${job}, must ${verb} the ${noun} before the ${second} ${other} is lost for good.`
  }
}
const taglineText = (tag: number[]) => {
  const noun = word(words.nouns, tag[1])
  const adjective = word(words.adjectives, tag[2])
  const other = word(words.nouns, tag[3])
  switch (tag[0]) {
    case 1:
      return `The ${noun} is only the beginning.`
    case 2:
      return `Some ${other}s should stay ${adjective}.`
    case 3:
      return `No ${noun} stays ${adjective} forever.`
    default:
      return `Every ${noun} has a price.`
  }
}
const ROLE: Record<string, string> = {
  Acting: "actor",
  Directing: "director",
  Writing: "screenwriter",
  Production: "producer",
  Sound: "composer",
  Camera: "cinematographer",
}
const biography = (person: PersonRecord) => {
  const role = ROLE[person.dept] ?? "filmmaker"
  const place = word(words.places, person.place)
  const adjective = word(words.adjectives, person.bio[1])
  const noun = word(words.nouns, person.bio[2])
  const second = word(words.adjectives, person.bio[3])
  switch (person.bio[0]) {
    case 1:
      return `Born in ${place}, ${person.name} is ${an(role)} whose ${adjective} style and fondness for the ${noun} have drawn a loyal following.`
    case 2:
      return `${person.name} is ${an(role)} from ${place}. Critics describe the work as ${adjective} and ${second}.`
    default:
      return `${person.name} is ${an(adjective)} ${role} from ${place}, known for work that returns again and again to the ${noun}.`
  }
}

export const overview = (movie: MovieRecord | ShowRecord): string => plotText(movie.plot)
export const posterPath = (movie: MovieRecord) => imagePath("p", `movie:${movie.id}:poster:0`)
export const backdropPath = (movie: MovieRecord) => imagePath("b", `movie:${movie.id}:backdrop:0`)
export const profilePath = (person: PersonRecord) => imagePath("r", `person:${person.id}`)
const showPoster = (show: ShowRecord) => imagePath("p", `tv:${show.id}:poster`)
const showBackdrop = (show: ShowRecord) => imagePath("b", `tv:${show.id}:backdrop`)

export const movieListItem = (movie: MovieRecord, today: number) => ({
  adult: false,
  backdrop_path: backdropPath(movie),
  genre_ids: movie.genres,
  id: movie.id,
  original_language: movie.lang,
  original_title: movie.title,
  overview: overview(movie),
  popularity: movie.pop,
  poster_path: posterPath(movie),
  release_date: releaseDate(movie, today),
  title: movie.title,
  video: false,
  vote_average: movie.vote,
  vote_count: movie.votes,
})
const company = (index: number) => ({
  id: 1_000 + index,
  logo_path: imagePath("l", `company:${index}`),
  name: word(words.companies, index),
  origin_country: "US",
})
const imdbId = (kind: string, id: number) =>
  `${kind}${String(Math.floor(unit(`imdb:${kind}:${id}`) * 9_000_000) + 1_000_000)}`
const status = (movie: MovieRecord, today: number) => {
  const until = releaseDay(movie, today) - today
  return until <= 0 ? "Released" : until <= 30 ? "Post Production" : "In Production"
}
export const movieDetails = (movie: MovieRecord, today: number) => {
  const country = COUNTRY_OF_LANGUAGE[movie.lang] ?? { code: "US", name: "United States" }
  const language = LANGUAGES.find((each) => each.code === movie.lang)
  return {
    adult: false,
    backdrop_path: backdropPath(movie),
    belongs_to_collection: null,
    budget: movie.budget,
    genres: genreObjects(movie.genres),
    homepage: "",
    id: movie.id,
    imdb_id: imdbId("tt", movie.id),
    origin_country: [country.code],
    original_language: movie.lang,
    original_title: movie.title,
    overview: overview(movie),
    popularity: movie.pop,
    poster_path: posterPath(movie),
    production_companies: movie.companies.map(company),
    production_countries: [{ iso_3166_1: country.code, name: country.name }],
    release_date: releaseDate(movie, today),
    revenue: movie.revenue,
    runtime: movie.runtime,
    spoken_languages: language
      ? [{ english_name: language.english, iso_639_1: language.code, name: language.name }]
      : [],
    status: status(movie, today),
    tagline: taglineText(movie.tag),
    title: movie.title,
    video: false,
    vote_average: movie.vote,
    vote_count: movie.votes,
  }
}
const personCredit = (person: PersonRecord) => ({
  adult: false,
  gender: person.gender,
  id: person.id,
  known_for_department: person.dept,
  name: person.name,
  original_name: person.name,
  popularity: person.pop,
  profile_path: profilePath(person),
})
export const movieCredits = (movie: MovieRecord) => ({
  id: movie.id,
  cast: movie.cast.flatMap(([index, first, last], order) => {
    const person = people[index]
    if (!person) return []
    return [
      {
        ...personCredit(person),
        cast_id: order + 1,
        character: `${word(words.firstNames, first)} ${word(words.lastNames, last)}`,
        credit_id: hex(`credit:${movie.id}:cast:${order}`),
        order,
      },
    ]
  }),
  crew: movie.crew.flatMap(([index, job], order) => {
    const person = people[index]
    const role = CREW_JOBS[job]
    if (!person || !role) return []
    return [
      {
        ...personCredit(person),
        credit_id: hex(`credit:${movie.id}:crew:${order}`),
        department: role.department,
        job: role.job,
      },
    ]
  }),
})
const timestamp = (day: number, seconds: number) =>
  new Date(day * DAY + seconds * 1000).toISOString()
export const movieVideos = (movie: MovieRecord, today: number) => {
  const released = releaseDay(movie, today)
  const country = COUNTRY_OF_LANGUAGE[movie.lang]?.code ?? "US"
  return {
    id: movie.id,
    results: movie.videos.map((video) => ({
      iso_639_1: movie.lang,
      iso_3166_1: country,
      name: video.name,
      key: video.key,
      site: "YouTube",
      size: 1080,
      type: VIDEO_TYPES[video.type] ?? "Trailer",
      official: video.official,
      published_at: timestamp(released + video.day, video.second),
      id: hex(`video:${video.key}`),
    })),
  }
}
const image = (kind: "p" | "b" | "l", seed: string, language: string | null) => {
  const [width, height] = kind === "p" ? [2000, 3000] : kind === "b" ? [1920, 1080] : [500, 200]
  return {
    aspect_ratio: Math.round((width / height) * 1000) / 1000,
    height,
    iso_639_1: language,
    file_path: imagePath(kind, seed),
    vote_average: Math.round(unit(`vote:${seed}`) * 10_000) / 1000,
    vote_count: Math.floor(unit(`votes:${seed}`) * 40),
    width,
  }
}
export const movieImages = (movie: MovieRecord) => {
  const count = (kind: string) => 1 + Math.floor(unit(`${kind}:${movie.id}`) * 3)
  return {
    id: movie.id,
    backdrops: Array.from({ length: count("backdrops") }, (_, n) =>
      image("b", `movie:${movie.id}:backdrop:${n}`, null),
    ),
    logos: [image("l", `movie:${movie.id}:logo:0`, movie.lang)],
    posters: Array.from({ length: count("posters") }, (_, n) =>
      image("p", `movie:${movie.id}:poster:${n}`, movie.lang),
    ),
  }
}
export const releaseDates = (movie: MovieRecord, today: number) => {
  const released = releaseDay(movie, today)
  const at = (day: number) => `${isoDay(day)}T00:00:00.000Z`
  const entry = (type: number, day: number) => ({
    certification: movie.cert === "NR" ? "" : movie.cert,
    descriptors: [],
    iso_639_1: "",
    note: "",
    release_date: at(day),
    type,
  })
  const home = COUNTRY_OF_LANGUAGE[movie.lang]?.code ?? "US"
  const results = [
    { iso_3166_1: "US", release_dates: [entry(3, released), entry(4, released + 45)] },
  ]
  if (home !== "US") results.unshift({ iso_3166_1: home, release_dates: [entry(3, released - 14)] })
  return { id: movie.id, results }
}

const shared = (a: number[], b: number[]) => a.filter((id) => b.includes(id)).length
/** Movies sharing the most genres, then the closest popularity. */
export const similarMovies = (movie: MovieRecord): MovieRecord[] =>
  movies
    .filter((other) => other.id !== movie.id && shared(other.genres, movie.genres) > 0)
    .sort(
      (a, b) =>
        shared(b.genres, movie.genres) - shared(a.genres, movie.genres) ||
        Math.abs(a.pop - movie.pop) - Math.abs(b.pop - movie.pop) ||
        a.id - b.id,
    )
/** Well-rated movies with the same lead genre or a shared cast member. */
export const recommendedMovies = (movie: MovieRecord): MovieRecord[] => {
  const castOf = (each: MovieRecord) => each.cast.map(([index]) => index)
  const cast = castOf(movie)
  return movies
    .filter(
      (other) =>
        other.id !== movie.id &&
        (other.genres[0] === movie.genres[0] || castOf(other).some((id) => cast.includes(id))),
    )
    .sort(
      (a, b) =>
        b.vote * Math.log10(b.votes + 10) - a.vote * Math.log10(a.votes + 10) || a.id - b.id,
    )
}

export const personListItem = (person: PersonRecord, today: number) => ({
  adult: false,
  gender: person.gender,
  id: person.id,
  known_for_department: person.dept,
  name: person.name,
  original_name: person.name,
  popularity: person.pop,
  profile_path: profilePath(person),
  known_for: creditedMovies(person)
    .slice(0, 3)
    .map(({ movie }) => ({ ...movieListItem(movie, today), media_type: "movie" })),
})
const creditedMovies = (person: PersonRecord) => {
  const index = people.indexOf(person)
  return movies
    .flatMap((movie) => {
      const cast = movie.cast.findIndex(([each]) => each === index)
      const crew = movie.crew.filter(([each]) => each === index)
      return cast >= 0 || crew.length > 0 ? [{ movie, cast, crew }] : []
    })
    .sort((a, b) => b.movie.pop - a.movie.pop || a.movie.id - b.movie.id)
}
export const personDetails = (person: PersonRecord) => ({
  adult: false,
  also_known_as: [],
  biography: biography(person),
  birthday: person.birthday,
  deathday: person.deathday,
  gender: person.gender,
  homepage: null,
  id: person.id,
  imdb_id: imdbId("nm", person.id),
  known_for_department: person.dept,
  name: person.name,
  place_of_birth: word(words.places, person.place),
  popularity: person.pop,
  profile_path: profilePath(person),
})
export const personMovieCredits = (person: PersonRecord, today: number) => {
  const credited = creditedMovies(person)
  return {
    id: person.id,
    cast: credited.flatMap(({ movie, cast }) => {
      const entry = movie.cast[cast]
      if (!entry) return []
      return [
        {
          ...movieListItem(movie, today),
          character: `${word(words.firstNames, entry[1])} ${word(words.lastNames, entry[2])}`,
          credit_id: hex(`credit:${movie.id}:cast:${cast}`),
          order: cast,
        },
      ]
    }),
    crew: credited.flatMap(({ movie, crew }) =>
      crew.map(([, job]) => ({
        ...movieListItem(movie, today),
        credit_id: hex(`credit:${movie.id}:crew:${movie.crew.findIndex(([, j]) => j === job)}`),
        department: CREW_JOBS[job]?.department ?? "Crew",
        job: CREW_JOBS[job]?.job ?? "Crew",
      })),
    ),
  }
}

export const tvListItem = (show: ShowRecord) => ({
  adult: false,
  backdrop_path: showBackdrop(show),
  genre_ids: show.genres,
  id: show.id,
  origin_country: [COUNTRY_OF_LANGUAGE[show.lang]?.code ?? "US"],
  original_language: show.lang,
  original_name: show.name,
  overview: overview(show),
  popularity: show.pop,
  poster_path: showPoster(show),
  first_air_date: show.date,
  name: show.name,
  vote_average: show.vote,
  vote_count: show.votes,
})
export const tvDetails = (show: ShowRecord) => {
  const country = COUNTRY_OF_LANGUAGE[show.lang] ?? { code: "US", name: "United States" }
  const language = LANGUAGES.find((each) => each.code === show.lang)
  const first = dayOfIso(show.date)
  const span = Math.max(1, dayOfIso(show.lastDate) - first)
  return {
    adult: false,
    backdrop_path: showBackdrop(show),
    created_by: show.creators.flatMap((index) => {
      const person = people[index]
      return person
        ? [
            {
              id: person.id,
              credit_id: hex(`creator:${show.id}:${person.id}`),
              name: person.name,
              original_name: person.name,
              gender: person.gender,
              profile_path: profilePath(person),
            },
          ]
        : []
    }),
    episode_run_time: [],
    first_air_date: show.date,
    genres: genreObjects(show.genres),
    homepage: "",
    id: show.id,
    in_production: !show.ended,
    languages: [show.lang],
    last_air_date: show.lastDate,
    name: show.name,
    networks: show.networks.map((index) => ({
      id: 2_000 + index,
      logo_path: imagePath("l", `network:${index}`),
      name: word(words.networks, index),
      origin_country: country.code,
    })),
    number_of_episodes: show.seasons.reduce((sum, count) => sum + count, 0),
    number_of_seasons: show.seasons.length,
    origin_country: [country.code],
    original_language: show.lang,
    original_name: show.name,
    overview: overview(show),
    popularity: show.pop,
    poster_path: showPoster(show),
    production_companies: [],
    production_countries: [{ iso_3166_1: country.code, name: country.name }],
    seasons: show.seasons.map((episodes, index) => ({
      air_date: isoDay(first + Math.floor((span * index) / show.seasons.length)),
      episode_count: episodes,
      id: show.id * 100 + index + 1,
      name: `Season ${index + 1}`,
      overview: "",
      poster_path: imagePath("p", `tv:${show.id}:season:${index + 1}`),
      season_number: index + 1,
      vote_average: show.vote,
    })),
    spoken_languages: language
      ? [{ english_name: language.english, iso_639_1: language.code, name: language.name }]
      : [],
    status: show.ended ? "Ended" : "Returning Series",
    tagline: "",
    type: "Scripted",
    vote_average: show.vote,
    vote_count: show.votes,
  }
}
export const tvCredits = (show: ShowRecord) => ({
  id: show.id,
  cast: show.cast.flatMap(([index, first, last], order) => {
    const person = people[index]
    return person
      ? [
          {
            ...personCredit(person),
            character: `${word(words.firstNames, first)} ${word(words.lastNames, last)}`,
            credit_id: hex(`credit:tv:${show.id}:cast:${order}`),
            order,
          },
        ]
      : []
  }),
  crew: [],
})

export const genreList = (kind: "movie" | "tv") => ({
  genres: (kind === "movie" ? MOVIE_GENRES : TV_GENRES).map((genre) => ({ ...genre })),
})
