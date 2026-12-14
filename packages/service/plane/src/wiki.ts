import {
  Collection,
  HttpError,
  jsonRes,
  type OperationContext,
  opaqueToken,
} from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"

type Page = {
  id: string
  name: string
  description_html: string
  project_id: string | null
  collection_id: string | null
  parent_id: string | null
  access: number
  archived_at: string | null
  deleted_at: string | null
  updated_at: string
  updated_by: string | null
  created_at: string
}
type Group = { id: string; name: string; wrapped: boolean }
type Asset = {
  id: string
  name: string
  content_type: string
  bytes: number[]
  ttl_s: number
  redirect?: string
}
type Scoped<T> = { workspace: string; value: T }
const key = (slug: string, id: string) => JSON.stringify([slug, id])
const missing = () => new HttpError(404, { detail: "Not found." })
function invalid(): never {
  throw new HttpError(400, { detail: "Invalid wiki fixture." })
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
function fixtures(value: unknown): Array<Record<string, unknown> & { id: string }> {
  if (value === undefined) return []
  if (
    !Array.isArray(value) ||
    !value.every((row) => record(row) && typeof row.id === "string" && row.id.length)
  )
    return invalid()
  return value
}
function decode(value: string) {
  try {
    return Array.from(atob(value), (x) => x.charCodeAt(0))
  } catch {
    return invalid()
  }
}

/** Wiki fixtures have no work item or project setup dependency. */
export class PlaneWiki {
  private readonly pages: Collection<Scoped<Page>>
  private readonly groups: Collection<Scoped<Group>>
  private readonly assets: Collection<Asset>
  constructor(
    private readonly sqlite: SqliteClient,
    private readonly namespace: string,
    private readonly now: () => number,
  ) {
    this.pages = new Collection(sqlite, namespace, "wiki_pages")
    this.groups = new Collection(sqlite, namespace, "wiki_collections")
    this.assets = new Collection(sqlite, namespace, "wiki_assets")
  }
  private updated(previous?: string) {
    return new Date(Math.max(this.now(), previous ? Date.parse(previous) + 1 : 0)).toISOString()
  }
  seed(workspace: string, body: unknown) {
    if (
      !record(body) ||
      !Object.keys(body).length ||
      Object.keys(body).some((k) => !["pages", "collections", "assets"].includes(k))
    )
      return invalid()
    return this.sqlite.transaction(() => {
      const pages = fixtures(body.pages)
      const groups = fixtures(body.collections)
      const assets = fixtures(body.assets)
      for (const group of groups) {
        if (
          typeof group.name !== "string" ||
          ("wrapped" in group && typeof group.wrapped !== "boolean")
        )
          return invalid()
        this.groups.insert(key(workspace, group.id), {
          workspace,
          value: { id: group.id, name: group.name, wrapped: group.wrapped !== false },
        })
      }
      for (const row of pages) {
        const id = key(workspace, row.id)
        const previous = this.pages.get(id)?.value
        const now = this.updated(previous?.updated_at)
        const page: Page = previous ?? {
          id: row.id,
          name: "",
          description_html: "",
          project_id: null,
          parent_id: null,
          collection_id: null,
          access: 0,
          updated_at: now,
          updated_by: null,
          created_at: now,
          archived_at: null,
          deleted_at: null,
        }
        for (const field of [
          "parent_id",
          "project_id",
          "collection_id",
          "archived_at",
          "deleted_at",
          "updated_by",
        ] as const) {
          const value = row[field]
          if (value === undefined) continue
          if (value !== null && typeof value !== "string") return invalid()
          page[field] = value
        }
        if ("access" in row) {
          if (row.access !== 0 && row.access !== 1) return invalid()
          page.access = row.access
        }
        for (const field of ["name", "description_html"] as const) {
          if (!(field in row)) continue
          if (typeof row[field] !== "string") return invalid()
          page[field] = row[field]
        }
        if (!page.name) return invalid()
        page.updated_at = now
        if (!this.pages.update(id, { workspace, value: page }))
          this.pages.insert(id, { workspace, value: page })
      }
      for (const asset of assets) {
        if (
          typeof asset.name !== "string" ||
          typeof asset.content_type !== "string" ||
          /[\r\n]/.test(asset.content_type) ||
          typeof asset.base64 !== "string"
        )
          return invalid()
        const ttl = asset.ttl_s ?? 300
        if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl < 1) return invalid()
        if (
          asset.redirect !== undefined &&
          (typeof asset.redirect !== "string" ||
            !URL.canParse(asset.redirect) ||
            new URL(asset.redirect).protocol !== "https:")
        )
          return invalid()
        this.assets.insert(key(workspace, asset.id), {
          id: asset.id,
          name: asset.name,
          content_type: asset.content_type,
          bytes: decode(asset.base64),
          ttl_s: ttl,
          ...(asset.redirect ? { redirect: asset.redirect } : {}),
        })
      }
      return { pages: pages.length, collections: groups.length, assets: assets.length }
    })
  }
  listGroups(slug: string) {
    return this.groups.list({ order: "oldest", where: (g) => g.workspace === slug }).map(
      ({
        value: {
          value: { id, name },
        },
      }) => ({ id, name }),
    )
  }
  list({ params }: OperationContext) {
    const { slug = "", project_id, collection_id } = params
    const group = collection_id ? this.groups.get(key(slug, collection_id))?.value : undefined
    if (collection_id && !group) throw missing()
    return this.pages
      .list({
        order: "oldest",
        where: ({ workspace, value }) =>
          workspace === slug &&
          value.project_id === (project_id ?? null) &&
          (!group || (value.collection_id === group.id && value.parent_id === null)),
      })
      .map(({ value }) => {
        const { description_html: _html, ...page } = value.value
        return group?.wrapped ? { page, collection_id: group.id } : page
      })
  }
  detail({ params, body, request }: OperationContext) {
    const { slug = "", page_id = "", project_id } = params
    const id = key(slug, page_id)
    const row = this.pages.get(id)
    if (!row || row.value.project_id !== (project_id ?? null)) throw missing()
    if (request.method === "PATCH" || request.method === "PUT") {
      if (row.value.archived_at)
        throw new HttpError(400, { detail: "Cannot update an archived page." })
      const fields = request.method === "PUT" ? ["name", "description_html"] : ["description_html"]
      if (
        body.kind !== "json" ||
        !record(body.value) ||
        !Object.keys(body.value).length ||
        Object.entries(body.value).some(([k, v]) => !fields.includes(k) || typeof v !== "string")
      )
        throw new HttpError(400, { detail: "Invalid page update." })
      if (typeof body.value.description_html === "string")
        row.value.description_html = body.value.description_html
      if (typeof body.value.name === "string") row.value.name = body.value.name
      row.value.updated_at = this.updated(row.value.updated_at)
      this.pages.update(id, row)
    }
    return jsonRes(200, row.value)
  }
  private signature(slug: string, id: string, expires: number) {
    return opaqueToken(JSON.stringify([this.namespace, slug, id, expires]), 32)
  }
  lookup({ params }: OperationContext, prefix: string) {
    const { slug = "", asset_id = "" } = params
    const asset = this.assets.get(key(slug, asset_id))
    if (!asset) throw missing()
    const expires = this.now() + asset.ttl_s * 1000
    const query = new URLSearchParams({
      expires: String(expires),
      signature: this.signature(slug, asset_id, expires),
    })
    const asset_url = `https://assets.plane.mock${prefix}/mock-storage/plane/${encodeURIComponent(slug)}/${encodeURIComponent(asset_id)}/?${query}`
    return jsonRes(200, {
      id: asset.id,
      name: asset.name,
      type: asset.content_type,
      asset_url,
      asset_name: asset.name,
    })
  }
  download({ params, url }: OperationContext) {
    const { slug = "", asset_id = "" } = params
    const asset = this.assets.get(key(slug, asset_id))
    if (!asset) throw missing()
    const expires = Number(url.searchParams.get("expires"))
    if (
      !Number.isSafeInteger(expires) ||
      expires <= this.now() ||
      url.searchParams.get("signature") !== this.signature(slug, asset_id, expires)
    )
      return jsonRes(403, { detail: "Invalid or expired download URL." })
    if (asset.redirect)
      return new Response(null, { status: 302, headers: { location: asset.redirect } })
    return new Response(Uint8Array.from(asset.bytes), {
      headers: { "content-type": asset.content_type },
    })
  }
}
