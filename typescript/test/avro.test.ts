import { describe, expect, it } from "vitest";

import {
  AvroError,
  decodeBinary,
  encodeBinary,
  parseSchema,
  readContainer,
  writeContainer,
  type AvroSchema,
} from "../src/index.js";
import { fixture, fixtureJson, plain } from "./helpers.js";

const typesSchema = (): AvroSchema => readContainer(fixture("types-null.avro")).schema;

describe("readContainer (files written by fastavro)", () => {
  for (const codec of ["null", "deflate"]) {
    it(`decodes all Avro types, codec ${codec}, several blocks`, () => {
      const container = readContainer(fixture(`types-${codec}.avro`));
      expect(container.codec).toBe(codec);
      expect(plain(container.records)).toEqual(fixtureJson("types.json"));
    });
  }

  it("decodes the project list", () => {
    const { records } = readContainer(fixture("project-list.avro"));
    expect(records).toEqual([fixtureJson("project-list.json")]);
  });

  it("decodes a project", () => {
    const { records } = readContainer(fixture("project-skeleton.avro"));
    expect(records).toEqual([fixtureJson("project-skeleton.json")]);
  });
});

describe("writeContainer", () => {
  it("round-trips all types with both codecs", () => {
    const schema = typesSchema();
    const records = readContainer(fixture("types-null.avro")).records;
    for (const codec of ["null", "deflate"] as const) {
      const data = writeContainer(schema, records, { codec });
      const back = readContainer(data);
      expect(back.codec).toBe(codec);
      expect(back.records).toEqual(records);
    }
  });

  it("writes reproducible output with a fixed sync marker", () => {
    const sync = new Uint8Array(16).fill(7);
    const a = writeContainer("string", ["x"], { syncMarker: sync });
    const b = writeContainer("string", ["x"], { syncMarker: sync });
    expect(a).toEqual(b);
    expect(() => writeContainer("string", ["x"], { syncMarker: new Uint8Array(3) })).toThrow(AvroError);
  });

  it("writes an empty container", () => {
    expect(readContainer(writeContainer("long", [])).records).toEqual([]);
  });
});

describe("binary encoding", () => {
  it("encodes longs like the reference (zig-zag varint)", () => {
    expect(Array.from(encodeBinary("long", 0))).toEqual([0]);
    expect(Array.from(encodeBinary("long", -1))).toEqual([1]);
    expect(Array.from(encodeBinary("long", 1))).toEqual([2]);
    expect(Array.from(encodeBinary("long", -64))).toEqual([0x7f]);
    expect(Array.from(encodeBinary("long", 64))).toEqual([0x80, 0x01]);
    for (const n of [
      0,
      1,
      -1,
      300,
      -300,
      2 ** 31,
      -(2 ** 31) - 1,
      Number.MAX_SAFE_INTEGER,
      -Number.MAX_SAFE_INTEGER,
    ]) {
      expect(decodeBinary("long", encodeBinary("long", n))).toBe(n);
    }
    expect(decodeBinary("long", encodeBinary("long", 5n))).toBe(5);
  });

  it("picks the matching union branch", () => {
    const schema: AvroSchema = ["null", "string", "long", { type: "array", items: "string" }];
    for (const v of [null, "a", 7, ["x"]]) expect(decodeBinary(schema, encodeBinary(schema, v))).toEqual(v);
    expect(() => encodeBinary(schema, true)).toThrow(/no branch/);
  });

  it("uses field defaults and reports the path of errors", () => {
    const schema: AvroSchema = {
      type: "record",
      name: "R",
      fields: [
        { name: "a", type: "string" },
        { name: "b", type: "long", default: 42 },
        { name: "n", type: { type: "record", name: "N", fields: [{ name: "x", type: "boolean" }] } },
      ],
    };
    const parsed = parseSchema(schema);
    expect(decodeBinary(parsed, encodeBinary(parsed, { a: "z", n: { x: true } }))).toEqual({
      a: "z",
      b: 42,
      n: { x: true },
    });
    expect(() => encodeBinary(parsed, { n: { x: true } })).toThrow("$.a: missing field");
    expect(() => encodeBinary(parsed, { a: 1, n: { x: true } })).toThrow("$.a: expected a string");
    expect(() => encodeBinary(parsed, { a: "", n: { x: 1 } })).toThrow("$.n.x: expected a boolean");
    expect(() => encodeBinary(parsed, { a: "", b: 1.5, n: { x: true } })).toThrow("$.b: expected an integer");
  });

  it("rejects values of the wrong type", () => {
    const cases: Array<[AvroSchema, unknown]> = [
      ["null", 1],
      ["double", "x"],
      ["bytes", "x"],
      [{ type: "enum", name: "E", symbols: ["A"] }, "B"],
      [{ type: "fixed", name: "F", size: 2 }, new Uint8Array(3)],
      [{ type: "array", items: "long" }, {}],
      [{ type: "map", values: "long" }, []],
      [{ type: "record", name: "R", fields: [] }, "x"],
      ["long", Number.MAX_SAFE_INTEGER + 2],
    ];
    for (const [schema, value] of cases) expect(() => encodeBinary(schema, value)).toThrow(AvroError);
  });

  it("rejects unknown and invalid schemas", () => {
    expect(() => parseSchema("Nope")).toThrow(/Unknown Avro type/);
    expect(() => parseSchema(42 as unknown as AvroSchema)).toThrow(/Invalid Avro schema/);
  });

  it("supports recursive and namespaced types", () => {
    const schema: AvroSchema = {
      type: "record",
      name: "Node",
      namespace: "x.y",
      fields: [
        { name: "v", type: { type: "long", logicalType: "timestamp-millis" } },
        { name: "next", type: ["null", "x.y.Node"] },
        { name: "same", type: ["null", "Node"] },
      ],
    };
    const value = { v: 1, next: { v: 2, next: null, same: null }, same: null };
    expect(decodeBinary(schema, encodeBinary(schema, value))).toEqual(value);
  });

  it("detects truncated data", () => {
    expect(() => decodeBinary("string", Uint8Array.of(10, 65))).toThrow(/end of Avro data/);
    expect(() => decodeBinary({ type: "enum", name: "E", symbols: ["A"] }, Uint8Array.of(4))).toThrow(
      /out of range/,
    );
    expect(() => decodeBinary(["null"], Uint8Array.of(4))).toThrow(/out of range/);
    expect(() => decodeBinary("long", new Uint8Array(12).fill(0xff))).toThrow();
  });
});

describe("readContainer errors", () => {
  it("rejects data without magic bytes", () => {
    expect(() => readContainer(new TextEncoder().encode("hello"))).toThrow(/magic/);
  });

  it("detects a broken sync marker", () => {
    const data = writeContainer("string", ["x"], { codec: "null" });
    data[data.length - 1]! ^= 0xff;
    expect(() => readContainer(data)).toThrow(/sync marker/);
  });

  it("rejects unsupported codecs and missing schemas", () => {
    const meta = (entries: Record<string, string>): Uint8Array => {
      const map = encodeBinary(
        { type: "map", values: "bytes" },
        Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, new TextEncoder().encode(v)])),
      );
      return Uint8Array.from([0x4f, 0x62, 0x6a, 1, ...map, ...new Uint8Array(16)]);
    };
    expect(() => readContainer(meta({ "avro.schema": '"long"', "avro.codec": "snappy" }))).toThrow(/codec/);
    expect(() => readContainer(meta({ "avro.codec": "null" }))).toThrow(/without schema/);
    expect(readContainer(meta({ "avro.schema": '"long"' })).codec).toBe("null");
  });
});
