/** Deterministic, dependency-free derivation of opaque strings (etags, page tokens). */
const fnv1a = (text: string): number => {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0 || 1
}
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
export const token = (seed: string, length: number, alphabet = BASE64URL): string => {
  let state = fnv1a(seed),
    out = ""
  for (let index = 0; index < length; index++) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    out += alphabet[state % alphabet.length]
  }
  return out
}
export const unit = (seed: string): number => fnv1a(seed) / 0x1_0000_0000
