/**
 * Minimal Apache Avro implementation: binary encoding and object container files
 * (codecs `null` and `deflate`).
 *
 * The tester transfers project lists and projects as Avro object container files with
 * the schema embedded in the header (see `spec/protocol.md`, "Payload format"). This
 * module has no Node.js dependencies, so it runs unchanged in the browser.
 *
 * Value mapping: records and maps become plain objects, arrays stay arrays, `long`
 * becomes `number` (exact up to 2^53, which covers all millisecond timestamps), `bytes`
 * and `fixed` become `Uint8Array`, enums become their symbol string, and unions decode
 * to the plain value of the selected branch (like `fastavro` in Python).
 */

import { deflateSync, inflateSync } from "fflate";

/** An Avro schema in its JSON form. */
export type AvroSchema = string | AvroSchema[] | { type: AvroSchema; [key: string]: unknown };

/** The schema does not fit the data (decoding) or the data does not fit the schema (encoding). */
export class AvroError extends Error {
  override name = "AvroError";
}

const MAGIC = [0x4f, 0x62, 0x6a, 0x01]; // "Obj\x01"
const SYNC_SIZE = 16;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

// ---------------------------------------------------------------------------
// Parsed schema
// ---------------------------------------------------------------------------

type Primitive = "null" | "boolean" | "int" | "long" | "float" | "double" | "bytes" | "string";
const PRIMITIVES = new Set<string>(["null", "boolean", "int", "long", "float", "double", "bytes", "string"]);

interface Field {
  name: string;
  type: Type;
  default?: unknown;
  hasDefault: boolean;
}

type Type =
  | { kind: "primitive"; name: Primitive }
  | { kind: "record"; name: string; fields: Field[] }
  | { kind: "enum"; name: string; symbols: string[] }
  | { kind: "fixed"; name: string; size: number }
  | { kind: "array"; items: Type }
  | { kind: "map"; values: Type }
  | { kind: "union"; branches: Type[] };

function fullName(name: string, namespace: string | undefined): string {
  if (name.includes(".") || !namespace) return name;
  return `${namespace}.${name}`;
}

function namespaceOf(full: string): string | undefined {
  const idx = full.lastIndexOf(".");
  return idx > 0 ? full.slice(0, idx) : undefined;
}

/** Parse a JSON schema into the internal representation; named types may refer to each other. */
export function parseSchema(schema: AvroSchema): ParsedSchema {
  const named = new Map<string, Type>();

  const parse = (s: AvroSchema, namespace: string | undefined): Type => {
    if (typeof s === "string") {
      if (PRIMITIVES.has(s)) return { kind: "primitive", name: s as Primitive };
      const found = named.get(fullName(s, namespace)) ?? named.get(s);
      if (!found) throw new AvroError(`Unknown Avro type: ${s}`);
      return found;
    }
    if (Array.isArray(s)) {
      return { kind: "union", branches: s.map((b) => parse(b, namespace)) };
    }
    if (typeof s !== "object" || s === null) throw new AvroError(`Invalid Avro schema: ${JSON.stringify(s)}`);
    const t = s.type;
    if (typeof t !== "string") return parse(t, namespace);
    switch (t) {
      case "record":
      case "error": {
        const ns = typeof s.namespace === "string" ? s.namespace : namespace;
        const name = fullName(String(s.name), ns);
        const record: Type = { kind: "record", name, fields: [] };
        named.set(name, record); // register first: records may be recursive
        const innerNs = namespaceOf(name);
        for (const f of (s.fields as Array<Record<string, unknown>>) ?? []) {
          record.fields.push({
            name: String(f.name),
            type: parse(f.type as AvroSchema, innerNs),
            default: f.default,
            hasDefault: Object.prototype.hasOwnProperty.call(f, "default"),
          });
        }
        return record;
      }
      case "enum": {
        const ns = typeof s.namespace === "string" ? s.namespace : namespace;
        const type: Type = {
          kind: "enum",
          name: fullName(String(s.name), ns),
          symbols: (s.symbols as string[]) ?? [],
        };
        named.set(type.name, type);
        return type;
      }
      case "fixed": {
        const ns = typeof s.namespace === "string" ? s.namespace : namespace;
        const type: Type = { kind: "fixed", name: fullName(String(s.name), ns), size: Number(s.size) };
        named.set(type.name, type);
        return type;
      }
      case "array":
        return { kind: "array", items: parse(s.items as AvroSchema, namespace) };
      case "map":
        return { kind: "map", values: parse(s.values as AvroSchema, namespace) };
      default:
        // primitive in object form, e.g. {"type": "long", "logicalType": "timestamp-millis"}
        return parse(t, namespace);
    }
  };

  return { root: parse(schema, undefined) };
}

/** A schema prepared for encoding and decoding. */
export interface ParsedSchema {
  readonly root: Type;
}

// ---------------------------------------------------------------------------
// Binary decoding
// ---------------------------------------------------------------------------

class Reader {
  pos = 0;
  private readonly view: DataView;

  constructor(readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  private need(n: number): void {
    if (this.pos + n > this.buf.length) throw new AvroError("Unexpected end of Avro data.");
  }

  long(): number {
    let result = 0;
    let factor = 1;
    for (let i = 0; i < 10; i++) {
      this.need(1);
      const b = this.buf[this.pos++]!;
      result += (b & 0x7f) * factor;
      if ((b & 0x80) === 0) {
        if (result <= Number.MAX_SAFE_INTEGER) {
          // zig-zag decoding without 32-bit bit operations
          return result % 2 === 0 ? result / 2 : -(result + 1) / 2;
        }
        return this.bigLong(i + 1);
      }
      factor *= 128;
    }
    throw new AvroError("Invalid variable-length integer.");
  }

  /** Slow path for values beyond 2^53: decode the last `n` bytes again with BigInt. */
  private bigLong(n: number): number {
    let u = 0n;
    for (let i = 0; i < n; i++) u |= BigInt(this.buf[this.pos - n + i]! & 0x7f) << BigInt(7 * i);
    const v = (u >> 1n) ^ -(u & 1n);
    if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(-Number.MAX_SAFE_INTEGER)) {
      throw new AvroError(`Avro long ${v} is outside the safe integer range.`);
    }
    return Number(v);
  }

  bytes(n: number): Uint8Array {
    if (n < 0) throw new AvroError(`Negative length ${n}.`);
    this.need(n);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  float(): number {
    this.need(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  double(): number {
    this.need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }
}

function decodeValue(type: Type, r: Reader): unknown {
  switch (type.kind) {
    case "primitive":
      switch (type.name) {
        case "null":
          return null;
        case "boolean":
          return r.bytes(1)[0] !== 0;
        case "int":
        case "long":
          return r.long();
        case "float":
          return r.float();
        case "double":
          return r.double();
        case "bytes":
          return r.bytes(r.long()).slice();
        case "string":
          return textDecoder.decode(r.bytes(r.long()));
      }
      break;
    case "record": {
      const out: Record<string, unknown> = {};
      for (const f of type.fields) out[f.name] = decodeValue(f.type, r);
      return out;
    }
    case "enum": {
      const idx = r.long();
      const symbol = type.symbols[idx];
      if (symbol === undefined) throw new AvroError(`Enum index ${idx} out of range for ${type.name}.`);
      return symbol;
    }
    case "fixed":
      return r.bytes(type.size).slice();
    case "array": {
      const out: unknown[] = [];
      for (;;) {
        let count = r.long();
        if (count === 0) break;
        if (count < 0) {
          count = -count;
          r.long(); // block size in bytes, not needed
        }
        for (let i = 0; i < count; i++) out.push(decodeValue(type.items, r));
      }
      return out;
    }
    case "map": {
      const out: Record<string, unknown> = {};
      for (;;) {
        let count = r.long();
        if (count === 0) break;
        if (count < 0) {
          count = -count;
          r.long();
        }
        for (let i = 0; i < count; i++) {
          const key = textDecoder.decode(r.bytes(r.long()));
          out[key] = decodeValue(type.values, r);
        }
      }
      return out;
    }
    case "union": {
      const idx = r.long();
      const branch = type.branches[idx];
      if (!branch) throw new AvroError(`Union index ${idx} out of range.`);
      return decodeValue(branch, r);
    }
  }
  throw new AvroError("Unsupported Avro type.");
}

// ---------------------------------------------------------------------------
// Binary encoding
// ---------------------------------------------------------------------------

class Writer {
  private buf = new Uint8Array(1024);
  private len = 0;

  private ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  byte(b: number): void {
    this.ensure(1);
    this.buf[this.len++] = b;
  }

  long(value: number): void {
    if (!Number.isSafeInteger(value)) throw new AvroError(`Not a safe integer: ${value}`);
    if (Math.abs(value) >= 2 ** 52) {
      let u = BigInt(value) >= 0n ? BigInt(value) << 1n : (-BigInt(value) << 1n) - 1n; // zig-zag
      while (u >= 0x80n) {
        this.byte(Number(u & 0x7fn) | 0x80);
        u >>= 7n;
      }
      this.byte(Number(u));
      return;
    }
    let n = value >= 0 ? value * 2 : -value * 2 - 1; // zig-zag
    while (n >= 0x80) {
      this.byte((n % 0x80) | 0x80);
      n = Math.floor(n / 0x80);
    }
    this.byte(n);
  }

  raw(data: Uint8Array): void {
    this.ensure(data.length);
    this.buf.set(data, this.len);
    this.len += data.length;
  }

  float(v: number): void {
    this.ensure(4);
    new DataView(this.buf.buffer).setFloat32(this.len, v, true);
    this.len += 4;
  }

  double(v: number): void {
    this.ensure(8);
    new DataView(this.buf.buffer).setFloat64(this.len, v, true);
    this.len += 8;
  }

  result(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);
}

function toLong(value: unknown, path: string): number {
  if (typeof value === "bigint") value = Number(value);
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new AvroError(`${path}: expected an integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

/** Whether `value` can be written with `type` (used to pick a union branch). */
function matches(type: Type, value: unknown): boolean {
  switch (type.kind) {
    case "primitive":
      switch (type.name) {
        case "null":
          return value === null || value === undefined;
        case "boolean":
          return typeof value === "boolean";
        case "int":
        case "long":
          return (typeof value === "number" && Number.isInteger(value)) || typeof value === "bigint";
        case "float":
        case "double":
          return typeof value === "number";
        case "bytes":
          return value instanceof Uint8Array;
        case "string":
          return typeof value === "string";
      }
      return false;
    case "record":
      return isPlainObject(value) && type.fields.every((f) => f.hasDefault || f.name in value);
    case "enum":
      return typeof value === "string" && type.symbols.includes(value);
    case "fixed":
      return value instanceof Uint8Array && value.length === type.size;
    case "array":
      return Array.isArray(value);
    case "map":
      return isPlainObject(value);
    case "union":
      return type.branches.some((b) => matches(b, value));
  }
}

function encodeValue(type: Type, value: unknown, w: Writer, path: string): void {
  switch (type.kind) {
    case "primitive":
      switch (type.name) {
        case "null":
          if (value !== null && value !== undefined) throw new AvroError(`${path}: expected null`);
          return;
        case "boolean":
          if (typeof value !== "boolean") throw new AvroError(`${path}: expected a boolean`);
          w.byte(value ? 1 : 0);
          return;
        case "int":
        case "long":
          w.long(toLong(value, path));
          return;
        case "float":
        case "double":
          if (typeof value !== "number") throw new AvroError(`${path}: expected a number`);
          if (type.name === "float") w.float(value);
          else w.double(value);
          return;
        case "bytes":
          if (!(value instanceof Uint8Array)) throw new AvroError(`${path}: expected bytes (Uint8Array)`);
          w.long(value.length);
          w.raw(value);
          return;
        case "string": {
          if (typeof value !== "string") {
            throw new AvroError(`${path}: expected a string, got ${JSON.stringify(value)}`);
          }
          const data = textEncoder.encode(value);
          w.long(data.length);
          w.raw(data);
          return;
        }
      }
      return;
    case "record": {
      if (!isPlainObject(value)) throw new AvroError(`${path}: expected a record (${type.name})`);
      for (const f of type.fields) {
        let v = value[f.name];
        if (v === undefined) {
          if (!f.hasDefault) throw new AvroError(`${path}.${f.name}: missing field`);
          v = f.default;
        }
        encodeValue(f.type, v, w, `${path}.${f.name}`);
      }
      return;
    }
    case "enum": {
      const idx = typeof value === "string" ? type.symbols.indexOf(value) : -1;
      if (idx < 0) throw new AvroError(`${path}: ${JSON.stringify(value)} is not a symbol of ${type.name}`);
      w.long(idx);
      return;
    }
    case "fixed":
      if (!(value instanceof Uint8Array) || value.length !== type.size) {
        throw new AvroError(`${path}: expected ${type.size} bytes`);
      }
      w.raw(value);
      return;
    case "array": {
      if (!Array.isArray(value)) throw new AvroError(`${path}: expected an array`);
      if (value.length > 0) {
        w.long(value.length);
        value.forEach((item, i) => encodeValue(type.items, item, w, `${path}[${i}]`));
      }
      w.long(0);
      return;
    }
    case "map": {
      if (!isPlainObject(value)) throw new AvroError(`${path}: expected a map (object)`);
      const entries = Object.entries(value);
      if (entries.length > 0) {
        w.long(entries.length);
        for (const [k, v] of entries) {
          const key = textEncoder.encode(k);
          w.long(key.length);
          w.raw(key);
          encodeValue(type.values, v, w, `${path}.${k}`);
        }
      }
      w.long(0);
      return;
    }
    case "union": {
      const idx = type.branches.findIndex((b) => matches(b, value));
      if (idx < 0) throw new AvroError(`${path}: value fits no branch of the union`);
      w.long(idx);
      encodeValue(type.branches[idx]!, value, w, path);
      return;
    }
  }
}

/** Encode a single value with `schema` (Avro binary encoding, no container). */
export function encodeBinary(schema: ParsedSchema | AvroSchema, value: unknown): Uint8Array {
  const parsed = isParsed(schema) ? schema : parseSchema(schema);
  const w = new Writer();
  encodeValue(parsed.root, value, w, "$");
  return w.result();
}

/** Decode a single value with `schema` (Avro binary encoding, no container). */
export function decodeBinary(schema: ParsedSchema | AvroSchema, data: Uint8Array): unknown {
  const parsed = isParsed(schema) ? schema : parseSchema(schema);
  return decodeValue(parsed.root, new Reader(data));
}

function isParsed(schema: ParsedSchema | AvroSchema): schema is ParsedSchema {
  return typeof schema === "object" && schema !== null && !Array.isArray(schema) && "root" in schema;
}

// ---------------------------------------------------------------------------
// Object container files
// ---------------------------------------------------------------------------

/** Content of an Avro object container file. */
export interface AvroContainer {
  /** Writer schema from the header (`avro.schema`). */
  schema: AvroSchema;
  /** Compression codec from the header (`avro.codec`). */
  codec: string;
  /** All records of all blocks. */
  records: unknown[];
}

const META_SCHEMA = parseSchema({ type: "map", values: "bytes" });

/** Read an Avro object container file; the schema is taken from its header. */
export function readContainer(data: Uint8Array): AvroContainer {
  if (data.length < MAGIC.length || MAGIC.some((b, i) => data[i] !== b)) {
    throw new AvroError("Not an Avro object container file (magic bytes missing).");
  }
  const r = new Reader(data);
  r.pos = MAGIC.length;
  const meta = decodeValue(META_SCHEMA.root, r) as Record<string, Uint8Array>;
  const sync = r.bytes(SYNC_SIZE).slice();
  const schemaBytes = meta["avro.schema"];
  if (!schemaBytes) throw new AvroError("Avro container without schema.");
  const schema = JSON.parse(textDecoder.decode(schemaBytes)) as AvroSchema;
  const codec = meta["avro.codec"] ? textDecoder.decode(meta["avro.codec"]) : "null";
  if (codec !== "null" && codec !== "deflate") throw new AvroError(`Unsupported Avro codec: ${codec}`);
  const parsed = parseSchema(schema);

  const records: unknown[] = [];
  while (r.pos < data.length) {
    const count = r.long();
    const size = r.long();
    let block = r.bytes(size);
    if (codec === "deflate") block = inflateSync(block);
    const br = new Reader(block);
    for (let i = 0; i < count; i++) records.push(decodeValue(parsed.root, br));
    const marker = r.bytes(SYNC_SIZE);
    if (marker.some((b, i) => b !== sync[i])) throw new AvroError("Avro sync marker mismatch.");
  }
  return { schema, codec, records };
}

/** Options for {@link writeContainer}. */
export interface WriteContainerOptions {
  /** `deflate` (default, as the tester expects) or `null`. */
  codec?: "deflate" | "null";
  /** Sync marker, 16 bytes (default: random). Only useful for reproducible output in tests. */
  syncMarker?: Uint8Array;
}

/** Write `records` as an Avro object container file (one block). */
export function writeContainer(
  schema: AvroSchema,
  records: unknown[],
  options: WriteContainerOptions = {},
): Uint8Array {
  const codec = options.codec ?? "deflate";
  const parsed = parseSchema(schema);
  const sync = options.syncMarker ?? globalThis.crypto.getRandomValues(new Uint8Array(SYNC_SIZE));
  if (sync.length !== SYNC_SIZE) throw new AvroError("The sync marker must have 16 bytes.");

  const w = new Writer();
  w.raw(Uint8Array.from(MAGIC));
  encodeValue(
    META_SCHEMA.root,
    {
      "avro.schema": textEncoder.encode(JSON.stringify(schema)),
      "avro.codec": textEncoder.encode(codec),
    },
    w,
    "meta",
  );
  w.raw(sync);

  if (records.length > 0) {
    const block = new Writer();
    records.forEach((rec, i) => encodeValue(parsed.root, rec, block, records.length > 1 ? `$[${i}]` : "$"));
    let data = block.result();
    if (codec === "deflate") data = deflateSync(data);
    w.long(records.length);
    w.long(data.length);
    w.raw(data);
    w.raw(sync);
  }
  return w.result();
}
