import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto"

/** PEM-encoded certificate, private key, and optional issuing CA certificate. */
export type TlsCertificate = {
  /** PEM-encoded server certificate. */
  cert: string
  /** PEM-encoded server private key. */
  key: string
  /** PEM-encoded CA certificate that signed `cert`, when available. */
  ca?: string
}

/** An in-memory root certificate authority that can sign leaf certificates for local services. */
export type TlsAuthority = {
  /** PEM-encoded CA certificate (trust this with `ca` / `NODE_EXTRA_CA_CERTS`). */
  cert: string
  /** PEM-encoded CA private key. */
  key: string
}

/**
 * Enable HTTPS on a listener or fleet:
 * - `true`: generate an in-memory CA and a leaf certificate valid for `localhost` and `127.0.0.1`.
 * - `{ cert, key, ca? }`: use caller-supplied PEM credentials.
 * - `{ authority, hosts? }`: sign a leaf certificate under a shared {@link TlsAuthority}.
 */
export type TlsOptions =
  | boolean
  | {
      /** PEM-encoded server certificate. Requires `key`. */
      cert?: string
      /** PEM-encoded server private key. Requires `cert`. */
      key?: string
      /** PEM-encoded CA certificate to expose on the handle alongside `cert`/`key`. */
      ca?: string
      /** Shared CA used to sign generated leaf certificates (e.g. across a fleet). */
      authority?: TlsAuthority
      /** Hostnames and IP addresses for generated certificates (default `["localhost", "127.0.0.1"]`). */
      hosts?: readonly string[]
    }

const DEFAULT_HOSTS = ["localhost", "127.0.0.1"] as const
const DEFAULT_CA_CN = "emulates local CA"

const tlv = (tag: number, ...parts: Uint8Array[]): Uint8Array => {
  const length = parts.reduce((sum, part) => sum + part.length, 0)
  const header =
    length < 0x80
      ? [tag, length]
      : length < 0x100
        ? [tag, 0x81, length]
        : [tag, 0x82, length >> 8, length & 0xff]
  const out = new Uint8Array(header.length + length)
  out.set(header, 0)
  let offset = header.length
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const sequence = (...parts: Uint8Array[]) => tlv(0x30, ...parts)
const bytes = (value: string) => new TextEncoder().encode(value)

const oid = (dotted: string): Uint8Array => {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number)
  const out = [first * 40 + second]
  for (const arc of rest) {
    const base128 = [arc & 0x7f]
    for (let value = arc >> 7; value > 0; value >>= 7) base128.unshift((value & 0x7f) | 0x80)
    out.push(...base128)
  }
  return tlv(0x06, Uint8Array.from(out))
}

/** Non-negative DER INTEGER: minimal bytes, 0x00-padded if the high bit is set. */
const integer = (value: Uint8Array) => {
  let start = 0
  while (start < value.length - 1 && value[start] === 0) start++
  const trimmed = value.subarray(start)
  return tlv(0x02, (trimmed[0] ?? 0) & 0x80 ? Uint8Array.from([0, ...trimmed]) : trimmed)
}

const bitString = (value: Uint8Array, unusedBits = 0) =>
  tlv(0x03, Uint8Array.from([unusedBits]), value)

const octetString = (value: Uint8Array) => tlv(0x04, value)

const derTime = (date: Date) => {
  const two = (n: number) => String(n).padStart(2, "0")
  const year = date.getUTCFullYear()
  const rest =
    `${two(date.getUTCMonth() + 1)}${two(date.getUTCDate())}` +
    `${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`
  return year >= 2050
    ? tlv(0x18, bytes(`${String(year).padStart(4, "0")}${rest}`))
    : tlv(0x17, bytes(`${two(year % 100)}${rest}`))
}

const commonName = (value: string) =>
  sequence(tlv(0x31, sequence(oid("2.5.4.3"), tlv(0x0c, bytes(value)))))

const extension = (id: string, value: Uint8Array, critical = false) =>
  sequence(oid(id), ...(critical ? [tlv(0x01, Uint8Array.from([0xff]))] : []), octetString(value))

const ipv4Bytes = (ip: string): Uint8Array => Uint8Array.from(ip.split(".").map(Number))

const ipv6Bytes = (ip: string): Uint8Array => {
  const [leftRaw = "", rightRaw] = ip.split("::")
  const left = leftRaw ? leftRaw.split(":") : []
  const right = rightRaw ? rightRaw.split(":") : []
  const missing = 8 - left.length - right.length
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right]
  const out = new Uint8Array(16)
  for (let i = 0; i < 8; i++) {
    const value = Number.parseInt(groups[i] || "0", 16)
    out[i * 2] = (value >> 8) & 0xff
    out[i * 2 + 1] = value & 0xff
  }
  return out
}

const sanEntry = (host: string): Uint8Array => {
  const stripped = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(stripped)) return tlv(0x87, ipv4Bytes(stripped))
  if (stripped.includes(":")) return tlv(0x87, ipv6Bytes(stripped))
  return tlv(0x82, bytes(stripped))
}

const pem = (label: string, der: Uint8Array) =>
  `-----BEGIN ${label}-----\n${(
    Buffer.from(der)
      .toString("base64")
      .match(/.{1,64}/g) ?? []
  ).join("\n")}\n-----END ${label}-----\n`

const randomSerial = (): Uint8Array => {
  const serial = randomBytes(16)
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x01
  return serial
}

const keyIdentifier = (spkiDer: Uint8Array): Uint8Array =>
  new Uint8Array(createHash("sha1").update(spkiDer).digest())

const ECDSA_SHA256 = sequence(oid("1.2.840.10045.4.3.2"))

/**
 * Generate an in-memory ECDSA P-256 root certificate authority valid for 10 years.
 * Pass it to {@link issueTlsCertificate} or `listen(..., { tls: { authority } })` so
 * multiple servers share a single trusted CA.
 */
export const createTlsAuthority = (cn: string = DEFAULT_CA_CN): TlsAuthority => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const spki = new Uint8Array(publicKey.export({ type: "spki", format: "der" }))
  const now = Date.now()
  const extensions = tlv(
    0xa3,
    sequence(
      // BasicConstraints: cA=TRUE (critical)
      extension("2.5.29.19", sequence(tlv(0x01, Uint8Array.from([0xff]))), true),
      // KeyUsage: keyCertSign (bit 5) | cRLSign (bit 6) (critical)
      extension("2.5.29.15", bitString(Uint8Array.from([0x06]), 1), true),
      // SubjectKeyIdentifier
      extension("2.5.29.14", octetString(keyIdentifier(spki))),
    ),
  )
  const tbs = sequence(
    tlv(0xa0, integer(Uint8Array.from([2]))),
    integer(randomSerial()),
    ECDSA_SHA256,
    commonName(cn),
    sequence(derTime(new Date(now - 86_400_000)), derTime(new Date(now + 3_650 * 86_400_000))),
    commonName(cn),
    spki,
    extensions,
  )
  const signature = new Uint8Array(sign("sha256", tbs, privateKey))
  const certificate = sequence(tbs, ECDSA_SHA256, bitString(signature))
  return {
    cert: pem("CERTIFICATE", certificate),
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  }
}

const subjectCommonName = (certPem: string): string => {
  const x509 = new X509Certificate(certPem)
  const match = /^CN=(.+)$/m.exec(x509.subject)
  return match?.[1] ?? DEFAULT_CA_CN
}

/**
 * Issue an ECDSA P-256 server certificate signed by `authority`, valid for `hosts`
 * (default `["localhost", "127.0.0.1"]`) for 365 days (within WebKit/Apple's 398-day limit).
 */
export const issueTlsCertificate = (
  authority: TlsAuthority,
  hosts: readonly string[] = DEFAULT_HOSTS,
): TlsCertificate => {
  const uniqueHosts = [...new Set(hosts.length > 0 ? hosts : DEFAULT_HOSTS)]
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const caPrivateKey = createPrivateKey(authority.key)
  const caSpki = new Uint8Array(
    createPublicKey(caPrivateKey).export({ type: "spki", format: "der" }),
  )
  const leafSpki = new Uint8Array(publicKey.export({ type: "spki", format: "der" }))
  const now = Date.now()
  const altNames = sequence(...uniqueHosts.map(sanEntry))
  const extensions = tlv(
    0xa3,
    sequence(
      // BasicConstraints: cA=FALSE (critical)
      extension("2.5.29.19", sequence(), true),
      // KeyUsage: digitalSignature (bit 0) (critical)
      extension("2.5.29.15", bitString(Uint8Array.from([0x80]), 7), true),
      // ExtendedKeyUsage: id-kp-serverAuth
      extension("2.5.29.37", sequence(oid("1.3.6.1.5.5.7.3.1"))),
      // SubjectAltName
      extension("2.5.29.17", altNames),
      // AuthorityKeyIdentifier: keyIdentifier [0] IMPLICIT OCTET STRING
      extension("2.5.29.35", sequence(tlv(0x80, keyIdentifier(caSpki)))),
    ),
  )
  const tbs = sequence(
    tlv(0xa0, integer(Uint8Array.from([2]))),
    integer(randomSerial()),
    ECDSA_SHA256,
    commonName(subjectCommonName(authority.cert)),
    sequence(derTime(new Date(now - 86_400_000)), derTime(new Date(now + 365 * 86_400_000))),
    commonName(uniqueHosts[0] ?? "localhost"),
    leafSpki,
    extensions,
  )
  const signature = new Uint8Array(sign("sha256", tbs, caPrivateKey))
  const certificate = sequence(tbs, ECDSA_SHA256, bitString(signature))
  return {
    cert: pem("CERTIFICATE", certificate),
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    ca: authority.cert,
  }
}

/** Validate a {@link TlsOptions} value without generating keys. */
export const validateTlsOptions = (tls: unknown, label = "tls"): void => {
  if (tls === undefined || typeof tls === "boolean") return
  if (!tls || typeof tls !== "object" || Array.isArray(tls))
    throw new Error(`${label}: expected true, false or { cert, key, ca?, hosts? }`)
  const record = tls as Record<string, unknown>
  const hasCert = record.cert !== undefined
  const hasKey = record.key !== undefined
  if (hasCert !== hasKey) throw new Error(`${label}: cert and key must be provided together`)
  if (hasCert && (typeof record.cert !== "string" || !record.cert.trim()))
    throw new Error(`${label}.cert: expected a PEM string`)
  if (hasKey && (typeof record.key !== "string" || !record.key.trim()))
    throw new Error(`${label}.key: expected a PEM string`)
  if (record.ca !== undefined && (typeof record.ca !== "string" || !record.ca.trim()))
    throw new Error(`${label}.ca: expected a PEM string`)
  if (
    record.hosts !== undefined &&
    (!Array.isArray(record.hosts) ||
      record.hosts.some((host) => typeof host !== "string" || !host.trim()))
  )
    throw new Error(`${label}.hosts: expected a list of hostnames or IP addresses`)
}

/** Resolve {@link TlsOptions} into concrete PEM credentials, or `undefined` when TLS is off. */
export const resolveTlsCertificate = (
  tls: TlsOptions | undefined,
  extraHosts: readonly string[] = [],
): TlsCertificate | undefined => {
  if (!tls) return undefined
  validateTlsOptions(tls)
  if (tls === true) {
    const authority = createTlsAuthority()
    return issueTlsCertificate(authority, [...DEFAULT_HOSTS, ...extraHosts])
  }
  if (tls.cert !== undefined && tls.key !== undefined) {
    return {
      cert: tls.cert,
      key: tls.key,
      ...(tls.ca !== undefined ? { ca: tls.ca } : {}),
    }
  }
  const authority = tls.authority ?? createTlsAuthority()
  const baseHosts = tls.hosts && tls.hosts.length > 0 ? tls.hosts : DEFAULT_HOSTS
  return issueTlsCertificate(authority, [...baseHosts, ...extraHosts])
}
