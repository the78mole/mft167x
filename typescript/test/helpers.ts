import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { readContainer, type ByteChannel } from "../src/index.js";

export const FIXTURES = fileURLToPath(new URL("../../spec/fixtures/synthetic/", import.meta.url));

export const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(FIXTURES + name));
export const fixtureJson = <T = unknown>(name: string): T =>
  JSON.parse(readFileSync(FIXTURES + name, "utf8")) as T;

/** Turn Uint8Array values into plain arrays, to compare with the JSON fixtures. */
export function plain(value: unknown): unknown {
  if (value instanceof Uint8Array) return Array.from(value);
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

export interface FakeTesterOptions {
  /** Bytes per delivered chunk (simulates USB packets). */
  chunkSize?: number;
  /** Line ending after ACK and size lines. */
  eol?: string;
  /** Answer of ID. */
  id?: string;
  projectList?: Uint8Array;
  projects?: Record<string, Uint8Array>;
  /** First status (after QWP <len>) and final status (after the data). */
  qwpAck?: string;
  qwpStatus?: string;
  qdpStatus?: string;
  clock?: number;
  /** Commands the tester ignores (no answer at all). */
  silent?: string[];
}

/**
 * A simulated tester behind a {@link ByteChannel}: answers the ASCII commands of
 * `spec/protocol.md` with fixture data.
 */
export class FakeTester implements ByteChannel {
  readonly commands: string[] = [];
  written: Uint8Array | null = null;
  deleted: string[] = [];
  clock: number;
  closed = false;
  private rxQueue: Uint8Array[] = [];
  private waiter: ((v: Uint8Array | null) => void) | null = null;
  private line = "";
  private pendingWrite: { length: number; data: Uint8Array[]; received: number } | null = null;

  constructor(readonly options: FakeTesterOptions = {}) {
    this.clock = options.clock ?? 1_797_220_800;
  }

  private send(data: Uint8Array): void {
    const size = this.options.chunkSize ?? 64;
    for (let i = 0; i < data.length; i += size) {
      const chunk = data.slice(i, i + size);
      setTimeout(() => this.deliver(chunk), 1);
    }
  }

  private deliver(chunk: Uint8Array): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(chunk);
    } else this.rxQueue.push(chunk);
  }

  private frame(payload: Uint8Array | undefined): Uint8Array {
    const eol = this.options.eol ?? "\r";
    if (!payload) return enc(`1${eol}`);
    return concat(enc(`0${eol}${payload.length}${eol}`), payload);
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.pendingWrite) {
      const pw = this.pendingWrite;
      pw.data.push(data.slice());
      pw.received += data.length;
      if (pw.received >= pw.length) {
        this.written = concat(...pw.data);
        this.pendingWrite = null;
        this.send(enc(`${this.options.qwpStatus ?? "0"}\r`));
      }
      return;
    }
    this.line += new TextDecoder().decode(data);
    let idx: number;
    while ((idx = this.line.indexOf("\r")) >= 0) {
      const cmd = this.line.slice(0, idx);
      this.line = this.line.slice(idx + 1);
      this.handle(cmd);
    }
  }

  private handle(cmd: string): void {
    this.commands.push(cmd);
    const [op, arg] = cmd.split(" ");
    if (this.options.silent?.includes(op!)) return;
    switch (op) {
      case "ID":
        this.send(enc(this.options.id ?? "0\rFLUKE1674FC,1.3.1,5,1,0,12345678\r"));
        break;
      case "RLP":
        this.send(this.frame(this.options.projectList));
        break;
      case "QRP":
        this.send(this.frame(this.options.projects?.[arg ?? ""]));
        break;
      case "XG":
        this.send(enc(`0\r${this.clock}\r`));
        break;
      case "XS":
        this.clock = Number(arg);
        this.send(enc("0\r"));
        break;
      case "QWP": {
        const ack = this.options.qwpAck ?? "0";
        if (ack === "0") this.pendingWrite = { length: Number(arg), data: [], received: 0 };
        this.send(enc(`${ack}\r`));
        break;
      }
      case "QDP":
        this.deleted.push(arg ?? "");
        this.send(enc(`${this.options.qdpStatus ?? "0"}\r`));
        break;
      default:
        this.send(enc("1\r"));
    }
  }

  read(): Promise<Uint8Array | null> {
    const chunk = this.rxQueue.shift();
    if (chunk) return Promise.resolve(chunk);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => (this.waiter = resolve));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.waiter?.(null);
    this.waiter = null;
  }

  /** Decode what was written with QWP. */
  writtenProject(): unknown {
    return this.written ? readContainer(this.written).records[0] : null;
  }
}
