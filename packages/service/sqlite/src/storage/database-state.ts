import type {
  CreateIndexStmt,
  CreateTableStmt,
  CreateViewStmt,
  CreateVirtualTableStmt,
  Expr,
  IndexedColumn,
  SelectStmt,
} from "../ast/nodes.ts";
import { SqliteError, unsupported } from "../errors/index.ts";
import { IndexStore } from "../indexes/index.ts";
import { constraintsOfTable } from "../schema/constraints.ts";
import { isStrictTypeName, unknownStrictType } from "../types/strict.ts";
import { affinityFromTypeName } from "../types/value.ts";
import {
  BytecodeVirtualTable,
  DbStatVirtualTable,
  FtsTable,
  FtsVocabVirtualTable,
  GeopolyVirtualTable,
  RTreeVirtualTable,
  TablesUsedVirtualTable,
} from "../vtable/index.ts";
import type { Rowid } from "./row.ts";
import type { ColumnInfo } from "./table.ts";
import { makeColumnInfo, Table } from "./table.ts";

export type AnyVirtualTable =
  | FtsTable
  | GeopolyVirtualTable
  | RTreeVirtualTable
  | DbStatVirtualTable
  | BytecodeVirtualTable
  | TablesUsedVirtualTable
  | FtsVocabVirtualTable;

export interface ViewInfo {
  name: string;
  columns: string[] | null;
  select: SelectStmt;
  originalSql: string | null;
}

export interface IndexInfo {
  name: string;
  tableName: string;
  unique: boolean;
  columns: IndexedColumn[];
  where: Expr | null;
  originalSql: string | null;
  store: IndexStore;
}

/** DML shares immutable index expressions; schema edits must detach them in either branch. */
const sharedIndexSchemas = new WeakSet<IndexInfo>();

export interface TriggerInfo {
  name: string;
  tableName: string;
  timing: "BEFORE" | "AFTER" | "INSTEAD";
  event: "INSERT" | "UPDATE" | "DELETE";
  when: Expr | null;
  forEachRow: boolean;
  /** Statements in the trigger body (already parsed). */
  body: import("../ast/nodes.ts").Statement[];
  updateColumns: string[] | null;
  originalSql: string | null;
}

/** The last revision handed out. Every state in the process draws from it, so none is ever reused. */
let lastRevision = 0;
/** The same for schemas. */
let lastSchema = 0;

/** In-memory catalog: tables, indexes, views, triggers, and mutation counters. */
export class DatabaseState {
  /**
   * Names this exact content. A change takes a number no state has used before, and a copy keeps
   * the number of what it copied, so two equal revisions always mean equal content.
   */
  revision = ++lastRevision;
  tables = new Map<string, Table>();
  virtualTables = new Map<string, AnyVirtualTable>();
  views = new Map<string, ViewInfo>();
  indexes = new Map<string, IndexInfo>();
  triggers = new Map<string, TriggerInfo>();
  /** Attached databases: schema name → state + filename label. */
  attached = new Map<string, { state: DatabaseState; filename: string }>();
  lastInsertRowid: Rowid = 0;
  changes = 0;
  totalChanges = 0;
  foreignKeysEnabled = false;
  /** When true, LIKE / like() are case-sensitive (SQLite `PRAGMA case_sensitive_like`). */
  caseSensitiveLike = false;
  userVersion = 0;
  tempStore = 0;
  busyTimeout = 0;
  recursiveTriggers = false;
  tempObjects = new Set<string>();
  private version = 0;
  private schema = ++lastSchema;

  /** What `PRAGMA schema_version` gives. Each change of the schema counts it up. */
  get schemaVersion(): number {
    return this.version;
  }

  set schemaVersion(version: number) {
    this.version = version;
    this.schema = ++lastSchema;
  }

  /**
   * Names this exact schema, and those of the attached databases. A rollback can bring a version
   * back for another schema, but two equal revisions always mean the same one.
   */
  get schemaRevision(): string | number {
    if (this.attached.size === 0) return this.schema;
    return [this.schema, ...[...this.attached].map(([name, { state }]) => `${name} ${state.schemaRevision}`)].join();
  }

  databaseForSchema(schema: string | null, qualifiedForError?: string): DatabaseState {
    if (schema === null || schema.toLowerCase() === "main" || schema.toLowerCase() === "temp") return this;
    const entry = this.attached.get(schema.toLowerCase());
    if (!entry) {
      throw new SqliteError(`no such table: ${qualifiedForError ?? schema}`, "no_such_table");
    }
    return entry.state;
  }

  /** The schema that names a table or view of this database, when a statement says `schema` or none. */
  schemaOf(name: string, schema: string | null): string {
    return schema?.toLowerCase() ?? (this.tempObjects.has(keyOf(name)) ? "temp" : "main");
  }

  databaseForTable(table: Table): DatabaseState {
    if (this.tables.get(keyOf(table.name)) === table) return this;
    for (const { state } of this.attached.values()) {
      if (state.tables.get(keyOf(table.name)) === table) return state;
    }
    return this;
  }

  /** `written` is how a statement names it, for the error. */
  getTable(name: string, written = name): Table {
    const { schema, bare } = splitQualifiedName(name);
    if (schema !== null) {
      return this.databaseForSchema(schema, name).getTable(bare, written);
    }
    const key = keyOf(bare);
    if (this.virtualTables.has(key)) {
      throw new SqliteError(`no such table: ${written}`, "no_such_table");
    }
    const table = this.tables.get(key);
    if (!table && /_(node|parent|rowid)$/.test(key)) {
      const owner = this.virtualTables.get(key.replace(/_(node|parent|rowid)$/, ""));
      if (owner?.kind === "geopoly") unsupported("Geopoly physical R-Tree shadow tables");
    }
    if (!table) throw new SqliteError(`no such table: ${written}`, "no_such_table");
    return table;
  }

  getAnyVirtualTable(name: string): AnyVirtualTable {
    const { schema, bare } = splitQualifiedName(name);
    if (schema !== null) {
      return this.databaseForSchema(schema, name).getAnyVirtualTable(bare);
    }
    const key = keyOf(bare);
    const table = this.virtualTables.get(key);
    if (!table) throw new SqliteError(`no such table: ${name}`, "no_such_table");
    return table;
  }

  isVirtualTable(name: string): boolean {
    const { schema, bare } = splitQualifiedName(name);
    if (schema !== null) {
      return this.databaseForSchema(schema, name).isVirtualTable(bare);
    }
    return this.virtualTables.has(keyOf(bare));
  }

  /** `columnsOf` gives the columns of a table or view of this database. */
  createVirtualTable(
    stmt: CreateVirtualTableStmt,
    originalSql: string | null,
    columnsOf: (table: string) => readonly string[],
  ): AnyVirtualTable {
    const { schema, bare } = splitQualifiedName(stmt.name);
    // temp schema is the same DatabaseState (in-memory); not an ATTACH slot.
    if (schema !== null && schema.toLowerCase() !== "temp" && schema.toLowerCase() !== "main") {
      const database = this.databaseForSchema(schema, stmt.name);
      return database.createVirtualTable({ ...stmt, name: bare }, originalSql, columnsOf);
    }
    const key = keyOf(bare);
    const existing = this.virtualTables.get(key);
    if (existing && stmt.ifNotExists) return existing;
    this.assertSchemaNameAvailable(bare);
    const module = stmt.module.toLowerCase();
    const args = stmt.moduleArgs;
    let table: AnyVirtualTable;
    if (module === "fts5" || module === "fts3" || module === "fts4") {
      table = FtsTable.create({ kind: module, table: bare, args, columnsOf }, originalSql);
    } else if (module === "fts5vocab" || module === "fts4aux") {
      table = FtsVocabVirtualTable.create(module, bare, args, originalSql);
    } else if (module === "fts3tokenize") {
      // It can be created, but is empty.
      const columns = args.length > 0 ? args : ["token"];
      table = FtsTable.create({ kind: "fts3", table: bare, args: columns, columnsOf }, originalSql);
    } else if (module === "rtree" || module === "rtree_i32") {
      table = RTreeVirtualTable.create(bare, args, module === "rtree" ? "REAL" : "INTEGER", originalSql);
    } else if (module === "geopoly") {
      table = GeopolyVirtualTable.create(bare, args, originalSql);
    } else if (module === "dbstat") {
      table = new DbStatVirtualTable(bare, args[0] ?? null, originalSql);
    } else if (module === "bytecode") {
      table = new BytecodeVirtualTable(bare, originalSql);
    } else if (module === "tables_used") {
      table = new TablesUsedVirtualTable(bare, originalSql);
    } else {
      throw new SqliteError(`unknown module: ${stmt.module}`, "unsupported");
    }
    this.virtualTables.set(key, table);
    this.schemaVersion++;
    return table;
  }

  createTable(stmt: CreateTableStmt, originalSql: string | null = null, internal = false): Table {
    const { schema, bare } = splitQualifiedName(stmt.name);
    if (schema !== null) {
      return this.databaseForSchema(schema, stmt.name).createTable(
        { ...stmt, name: bare, temp: stmt.temp || schema.toLowerCase() === "temp" },
        originalSql,
        internal,
      );
    }
    const key = keyOf(bare);
    const existing = this.tables.get(key);
    if (existing && stmt.ifNotExists) return existing;
    if (existing) throw new SqliteError(`table ${bare} already exists`, "other");
    if (!internal && /^sqlite_/i.test(bare))
      throw new SqliteError(`object name reserved for internal use: ${bare}`, "other");
    this.assertSchemaNameAvailable(bare);

    const seenColumns = new Set<string>();
    const tablePrimaryNames = new Set(
      stmt.constraints
        .filter((constraint) => constraint.type === "primary_key")
        .flatMap((constraint) => constraint.columns.map((column) => keyOf(column.name))),
    );
    if (stmt.constraints.filter((constraint) => constraint.type === "primary_key").length > 1) {
      throw new SqliteError("table has more than one primary key", "constraint_primary");
    }
    const columnPrimaryCount = stmt.columns.filter((column) =>
      column.constraints.some((constraint) => constraint.type === "primary_key"),
    ).length;
    if (columnPrimaryCount > 1) {
      throw new SqliteError("table has more than one primary key", "constraint_primary");
    }

    const columns: ColumnInfo[] = stmt.columns.map((definition) => {
      const columnKey = keyOf(definition.name);
      if (seenColumns.has(columnKey)) throw new SqliteError(`duplicate column name: ${definition.name}`, "other");
      seenColumns.add(columnKey);

      const primary = definition.constraints.find((constraint) => constraint.type === "primary_key");
      const primaryKey = primary !== undefined || tablePrimaryNames.has(columnKey);
      const autoincrement = primary?.type === "primary_key" && primary.autoincrement;
      if (autoincrement && definition.typeName?.trim().toUpperCase() !== "INTEGER") {
        throw new SqliteError("AUTOINCREMENT is only allowed on an INTEGER PRIMARY KEY", "unsupported");
      }
      if (autoincrement && stmt.withoutRowid)
        throw new SqliteError("AUTOINCREMENT not allowed on WITHOUT ROWID tables", "other");
      const collateConstraint = definition.constraints.find((constraint) => constraint.type === "collate");
      const generatedConstraint = definition.constraints.find((constraint) => constraint.type === "generated");

      return {
        name: definition.name,
        typeName: definition.typeName,
        affinity: affinityFromTypeName(definition.typeName),
        notNull: definition.constraints.some((constraint) => constraint.type === "not_null"),
        primaryKey,
        autoincrement,
        defaultExpr: definition.constraints.find((constraint) => constraint.type === "default")?.expr ?? null,
        unique: definition.constraints.some((constraint) => constraint.type === "unique"),
        collate: collateConstraint?.type === "collate" ? collateConstraint.name : null,
        generated:
          generatedConstraint?.type === "generated"
            ? { expr: generatedConstraint.expr, stored: generatedConstraint.stored }
            : null,
      };
    });

    for (const constraint of stmt.constraints) {
      const localNames =
        constraint.type === "primary_key" || constraint.type === "unique"
          ? constraint.columns.map((column) => column.name)
          : constraint.type === "foreign_key"
            ? constraint.columns
            : [];
      for (const name of localNames) {
        if (!seenColumns.has(keyOf(name))) throw new SqliteError(`no such column: ${name}`, "no_such_column");
      }
    }
    const hasColumnPrimary = stmt.columns.some((column) =>
      column.constraints.some((constraint) => constraint.type === "primary_key"),
    );
    if (hasColumnPrimary && tablePrimaryNames.size > 0) {
      throw new SqliteError("table has more than one primary key", "constraint_primary");
    }
    if (stmt.columns.length === 0) {
      throw new SqliteError("table must have at least one column", "syntax");
    }
    if (stmt.strict) {
      for (const definition of stmt.columns) {
        const typeName = definition.typeName?.trim() ?? "";
        if (!isStrictTypeName(typeName)) unknownStrictType(bare, definition.name, typeName || "null");
      }
    }

    const table = new Table(bare, columns, {
      constraints: constraintsOfTable(stmt),
      originalSql,
      withoutRowid: stmt.withoutRowid,
      strict: stmt.strict,
    });
    if (stmt.withoutRowid) {
      const pk = columns.filter((column) => column.primaryKey);
      if (pk.length === 0) {
        throw new SqliteError("PRIMARY KEY missing on table " + bare, "other");
      }
    }
    this.tables.set(key, table);
    if (stmt.temp) this.tempObjects.add(key);
    this.createAutoIndexesForTable(table);
    if (columns.some((column) => column.autoincrement) && !this.tables.has("sqlite_sequence")) {
      this.tables.set(
        "sqlite_sequence",
        new Table("sqlite_sequence", [makeColumnInfo("name", null), makeColumnInfo("seq", null)], {
          originalSql: "CREATE TABLE sqlite_sequence(name,seq)",
        }),
      );
    }
    this.schemaVersion++;
    return table;
  }

  /** The index that SQLite makes for each PRIMARY KEY and UNIQUE, unless it has one like it. A rowid needs none. */
  private createAutoIndexesForTable(table: Table): void {
    const [first, second] = table.primaryKey;
    const isRowid = first !== undefined && second === undefined && first.typeName?.trim().toUpperCase() === "INTEGER";
    const constraints = table.constraints.filter((item) => item.type === "primary_key" || item.type === "unique");
    const listed = constraints.some((constraint) => constraint.type === "primary_key");
    const keys = table.columns.flatMap(({ name, unique, primaryKey }) => {
      const columns: IndexedColumn[] = [{ name, collate: null, order: null }];
      return [
        ...(unique ? [{ type: "unique", columns }] : []),
        ...(primaryKey && !listed ? [{ type: "primary_key", columns }] : []),
      ];
    });
    const all = [...keys, ...constraints];
    const wanted = all.filter(({ type }) => type === "unique" || !isRowid);
    // Without a rowid, a key that would have been it comes last.
    if (isRowid && table.withoutRowid) wanted.push(...all.filter(({ type }) => type === "primary_key"));
    const made = new Set<string>();
    for (const columns of wanted.map((item) => keyColumnsOf(item.columns, table))) {
      const like = columns.map(({ name, collate }) => `${name.toLowerCase()} ${collate ?? "BINARY"}`).join();
      if (made.has(like)) continue;
      made.add(like);
      const name = `sqlite_autoindex_${table.name}_${made.size}`;
      const store = new IndexStore(name);
      this.indexes.set(keyOf(name), {
        name,
        tableName: table.name,
        unique: true,
        columns,
        where: null,
        originalSql: null,
        store,
      });
      table.indexes.push(name);
    }
  }

  dropTable(name: string, ifExists = false): boolean {
    const { schema, bare } = splitQualifiedName(name);
    if (schema !== null) {
      return this.databaseForSchema(schema, name).dropTable(bare, ifExists);
    }
    const key = keyOf(bare);
    const table = this.tables.get(key);
    const virtual = this.virtualTables.get(key);
    if (!table && !virtual) {
      if (ifExists) return false;
      throw new SqliteError(`no such table: ${name}`, "no_such_table");
    }
    if (virtual) {
      this.virtualTables.delete(key);
      this.schemaVersion++;
      return true;
    }
    for (const [indexKey, index] of this.indexes) {
      if (keyOf(index.tableName) === key) this.indexes.delete(indexKey);
    }
    this.dropTriggersForTable(bare);
    this.tables.delete(key);
    this.tempObjects.delete(key);
    const sequence = this.tables.get("sqlite_sequence");
    if (sequence)
      for (const row of sequence.scan())
        if (sequence.cell(row, "name") === bare) this.ensureWritableTableForDml(sequence).delete(row.rowid);
    this.schemaVersion++;
    return true;
  }

  renameTable(oldName: string, newName: string): Table {
    const { schema: oldSchema, bare: oldBare } = splitQualifiedName(oldName);
    if (oldSchema !== null) {
      return this.databaseForSchema(oldSchema, oldName).renameTable(oldBare, splitQualifiedName(newName).bare);
    }
    const oldKey = keyOf(oldBare);
    const table = this.getWritableTable(oldName);
    const { schema: newSchema, bare: newBare } = splitQualifiedName(newName);
    if (newSchema !== null) {
      throw new SqliteError(`no such table: ${newName}`, "no_such_table");
    }
    this.assertSchemaNameAvailable(newBare);
    this.tables.delete(oldKey);
    table.name = newBare;
    table.rebuildColIndex();
    this.tables.set(keyOf(newBare), table);
    if (this.tempObjects.delete(oldKey)) this.tempObjects.add(keyOf(newBare));
    const sequence = this.tables.get("sqlite_sequence");
    if (sequence)
      for (const row of sequence.scan())
        if (sequence.cell(row, "name") === oldBare)
          this.ensureWritableTableForDml(sequence).update(row.rowid, { name: newBare });
    for (const index of [...this.indexes.values()]) {
      if (keyOf(index.tableName) !== oldKey) continue;
      const writable = this.ensureWritableIndex(index);
      writable.tableName = newBare;
      if (!writable.originalSql && writable.name.toLowerCase().startsWith(`sqlite_autoindex_${oldKey}_`)) {
        const oldIndexName = writable.name;
        writable.name = `sqlite_autoindex_${newBare}_${oldIndexName.slice(oldIndexName.lastIndexOf("_") + 1)}`;
        writable.store = writable.store.clone(writable.name);
        this.indexes.delete(keyOf(oldIndexName));
        this.indexes.set(keyOf(writable.name), writable);
        table.indexes = table.indexes.map((name) => (name === oldIndexName ? writable.name : name));
      }
    }
    for (const [key, trigger] of this.triggers) {
      if (keyOf(trigger.tableName) !== oldKey) continue;
      this.triggers.set(key, { ...trigger, tableName: newBare });
    }
    this.schemaVersion++;
    return table;
  }

  createView(stmt: CreateViewStmt, originalSql: string | null = null): ViewInfo {
    const { schema, bare } = splitQualifiedName(stmt.name);
    if (schema !== null) {
      return this.databaseForSchema(schema, stmt.name).createView(
        { ...stmt, name: bare, temp: stmt.temp || schema.toLowerCase() === "temp" },
        originalSql,
      );
    }
    const key = keyOf(bare);
    const existing = this.views.get(key);
    if (existing && stmt.ifNotExists) return existing;
    if (existing) throw new SqliteError(`view ${bare} already exists`);
    this.assertSchemaNameAvailable(bare);
    const view: ViewInfo = {
      name: bare,
      columns: stmt.columns ? [...stmt.columns] : null,
      select: structuredClone(stmt.select),
      originalSql,
    };
    this.views.set(key, view);
    if (stmt.temp) this.tempObjects.add(key);
    this.schemaVersion++;
    return view;
  }

  dropView(name: string, ifExists = false): boolean {
    const { schema, bare } = splitQualifiedName(name);
    if (schema !== null) {
      return this.databaseForSchema(schema, name).dropView(bare, ifExists);
    }
    const deleted = this.views.delete(keyOf(bare));
    if (!deleted && !ifExists) throw new SqliteError(`no such view: ${name}`, "other");
    if (deleted) this.schemaVersion++;
    return deleted;
  }

  createIndex(stmt: CreateIndexStmt, originalSql: string | null = null): IndexInfo {
    const table = this.getWritableTable(stmt.table);
    const { schema, bare } = splitQualifiedName(stmt.name);
    const target = schema !== null ? this.databaseForSchema(schema, stmt.name) : this.databaseForTable(table);
    const key = keyOf(bare);
    const existing = target.indexes.get(key);
    if (existing && stmt.ifNotExists) return existing;
    if (existing) throw new SqliteError(`index ${bare} already exists`, "other");
    target.assertSchemaNameAvailable(bare);
    for (const indexed of stmt.columns) {
      if (indexed.expr) continue;
      if (!table.columns.some((column) => keyOf(column.name) === keyOf(indexed.name))) {
        throw new SqliteError(`no such column: ${indexed.name}`, "no_such_column");
      }
    }
    const index: IndexInfo = {
      name: bare,
      tableName: table.name,
      unique: stmt.unique,
      columns: keyColumnsOf(stmt.columns, table),
      where: stmt.where ? structuredClone(stmt.where) : null,
      originalSql,
      store: new IndexStore(bare),
    };
    target.indexes.set(key, index);
    table.indexes.push(index.name);
    target.schemaVersion++;
    return index;
  }

  dropIndex(name: string, ifExists = false): boolean {
    const { schema, bare } = splitQualifiedName(name);
    const target = schema !== null ? this.databaseForSchema(schema, name) : this;
    const key = keyOf(bare);
    const index = target.indexes.get(key);
    if (!index) {
      if (ifExists) return false;
      throw new SqliteError(`no such index: ${name}`, "other");
    }
    if (!index.originalSql)
      throw new SqliteError("index associated with UNIQUE or PRIMARY KEY constraint cannot be dropped", "other");
    target.indexes.delete(key);
    const table = target.tables.get(keyOf(index.tableName));
    if (table) {
      const writable = target.ensureWritableTable(table);
      writable.indexes = writable.indexes.filter((item) => keyOf(item) !== key);
    }
    target.schemaVersion++;
    return true;
  }

  createTrigger(info: TriggerInfo): TriggerInfo {
    const { schema, bare } = splitQualifiedName(info.name);
    const target = schema !== null ? this.databaseForSchema(schema, info.name) : this;
    const key = keyOf(bare);
    target.assertSchemaNameAvailable(bare);
    const trigger: TriggerInfo = {
      ...info,
      name: bare,
      body: structuredClone(info.body),
      when: info.when ? structuredClone(info.when) : null,
      updateColumns: info.updateColumns ? [...info.updateColumns] : null,
    };
    target.triggers.set(key, trigger);
    target.schemaVersion++;
    return trigger;
  }

  dropTrigger(name: string, ifExists = false): boolean {
    const { schema, bare } = splitQualifiedName(name);
    const target = schema !== null ? this.databaseForSchema(schema, name) : this;
    const key = keyOf(bare);
    const deleted = target.triggers.delete(key);
    if (!deleted && !ifExists) throw new SqliteError(`no such trigger: ${name}`, "other");
    if (deleted) target.schemaVersion++;
    return deleted;
  }

  dropTriggersForTable(tableName: string): void {
    const key = keyOf(tableName);
    for (const [triggerKey, trigger] of this.triggers) {
      if (keyOf(trigger.tableName) === key) this.triggers.delete(triggerKey);
    }
  }

  /** Take a new {@link revision}. Call it before changing anything, so a failure part way counts. */
  touch(): void {
    this.revision = ++lastRevision;
  }

  recordChange(count: number, lastInsertRowid?: Rowid): void {
    this.changes = count;
    this.totalChanges += count;
    if (lastInsertRowid !== undefined) this.lastInsertRowid = lastInsertRowid;
  }

  clone(): DatabaseState {
    const copy = new DatabaseState();
    for (const [key, table] of this.tables) copy.tables.set(key, table.clone());
    for (const [key, table] of this.virtualTables) copy.virtualTables.set(key, table.clone());
    for (const [key, view] of this.views) {
      copy.views.set(key, {
        name: view.name,
        columns: view.columns ? [...view.columns] : null,
        select: structuredClone(view.select),
        originalSql: view.originalSql,
      });
    }
    for (const [key, index] of this.indexes) {
      copy.indexes.set(key, {
        name: index.name,
        tableName: index.tableName,
        unique: index.unique,
        columns: structuredClone(index.columns),
        where: index.where ? structuredClone(index.where) : null,
        originalSql: index.originalSql,
        store: index.store.clone(),
      });
    }
    for (const [key, trigger] of this.triggers) {
      copy.triggers.set(key, {
        name: trigger.name,
        tableName: trigger.tableName,
        timing: trigger.timing,
        event: trigger.event,
        when: trigger.when ? structuredClone(trigger.when) : null,
        forEachRow: trigger.forEachRow,
        body: structuredClone(trigger.body),
        updateColumns: trigger.updateColumns ? [...trigger.updateColumns] : null,
        originalSql: trigger.originalSql,
      });
    }
    for (const [name, attached] of this.attached) {
      copy.attached.set(name, { state: attached.state.clone(), filename: attached.filename });
    }
    copy.revision = this.revision;
    copy.lastInsertRowid = this.lastInsertRowid;
    copy.changes = this.changes;
    copy.totalChanges = this.totalChanges;
    copy.foreignKeysEnabled = this.foreignKeysEnabled;
    copy.caseSensitiveLike = this.caseSensitiveLike;
    copy.version = this.version;
    copy.schema = this.schema;
    copy.userVersion = this.userVersion;
    copy.tempStore = this.tempStore;
    copy.busyTimeout = this.busyTimeout;
    copy.recursiveTriggers = this.recursiveTriggers;
    copy.tempObjects = new Set(this.tempObjects);
    return copy;
  }

  /** Share table/index objects with the live state. Callers must freeze first. */
  cloneShallow(): DatabaseState {
    const copy = new DatabaseState();
    copy.tables = new Map(this.tables);
    for (const [key, table] of this.virtualTables) copy.virtualTables.set(key, table.clone());
    copy.views = new Map(this.views);
    copy.indexes = new Map(this.indexes);
    copy.triggers = new Map(this.triggers);
    for (const [name, attached] of this.attached) {
      copy.attached.set(name, { state: attached.state.cloneShallow(), filename: attached.filename });
    }
    copy.revision = this.revision;
    copy.lastInsertRowid = this.lastInsertRowid;
    copy.changes = this.changes;
    copy.totalChanges = this.totalChanges;
    copy.foreignKeysEnabled = this.foreignKeysEnabled;
    copy.caseSensitiveLike = this.caseSensitiveLike;
    copy.version = this.version;
    copy.schema = this.schema;
    copy.userVersion = this.userVersion;
    copy.tempStore = this.tempStore;
    copy.busyTimeout = this.busyTimeout;
    copy.recursiveTriggers = this.recursiveTriggers;
    copy.tempObjects = new Set(this.tempObjects);
    return copy;
  }

  /**
   * Have writes copy a table or index first, so that a shallow copy of this state stays as it is.
   * Gives what was not frozen before: only that may be thawed again, as a snapshot can hold the rest.
   */
  freezeShared(): { frozen: boolean }[] {
    const parts = [...this.tables.values(), ...[...this.indexes.values()].map(({ store }) => store)];
    const fresh = parts.filter(({ frozen }) => !frozen);
    for (const part of fresh) part.freeze();
    return [...fresh, ...[...this.attached.values()].flatMap(({ state }) => state.freezeShared())];
  }

  getWritableTable(name: string): Table {
    const { schema, bare } = splitQualifiedName(name);
    if (schema !== null) {
      return this.databaseForSchema(schema, name).getWritableTable(bare);
    }
    const table = this.getTable(bare);
    return this.ensureWritableTable(table);
  }

  ensureWritableTable(table: Table): Table {
    if (!table.frozen) {
      table.ownSchema();
      return table;
    }
    const key = keyOf(table.name);
    const copy = table.clone();
    this.tables.set(key, copy);
    return copy;
  }

  getWritableTableForDml(name: string): Table {
    const { schema, bare } = splitQualifiedName(name);
    if (schema !== null) return this.databaseForSchema(schema, name).getWritableTableForDml(bare);
    return this.ensureWritableTableForDml(this.getTable(bare));
  }

  ensureWritableTableForDml(table: Table): Table {
    if (!table.frozen) return table;
    const copy = table.cloneForDml();
    this.tables.set(keyOf(table.name), copy);
    return copy;
  }

  getWritableIndex(name: string): IndexInfo {
    const key = keyOf(name);
    const index = this.indexes.get(key);
    if (!index) throw new SqliteError(`no such index: ${name}`, "other");
    return this.ensureWritableIndex(index);
  }

  ensureWritableIndex(index: IndexInfo): IndexInfo {
    if (!index.store.frozen && !sharedIndexSchemas.has(index)) return index;
    const copy: IndexInfo = {
      name: index.name,
      tableName: index.tableName,
      unique: index.unique,
      columns: structuredClone(index.columns),
      where: index.where ? structuredClone(index.where) : null,
      originalSql: index.originalSql,
      store: index.store.frozen ? index.store.clone() : index.store,
    };
    this.indexes.set(keyOf(index.name), copy);
    return copy;
  }

  ensureWritableIndexForDml(index: IndexInfo): IndexInfo {
    if (!index.store.frozen) return index;
    const copy = { ...index, store: index.store.clone() };
    sharedIndexSchemas.add(index);
    sharedIndexSchemas.add(copy);
    this.indexes.set(keyOf(index.name), copy);
    return copy;
  }

  replaceWith(state: DatabaseState, options?: { adopt?: boolean }): void {
    const copy = options?.adopt ? state : state.clone();
    this.tables = copy.tables;
    this.virtualTables = copy.virtualTables;
    this.views = copy.views;
    this.indexes = copy.indexes;
    this.triggers = copy.triggers;
    this.attached = copy.attached;
    this.revision = copy.revision;
    this.lastInsertRowid = copy.lastInsertRowid;
    this.changes = copy.changes;
    this.totalChanges = copy.totalChanges;
    this.foreignKeysEnabled = copy.foreignKeysEnabled;
    this.caseSensitiveLike = copy.caseSensitiveLike;
    this.version = copy.version;
    this.schema = copy.schema;
    this.userVersion = copy.userVersion;
    this.tempStore = copy.tempStore;
    this.busyTimeout = copy.busyTimeout;
    this.recursiveTriggers = copy.recursiveTriggers;
    this.tempObjects = new Set(copy.tempObjects);
  }

  private assertSchemaNameAvailable(name: string): void {
    const key = keyOf(name);
    if (
      this.tables.has(key) ||
      this.views.has(key) ||
      this.indexes.has(key) ||
      this.virtualTables.has(key) ||
      this.triggers.has(key)
    ) {
      throw new SqliteError(`object already exists: ${name}`, "other");
    }
  }
}

export function splitQualifiedName(name: string): { schema: string | null; bare: string } {
  const dot = name.indexOf(".");
  if (dot < 0) return { schema: null, bare: name };
  return { schema: name.slice(0, dot), bare: name.slice(dot + 1) };
}

/** What an index is made of. A column of the table keeps the collation it was declared with, unless the index names one. */
function keyColumnsOf(columns: readonly IndexedColumn[], table: Table): IndexedColumn[] {
  return structuredClone(columns).map((column) => {
    const declared = column.expr ? undefined : table.columns.find(({ name }) => keyOf(name) === keyOf(column.name));
    return { ...column, collate: column.collate ?? declared?.collate ?? null };
  });
}

function keyOf(name: string): string {
  return name.toLowerCase();
}
