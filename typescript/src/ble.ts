/**
 * Bluetooth Low Energy protocol of the 167x tester family.
 *
 * Over BLE the tester offers a download service that delivers the same Avro exports as `RLP`
 * (project list) and `QRP` (one project), and a clock characteristic like `XG` / `XS`.
 * Writing or deleting projects is not possible over BLE. See `spec/protocol.md`,
 * "Bluetooth Low Energy download".
 *
 * This module is independent of the Bluetooth API: {@link Mft167xBleClient} works on a
 * {@link BleLink}, which the Web Bluetooth transport (or a test fake) provides.
 */

import { ProtocolError, TransportError } from "./errors.js";
import {
  decodeAvroContainer,
  fromTesterSeconds,
  parseIdentification,
  toTesterSeconds,
  type DeviceInfo,
  type Mft167xReader,
  type ProjectList,
  type TesterTime,
} from "./protocol.js";
import type { QueegProject } from "./types.js";
import type { ProgressCallback } from "./client.js";

export const DOWNLOAD_SERVICE_UUID = "b6981809-7562-11e2-b50d-00163e46f8fe";
export const CONTROL_POINT_UUID = "b698293f-7562-11e2-b50d-00163e46f8fe";
export const DATA_UUID = "b6982940-7562-11e2-b50d-00163e46f8fe";
export const CLOCK_SERVICE_UUID = "b6981801-7562-11e2-b50d-00163e46f8fe";
export const CLOCK_UUID = "b698290e-7562-11e2-b50d-00163e46f8fe";

export const CLOCK_READ = 0x00;
export const CLOCK_SET = 0x01;

export const OP_PROJECT_LIST_SIZE = 0x80;
export const OP_READ_BLOCK = 0x82;
export const OP_CANCEL = 0x83;
export const OP_PROJECT_SIZE = 0x84;

export const STATUS_ACCEPTED = 0x01;
export const STATUS_COMPLETE = 0x02;
export const STATUS_FAILED = 0x03;

/** Largest block the tester hands out per read request (needs an ATT MTU of at least 503). */
export const MAX_BLOCK_SIZE = 500;
/** Block size that always fits the default ATT MTU of 23. */
export const MIN_BLOCK_SIZE = 20;

const hex = (data: Uint8Array): string => Array.from(data, (b) => b.toString(16).padStart(2, "0")).join(" ");

/** Command that prepares an export: the project list without a code (like `RLP`), else one project (like `QRP`). */
export function sizeRequest(projectCode?: string): Uint8Array {
  if (projectCode === undefined) return Uint8Array.of(OP_PROJECT_LIST_SIZE);
  return Uint8Array.of(OP_PROJECT_SIZE, ...new TextEncoder().encode(projectCode));
}

/** Command that asks for `length` bytes of the prepared export from `offset`. */
export function blockRequest(offset: number, length: number): Uint8Array {
  const out = new Uint8Array(9);
  const view = new DataView(out.buffer);
  out[0] = OP_READ_BLOCK;
  view.setUint32(1, offset, true);
  view.setUint32(5, length, true);
  return out;
}

/** Read the export size from a `02 <opcode> <u32 little endian>` reply. */
export function parseSizeReply(reply: Uint8Array): number {
  if (reply.length < 6) throw new ProtocolError(`Size reply too short: ${hex(reply)}`);
  return new DataView(reply.buffer, reply.byteOffset, reply.byteLength).getUint32(2, true);
}

/** Command that asks for the tester clock. */
export function clockReadRequest(): Uint8Array {
  return Uint8Array.of(CLOCK_READ);
}

/** Command that sets the tester clock to `seconds` (tester clock value, see {@link toTesterSeconds}). */
export function clockSetRequest(seconds: number): Uint8Array {
  const out = new Uint8Array(9);
  out[0] = CLOCK_SET;
  new DataView(out.buffer).setBigUint64(1, BigInt(seconds), true);
  return out;
}

/** Read the tester clock value from a clock notification (u64 little endian seconds). */
export function parseClock(value: Uint8Array): number {
  if (value.length < 8) throw new ProtocolError(`Clock notification too short: ${hex(value)}`);
  return Number(new DataView(value.buffer, value.byteOffset, value.byteLength).getBigUint64(0, true));
}

/** Block size that fits an ATT MTU. */
export function blockSizeForMtu(mtu: number): number {
  return Math.max(MIN_BLOCK_SIZE, Math.min(MAX_BLOCK_SIZE, mtu - 3));
}

/**
 * The GATT operations the client needs. Implemented by the Web Bluetooth transport; tests
 * implement it with a simulated tester.
 */
export interface BleLink {
  /** Write without response to the download control point. */
  writeControl(data: Uint8Array): Promise<void>;
  /** Write without response to the clock characteristic. */
  writeClock(data: Uint8Array): Promise<void>;
  /** Register the handlers for notifications (control point, data, clock). */
  subscribe(handlers: {
    control: (value: Uint8Array) => void;
    data: (value: Uint8Array) => void;
    clock: (value: Uint8Array) => void;
  }): Promise<void>;
  /** ATT MTU if known (Web Bluetooth does not expose it). */
  readonly mtu?: number;
  close(): Promise<void>;
}

/** Simple async queue with timeout. */
class Queue<T> {
  private items: T[] = [];
  private waiters: Array<(v: T) => void> = [];

  push(item: T): void {
    const w = this.waiters.shift();
    if (w) w(item);
    else this.items.push(item);
  }

  clear(): void {
    this.items = [];
  }

  get(timeoutMs: number): Promise<T | undefined> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve(item);
    return new Promise((resolve) => {
      const waiter = (v: T): void => {
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve(undefined);
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
}

/** Options of {@link BleDownloader} and {@link Mft167xBleClient}. */
export interface BleOptions {
  /** Bytes per block request (default: from the MTU if known, else 500). */
  blockSize?: number;
  /** Timeout for a reply or for data to arrive, in milliseconds (default 10 s). */
  replyTimeoutMs?: number;
}

/**
 * Download state machine, independent of the Bluetooth API. Feed control point notifications
 * into {@link onControl} and data notifications into {@link onData}.
 */
export class BleDownloader {
  private readonly replies = new Queue<Uint8Array>();
  private data = new Uint8Array(0);
  private dataLength = 0;
  private dataWaiter: (() => void) | null = null;
  private largestNotification = 0;
  blockSize: number;
  private readonly replyTimeoutMs: number;

  constructor(
    private readonly write: (data: Uint8Array) => Promise<void>,
    options: BleOptions = {},
  ) {
    this.blockSize = options.blockSize ?? MAX_BLOCK_SIZE;
    this.replyTimeoutMs = options.replyTimeoutMs ?? 10_000;
  }

  onControl(value: Uint8Array): void {
    this.replies.push(value.slice());
  }

  onData(value: Uint8Array): void {
    if (this.dataLength + value.length > this.data.length) {
      const next = new Uint8Array(Math.max(this.data.length * 2, this.dataLength + value.length, 4096));
      next.set(this.data.subarray(0, this.dataLength));
      this.data = next;
    }
    this.data.set(value, this.dataLength);
    this.dataLength += value.length;
    this.largestNotification = Math.max(this.largestNotification, value.length);
    const w = this.dataWaiter;
    this.dataWaiter = null;
    w?.();
  }

  /** Wait for the final reply (complete or failed) to `opcode`. */
  private async reply(opcode: number): Promise<Uint8Array> {
    for (;;) {
      const reply = await this.replies.get(this.replyTimeoutMs);
      if (reply === undefined) {
        throw new TransportError(
          `No reply to command 0x${opcode.toString(16).toUpperCase()} within ${this.replyTimeoutMs / 1000} s.`,
        );
      }
      if (reply.length === 0 || reply[0] === STATUS_ACCEPTED) continue;
      if (reply.length > 1 && reply[1] !== opcode) continue; // late reply to an earlier command
      if (reply[0] === STATUS_FAILED) {
        throw new ProtocolError(
          `The tester rejected command 0x${opcode.toString(16).toUpperCase()} (reply ${hex(reply)}).`,
        );
      }
      if (reply[0] !== STATUS_COMPLETE) {
        throw new ProtocolError(`Unexpected reply to command 0x${opcode.toString(16)}: ${hex(reply)}`);
      }
      return reply;
    }
  }

  /** Wait until `length` bytes are there; returns false on a stall. */
  private async waitForData(length: number): Promise<boolean> {
    while (this.dataLength < length) {
      const arrived = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          this.dataWaiter = null;
          resolve(false);
        }, this.replyTimeoutMs);
        this.dataWaiter = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });
      if (!arrived) return false;
    }
    return true;
  }

  /** Send a size `request` and download the prepared export. */
  async download(request: Uint8Array, progress?: ProgressCallback): Promise<Uint8Array> {
    this.dataLength = 0;
    this.replies.clear();
    const opcode = request[0]!;
    await this.write(request);
    const size = parseSizeReply(await this.reply(opcode));
    let retried = false;
    while (this.dataLength < size) {
      const offset = this.dataLength;
      const length = Math.min(this.blockSize, size - offset);
      await this.write(blockRequest(offset, length));
      await this.reply(OP_READ_BLOCK);
      if (!(await this.waitForData(offset + length))) {
        // A block larger than the MTU allows may arrive truncated: retry once with the
        // largest notification size seen so far.
        if (!retried && this.largestNotification > 0 && this.largestNotification < this.blockSize) {
          retried = true;
          this.blockSize = this.largestNotification;
          continue;
        }
        throw new TransportError(
          `Data stalled at ${this.dataLength} of ${size} bytes (${this.replyTimeoutMs / 1000} s without data).`,
        );
      }
      progress?.(Math.min(this.dataLength, size), size);
    }
    return this.data.slice(0, size);
  }
}

/**
 * Client for a tester connected over Bluetooth Low Energy. Offers the read and clock methods
 * of {@link Mft167xClient}; writing or deleting projects is not available over Bluetooth.
 */
export class Mft167xBleClient implements Mft167xReader {
  private readonly downloader: BleDownloader;
  private readonly clockValues = new Queue<Uint8Array>();
  private readonly timeoutMs: number;
  private subscribed: Promise<void> | null = null;

  constructor(
    readonly link: BleLink,
    options: BleOptions = {},
  ) {
    this.timeoutMs = options.replyTimeoutMs ?? 10_000;
    const blockSize = options.blockSize ?? (link.mtu ? blockSizeForMtu(link.mtu) : MAX_BLOCK_SIZE);
    this.downloader = new BleDownloader((d) => link.writeControl(d), { ...options, blockSize });
  }

  private ensureSubscribed(): Promise<void> {
    this.subscribed ??= this.link.subscribe({
      control: (v) => this.downloader.onControl(v),
      data: (v) => this.downloader.onData(v),
      clock: (v) => this.clockValues.push(v.slice()),
    });
    return this.subscribed;
  }

  async close(): Promise<void> {
    await this.link.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private async download(
    request: Uint8Array,
    what: string,
    progress?: ProgressCallback,
  ): Promise<Uint8Array> {
    await this.ensureSubscribed();
    try {
      return await this.downloader.download(request, progress);
    } catch (err) {
      if (err instanceof TransportError)
        throw new ProtocolError(`Error while reading ${what}: ${err.message}`);
      throw err;
    }
  }

  /** Raw Avro container of the project list. */
  async readProjectListRaw(progress?: ProgressCallback): Promise<Uint8Array> {
    return this.download(sizeRequest(), "the project list", progress);
  }

  /** The decoded project list, the same data as `RLP` over USB. */
  async readProjectList(progress?: ProgressCallback): Promise<ProjectList> {
    return decodeAvroContainer<ProjectList>(await this.readProjectListRaw(progress));
  }

  /** Raw Avro container of one project. */
  async readProjectRaw(projectCode: string, progress?: ProgressCallback): Promise<Uint8Array> {
    return this.download(sizeRequest(projectCode), `project ${JSON.stringify(projectCode)}`, progress);
  }

  /** One complete project, the same data as `QRP` over USB. */
  async readProject(projectCode: string, progress?: ProgressCallback): Promise<QueegProject> {
    return decodeAvroContainer<QueegProject>(await this.readProjectRaw(projectCode, progress));
  }

  /** Identify the tester from the identification line embedded in the project list. */
  async identify(): Promise<DeviceInfo> {
    const version = (await this.readProjectList()).data?.version;
    if (!version) throw new ProtocolError("The project list holds no identification line (data.version).");
    return parseIdentification(version);
  }

  private async clock(request: Uint8Array): Promise<number> {
    await this.ensureSubscribed();
    this.clockValues.clear();
    await this.link.writeClock(request);
    const value = await this.clockValues.get(this.timeoutMs);
    if (value === undefined) {
      throw new ProtocolError(
        `Error while accessing the tester clock: no notification within ${this.timeoutMs / 1000} s.`,
      );
    }
    return parseClock(value);
  }

  /** Read the tester clock, like `XG` over USB. */
  async readTime(): Promise<TesterTime> {
    return fromTesterSeconds(await this.clock(clockReadRequest()));
  }

  /** Set the tester clock (default: now), like `XS` over USB; checks the value the tester reports back. */
  async writeTime(when: Date = new Date()): Promise<void> {
    const seconds = toTesterSeconds(when);
    const answer = await this.clock(clockSetRequest(seconds));
    if (Math.abs(answer - seconds) > 2) {
      throw new ProtocolError(
        `The tester did not take the new time: sent ${fromTesterSeconds(seconds).wallClock}, ` +
          `tester reports ${fromTesterSeconds(answer).wallClock}.`,
      );
    }
  }
}
