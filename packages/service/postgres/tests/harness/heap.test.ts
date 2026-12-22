import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { KeyIndex, OrderIndex } from "../../src/indexes/index.ts";
import { type Key, valueKey } from "../../src/indexes/keys.ts";
import { Heap } from "../../src/storage/heap.ts";
import type { Datum } from "../../src/types/value.ts";
import { fuzzAssertConfig } from "../fuzz/config.ts";

/** What a table holds, kept the plain way: rows and their identities in arrays that nobody shares. */
interface Model {
  rows: Datum[][];
  ids: number[];
  nextId: number;
}

interface Version {
  heap: Heap;
  model: Model;
}

const keyOf = (row: Datum[]): Key | null => (row[0] === null ? null : valueKey("int4", row[0]!));
const byKey = () => new KeyIndex((row) => keyOf(row));
const byValue = () =>
  new OrderIndex(
    (row) => row[0] ?? null,
    (a, b) => (a as number) - (b as number),
  );

function check({ heap, model }: Version, indexes: boolean): void {
  expect(heap.count).toBe(model.rows.length);
  model.rows.forEach((row, position) => {
    expect(heap.at(position)).toBe(row);
    expect(heap.idAt(position)).toBe(model.ids[position]!);
    expect(heap.positionOf(model.ids[position]!)).toBe(position);
  });
  expect(heap.at(model.rows.length)).toBeUndefined();
  if (!indexes) return;
  const keys = heap.derive("key", byKey, undefined);
  for (let value = 0; value < 6; value++) {
    const expected = model.ids.filter((_, position) => model.rows[position]![0] === value);
    expect(keys.ids(valueKey("int4", value))).toEqual(expected);
    expect(keys.has(valueKey("int4", value))).toBe(expected.length > 0);
    expect(keys.first(valueKey("int4", value), expected[0])).toBe(expected[1] ?? null);
  }
  const order = heap.derive("order", byValue, undefined);
  const last = (value: Datum) => (value === null ? Number.POSITIVE_INFINITY : (value as number));
  const sorted = model.ids
    .map((id, position) => ({ id, value: last(model.rows[position]![0]!) }))
    .sort((a, b) => (a.value === b.value ? a.id - b.id : a.value < b.value ? -1 : 1));
  expect(order.ids(0, order.size)).toEqual(sorted.map(({ id }) => id));
  expect(order.rank(3)).toBe(sorted.filter(({ value }) => value < 3).length);
  expect(order.rank(3, true)).toBe(sorted.filter(({ value }) => value <= 3).length);
}

const value = fc.option(fc.nat(5), { nil: null });
const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("append" as const), value }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("replace" as const), at: fc.nat(), value }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("remove" as const), at: fc.nat() }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("removeAll" as const), every: fc.integer({ min: 1, max: 4 }) }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("fork" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("lend" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("rewrite" as const) }) },
);

test("versions of a table and their indexes hold what plain copies of the rows would", () => {
  fc.assert(
    fc.property(fc.nat(12), fc.array(fc.tuple(fc.nat(), step, fc.boolean()), { maxLength: 60 }), (rows, steps) => {
      const first = Array.from({ length: rows }, (_, at): Datum[] => [at % 6, at]);
      const versions: Version[] = [
        { heap: new Heap(first.slice()), model: { rows: first, ids: first.map((_, at) => at), nextId: rows } },
      ];
      for (const [pick, change, indexes] of steps) {
        const version = versions[pick % versions.length]!;
        const { heap, model } = version;
        const at = "at" in change && model.rows.length > 0 ? change.at % model.rows.length : -1;
        if (change.kind === "append") {
          const row: Datum[] = [change.value, "new"];
          expect(heap.append(row)).toBe(model.rows.length);
          model.rows.push(row);
          model.ids.push(model.nextId++);
        } else if (change.kind === "replace" && at >= 0) {
          const row: Datum[] = [change.value, "replaced"];
          heap.replace(at, row);
          model.rows[at] = row;
        } else if (change.kind === "remove" && at >= 0) {
          heap.remove(at);
          model.rows.splice(at, 1);
          model.ids.splice(at, 1);
        } else if (change.kind === "removeAll") {
          const gone = model.rows.map((_, position) => position).filter((position) => position % change.every === 0);
          heap.removeAll(gone);
          model.rows = model.rows.filter((_, position) => position % change.every !== 0);
          model.ids = model.ids.filter((_, position) => position % change.every !== 0);
        } else if (change.kind === "fork" && versions.length < 6) {
          versions.push({ heap: heap.fork(), model: { ...model, rows: model.rows.slice(), ids: model.ids.slice() } });
        } else if (change.kind === "lend") {
          const lent = heap.toArray();
          const before = lent.slice();
          heap.append([1, "after lending"]);
          model.rows.push(heap.at(model.rows.length)!);
          model.ids.push(model.nextId++);
          expect(lent).toEqual(before);
        } else if (change.kind === "rewrite") {
          heap.rewrite().reverse();
          heap.forget();
          model.rows.reverse();
          model.ids = model.rows.map((_, position) => position);
          model.nextId = model.rows.length;
        }
        check(version, indexes);
      }
      for (const version of versions) check(version, true);
    }),
    fuzzAssertConfig(200),
  );
});
