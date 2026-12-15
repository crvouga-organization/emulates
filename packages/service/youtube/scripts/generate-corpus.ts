import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { generateCorpus, renderCorpus, renderSpine } from "./corpus.js"

const generated = join(import.meta.dir, "..", "src", "generated")
writeFileSync(join(generated, "spine.ts"), renderSpine())
writeFileSync(join(generated, "corpus.ts"), renderCorpus(generateCorpus()))
console.log(`youtube: wrote ${generated}/spine.ts and corpus.ts`)
