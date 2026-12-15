/** Use the strongest Conventional Commit since the last stable release. */
export function nextVersion(previous: string, messages: string[]): string {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(previous)
  if (!match) throw new Error(`Expected a stable emulates version, got ${previous}`)
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  let feature = false
  for (const message of messages) {
    if (/^[\w-]+(?:\([^\n]+\))?!: /.test(message) || /^BREAKING[ -]CHANGE:/m.test(message)) {
      return `${major + 1}.0.0`
    }
    if (/^feat(?:\([^\n]+\))?: /.test(message)) feature = true
  }
  // Every merge ships, even when it changes only documentation or CI.
  return feature ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`
}

if (import.meta.main) {
  const messages = (await Bun.stdin.text()).split("\0")
  console.log(nextVersion(process.argv[2] ?? "", messages))
}
