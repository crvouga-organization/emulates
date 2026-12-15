/**
 * Grammar of publications (https://www.postgresql.org/docs/18/sql-createpublication.html):
 * CREATE / ALTER / DROP PUBLICATION. The main parser dispatches here through {@link ParserApi}.
 */
import type {
  AlterPublicationStmt,
  CreatePublicationStmt,
  DropPublicationStmt,
  PublicationObject,
  PublicationOption,
} from "../ast/nodes.ts";
import { pgError } from "../errors/error.ts";
import type { ParserApi } from "./api.ts";

/**
 * `publication_object [, ...]`: `TABLE [ONLY] name [*] [(cols)] [WHERE (expr)]` or `TABLES IN
 * SCHEMA { name | CURRENT_SCHEMA }`. A name after a comma without its own keyword continues the
 * kind before it, as in PostgreSQL's grammar (`TABLE a, b, TABLES IN SCHEMA s, t`).
 */
function publicationObjects(p: ParserApi): PublicationObject[] {
  const objects: PublicationObject[] = [];
  let kind: "table" | "schema" | null = null;
  do {
    if (p.atKw("tables") && p.atKw("in", 1) && p.atKw("schema", 2)) {
      p.pos += 3;
      kind = "schema";
    } else if (p.eatKw("table")) {
      kind = "table";
    } else if (kind === null) {
      throw pgError(
        "syntax",
        "invalid publication object list: One of TABLE or TABLES IN SCHEMA must be specified before a standalone table or schema name.",
        "42601",
      );
    }
    if (kind === "schema") {
      if (p.eatKw("current_schema")) objects.push({ kind: "schema", name: null });
      else objects.push({ kind: "schema", name: p.ident() });
      continue;
    }
    p.eatKw("only");
    const name = p.qualifiedName();
    p.eatOp("*");
    let columns: string[] | null = null;
    if (p.eatPunct("(")) {
      columns = [];
      do {
        columns.push(p.ident(true));
      } while (p.eatPunct(","));
      p.expectPunct(")");
    }
    let where = null;
    if (p.eatKw("where")) {
      p.expectPunct("(");
      where = p.parseExpr();
      p.expectPunct(")");
    }
    objects.push({ kind: "table", name, columns, where });
  } while (p.eatPunct(","));
  return objects;
}

/** `( name [= value] [, ...] )`: values as written (strings unquoted, keywords lowercased). */
function publicationOptions(p: ParserApi): PublicationOption[] {
  const options: PublicationOption[] = [];
  p.expectPunct("(");
  do {
    const name = p.ident(true);
    let value: string | null = null;
    if (p.eatOp("=")) {
      const t = p.next();
      if (t.type === "eof") p.errorAt(t, "expected option value");
      value = t.value;
    }
    options.push({ name, value });
  } while (p.eatPunct(","));
  p.expectPunct(")");
  return options;
}

/** Positioned at PUBLICATION (after CREATE). */
export function parseCreatePublication(p: ParserApi): CreatePublicationStmt {
  p.expectKw("publication");
  const name = p.ident();
  let allTables = false;
  let objects: PublicationObject[] = [];
  if (p.eatKw("for")) {
    if (p.eatKw("all")) {
      p.expectKw("tables");
      allTables = true;
    } else {
      objects = publicationObjects(p);
    }
  }
  const options = p.eatKw("with") ? publicationOptions(p) : [];
  return { type: "create_publication", name, allTables, objects, options };
}

/** Positioned at PUBLICATION (after ALTER). */
export function parseAlterPublication(p: ParserApi): AlterPublicationStmt {
  p.expectKw("publication");
  const name = p.ident();
  if (p.atKw("set") && p.atPunct("(", 1)) {
    p.pos++;
    return { type: "alter_publication", name, action: { kind: "options", options: publicationOptions(p) } };
  }
  for (const kind of ["add", "set", "drop"] as const) {
    if (p.eatKw(kind)) return { type: "alter_publication", name, action: { kind, objects: publicationObjects(p) } };
  }
  if (p.eatKw("rename")) {
    p.expectKw("to");
    return { type: "alter_publication", name, action: { kind: "rename", to: p.ident() } };
  }
  p.expectKw("owner");
  p.expectKw("to");
  return { type: "alter_publication", name, action: { kind: "owner", to: p.ident(true) } };
}

/** Positioned after DROP PUBLICATION. */
export function parseDropPublication(p: ParserApi): DropPublicationStmt {
  const ifExists = p.parseIfExists();
  const names: string[] = [];
  do {
    names.push(p.ident());
  } while (p.eatPunct(","));
  const cascade = p.eatKw("cascade");
  if (!cascade) p.eatKw("restrict");
  return { type: "drop_publication", names, ifExists, cascade };
}
