import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { generateCorpus, renderCorpus } from "./corpus.js"

const target = join(import.meta.dir, "..", "src", "generated", "corpus.ts")
writeFileSync(target, renderCorpus(generateCorpus()))
console.log(`tmdb: wrote ${target}`)
