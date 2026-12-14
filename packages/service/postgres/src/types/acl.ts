import { pgError, unsupported } from "../errors/error.ts";
import type { InputCtx, OutputCtx } from "./value.ts";

export interface AclItem {
  grantor: number;
  grantee: number;
  privileges: string;
  grantable: string;
}

export const PRIVILEGE_LETTERS: Record<string, string> = {
  insert: "a",
  select: "r",
  update: "w",
  delete: "d",
  truncate: "D",
  references: "x",
  trigger: "t",
  execute: "X",
  usage: "U",
  create: "C",
  temporary: "T",
  connect: "c",
  set: "s",
  "alter system": "A",
  maintain: "m",
};

// PostgreSQL emits one row per privilege in bit order, independently of GRANT order.
export const ACL_PRIVILEGES = Object.entries(PRIVILEGE_LETTERS).map(([name, letter]) => ({
  name: name.toUpperCase(),
  letter,
}));

// Store OIDs, not display names, so role renames and quoted names survive round trips.
// A string datum also works with the existing snapshot codec.
export function encodeAclItem(item: AclItem): string {
  return [item.grantor, item.grantee, item.privileges, item.grantable].join(":");
}

export function decodeAclItem(value: string): AclItem {
  const [grantor, grantee, privileges, grantable] = value.split(":");
  return { grantor: Number(grantor), grantee: Number(grantee), privileges: privileges!, grantable: grantable! };
}

export function aclItemText(value: string, ctx: OutputCtx): string {
  const item = decodeAclItem(value);
  const role = (oid: number) => {
    const name = ctx.roleName?.(oid) ?? String(oid);
    return /^[a-zA-Z0-9_]+$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`;
  };
  const grantee = item.grantee === 0 ? "" : role(item.grantee);
  const privileges = [...item.privileges].map((p) => (item.grantable.includes(p) ? `${p}*` : p)).join("");
  return `${grantee}=${privileges}/${role(item.grantor)}`;
}

export function parseAclItem(text: string, ctx: InputCtx): string {
  const match = /^("(?:[^"]|"")*"|[\w]*)=((?:[arwdDxtXUCTcsAm]\*?)*)\/("(?:[^"]|"")*"|[\w]+)$/.exec(text);
  if (!match) throw pgError("invalid_text_representation", `invalid input syntax for type aclitem: "${text}"`);
  const role = (name: string) => {
    if (!ctx.roleOid) throw unsupported("aclitem input without a catalog");
    return ctx.roleOid(name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name);
  };
  const flags = match[2]!;
  return encodeAclItem({
    grantee: match[1] ? role(match[1]) : 0,
    grantor: role(match[3]!),
    privileges: flags.replaceAll("*", ""),
    grantable: [...flags].filter((_, i) => flags[i + 1] === "*").join(""),
  });
}
