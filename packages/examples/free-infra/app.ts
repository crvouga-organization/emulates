/**
 * A toy sign-up flow on free infra: the user row goes to PostgreSQL, the avatar to S3, a welcome
 * email through Resend and a verification code by SMS through Twilio Verify. The app only uses
 * the vendors' own SDKs. Pointing it at a hosted fleet, a local fleet or the real vendors is
 * configuration: four URLs.
 */
import {
  CreateBucketCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3"
import pg from "pg"
import { Resend } from "resend"
import twilio from "twilio"

export type Config = {
  /** PostgreSQL connection string: the fleet's `databaseUrl`. */
  databaseUrl: string
  /** S3 endpoint: the fleet's `urls.s3`. */
  s3Endpoint: string
  /** Twilio base URL: the fleet's `urls.twilio`. */
  twilioBaseUrl: string
}

type Options = Parameters<twilio.RequestClient["request"]>[0]

/** twilio-node calls `https://<product>.twilio.com/...`. Send it to `<base>/<product>/...`. */
export function fleetTwilio(base: string) {
  class FleetClient extends twilio.RequestClient {
    override request(opts: Options): Promise<never> {
      const uri = opts.uri.replace(/^https:\/\/(\w+)\.twilio\.com/, `${base}/$1`)
      return super.request({ ...opts, uri }) as Promise<never>
    }
  }
  return twilio("AC00000000000000000000000000000000", "fixture-token", {
    httpClient: new FleetClient(),
  })
}

const AVATAR = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="30" fill="#2563eb"/></svg>`

/** `resend` reads RESEND_BASE_URL when it is imported, so the Resend client needs no URL. */
export async function createApp(config: Config) {
  const db = new pg.Client({ connectionString: config.databaseUrl })
  await db.connect()
  await db.query(`create table if not exists users (
    id serial primary key,
    email text unique not null,
    phone text not null,
    verified boolean not null default false
  )`)
  const s3 = new S3Client({
    endpoint: config.s3Endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
  })
  await s3.send(new CreateBucketCommand({ Bucket: "avatars" })).catch((error: Error) => {
    if (error.name !== "BucketAlreadyOwnedByYou") throw error
  })
  const resend = new Resend("re_test")
  const sms = fleetTwilio(config.twilioBaseUrl)
  const verify = await sms.verify.v2.services.create({ friendlyName: "Toy app" })

  return {
    /** Store the user, upload a default avatar, send the welcome email and a code by SMS. */
    async signUp(email: string, phone: string) {
      const { rows } = await db.query<{ id: number }>(
        `insert into users (email, phone) values ($1, $2)
         on conflict (email) do update set phone = excluded.phone returning id`,
        [email, phone],
      )
      const id = rows[0]?.id
      if (id === undefined) throw new Error("Sign-up failed")
      await s3.send(
        new PutObjectCommand({
          Bucket: "avatars",
          Key: `${id}.svg`,
          Body: AVATAR,
          ContentType: "image/svg+xml",
        }),
      )
      const sent = await resend.emails.send({
        from: "Toy app <hello@example.com>",
        to: email,
        subject: "Welcome to the toy app",
        text: "Thanks for signing up. Check your phone for a verification code.",
      })
      if (sent.error) throw new Error(sent.error.message)
      await sms.verify.v2.services(verify.sid).verifications.create({ to: phone, channel: "sms" })
      return id
    },
    /** Check the code the user typed, and mark the user verified. */
    async confirm(id: number, phone: string, code: string) {
      const check = await sms.verify.v2
        .services(verify.sid)
        .verificationChecks.create({ to: phone, code })
      if (check.status !== "approved") return false
      await db.query("update users set verified = true where id = $1", [id])
      return true
    },
    async user(id: number) {
      const { rows } = await db.query("select email, phone, verified from users where id = $1", [
        id,
      ])
      const avatar = await s3.send(new GetObjectCommand({ Bucket: "avatars", Key: `${id}.svg` }))
      return { ...rows[0], avatarType: avatar.ContentType }
    },
    close: () => db.end(),
  }
}
