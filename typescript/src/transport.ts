/**
 * Serial transport layer: ASCII command lines and the ACK/size/payload frame used for Avro
 * transfers, on top of any byte channel (Web Serial, WebUSB, Node.js serial port, test fakes).
 * See `spec/protocol.md`, "Transport" and "Command set".
 */

import { TransportError } from "./errors.js";

/** Serial parameters of the tester (115200 8N1, no handshake). */
export const BAUD_RATE = 115200;

/**
 * USB IDs of the 167x tester family. `1D6B` is the Linux Foundation vendor ID used by generic
 * USB gadgets, so the pair is not globally unique: always confirm with `ID`.
 */
export const USB_VENDOR_ID = 0x1d6b;
export const USB_PRODUCT_ID = 0x0104;

const CR = 0x0d;
const LF = 0x0a;
const WRITE_CHUNK_SIZE = 16 * 1024;

/**
 * A bidirectional byte stream to the tester. Implemented by the Web Serial, WebUSB and
 * Node.js transports; tests implement it with a simulated tester.
 */
export interface ByteChannel {
  /** Send bytes. */
  write(data: Uint8Array): Promise<void>;
  /** Resolve with the next chunk of received bytes, or `null` once the channel is closed. */
  read(): Promise<Uint8Array | null>;
  /** Close the channel; a pending `read()` resolves with `null`. */
  close(): Promise<void>;
}

/** Timeouts of {@link InstrumentTransport} in milliseconds. */
export interface TransportTimeouts {
  /** Overall timeout of a text response (default 10 s). */
  textMs: number;
  /** A text response is complete after this much silence (default 300 ms). */
  settleMs: number;
  /** Maximum time without data during an Avro transfer (default 60 s). */
  idleMs: number;
  /** Overall timeout of an Avro transfer (default 7 min). */
  transferMs: number;
  /** Timeout for the single status byte after `QWP` (default 6 min, like TruTest). */
  ackMs: number;
}

const DEFAULT_TIMEOUTS: TransportTimeouts = {
  textMs: 10_000,
  settleMs: 300,
  idleMs: 60_000,
  transferMs: 420_000,
  ackMs: 360_000,
};

/** Growable receive buffer. */
class RxBuffer {
  private buf = new Uint8Array(4096);
  start = 0;
  end = 0;
  /** Total number of bytes ever received, for idle detection. */
  received = 0;

  get length(): number {
    return this.end - this.start;
  }

  push(chunk: Uint8Array): void {
    if (this.end + chunk.length > this.buf.length) {
      const needed = this.length + chunk.length;
      if (needed <= this.buf.length / 2) {
        this.buf.copyWithin(0, this.start, this.end);
      } else {
        let size = this.buf.length * 2;
        while (size < needed) size *= 2;
        const next = new Uint8Array(size);
        next.set(this.buf.subarray(this.start, this.end));
        this.buf = next;
      }
      this.end -= this.start;
      this.start = 0;
    }
    this.buf.set(chunk, this.end);
    this.end += chunk.length;
    this.received += chunk.length;
  }

  indexOf(byte: number, from = 0): number {
    const idx = this.buf.subarray(this.start + from, this.end).indexOf(byte);
    return idx < 0 ? -1 : idx + from;
  }

  peek(offset: number): number | undefined {
    return this.start + offset < this.end ? this.buf[this.start + offset] : undefined;
  }

  take(n: number): Uint8Array {
    const out = this.buf.slice(this.start, this.start + n);
    this.start += n;
    return out;
  }

  clear(): void {
    this.start = this.end = 0;
  }
}

const decoder = new TextDecoder("latin1");
const ascii = (data: Uint8Array): string => decoder.decode(data);

/**
 * Raw communication with the tester: text responses, single status bytes and
 * ACK/size/payload frames. Reads the channel continuously in the background.
 */
export class InstrumentTransport {
  private readonly rx = new RxBuffer();
  private readonly timeouts: TransportTimeouts;
  private waiters: Array<() => void> = [];
  private closed = false;
  private failure: Error | null = null;
  private readonly pump: Promise<void>;

  constructor(
    private readonly channel: ByteChannel,
    timeouts: Partial<TransportTimeouts> = {},
  ) {
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
    this.pump = this.runPump();
  }

  private async runPump(): Promise<void> {
    try {
      for (;;) {
        const chunk = await this.channel.read();
        if (chunk === null) break;
        if (chunk.length) this.rx.push(chunk);
        this.wake();
      }
    } catch (err) {
      if (!this.closed) this.failure = err instanceof Error ? err : new Error(String(err));
    }
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  /** Wait until new data arrives, the channel closes or `ms` elapse. */
  private waitForData(ms: number): Promise<void> {
    if (this.failure) {
      return Promise.reject(new TransportError(`Connection failed: ${this.failure.message}`));
    }
    if (this.closed) return Promise.reject(new TransportError("The connection is closed."));
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(
        () => {
          this.waiters = this.waiters.filter((w) => w !== done);
          resolve();
        },
        Math.max(0, ms),
      );
      this.waiters.push(done);
    });
  }

  /** Send an ASCII command terminated by `\r`; discards unread input first. */
  async writeCommand(command: string): Promise<void> {
    this.rx.clear();
    await this.channel.write(new TextEncoder().encode(`${command}\r`));
  }

  /** Send raw bytes (e.g. the Avro container after `QWP`), in blocks of 16 KiB. */
  async writeRaw(data: Uint8Array): Promise<void> {
    for (let i = 0; i < data.length; i += WRITE_CHUNK_SIZE) {
      await this.channel.write(data.subarray(i, i + WRITE_CHUNK_SIZE));
    }
  }

  /**
   * Read a plain text response, e.g. to `ID`, `XG` or `XS`: collects bytes until nothing has
   * arrived for `settleMs`. Returns an empty string if nothing arrives at all.
   */
  async readTextResponse(
    settleMs = this.timeouts.settleMs,
    overallMs = this.timeouts.textMs,
  ): Promise<string> {
    const deadline = Date.now() + overallMs;
    let seen = this.rx.length;
    let lastReceive = Date.now();
    while (Date.now() < deadline) {
      if (this.rx.length > seen) {
        seen = this.rx.length;
        lastReceive = Date.now();
      }
      if (seen > 0 && Date.now() - lastReceive >= settleMs) break;
      const wait = seen > 0 ? lastReceive + settleMs - Date.now() : deadline - Date.now();
      try {
        await this.waitForData(Math.min(wait, deadline - Date.now()));
      } catch (err) {
        if (seen > 0) break; // return what we have
        throw err;
      }
    }
    return ascii(this.rx.take(this.rx.length));
  }

  /** Read a single status character plus an optional CR, as answered to `QWP` and `QDP`. */
  async readSingleByteAck(overallMs = this.timeouts.ackMs): Promise<string> {
    const deadline = Date.now() + overallMs;
    while (this.rx.length === 0) {
      if (Date.now() >= deadline) throw new TransportError("Timeout while waiting for the status byte.");
      await this.waitForData(deadline - Date.now());
    }
    const ack = ascii(this.rx.take(1));
    if (this.rx.length === 0) {
      try {
        await this.waitForData(100);
      } catch {
        // closed right after the status byte: fine
      }
    }
    if (this.rx.peek(0) === CR) this.rx.take(1);
    if (this.rx.peek(0) === LF) this.rx.take(1);
    return ack;
  }

  /**
   * Read the ACK/size/payload frame of an Avro response (`RLP`, `QRP`):
   * `<ack>\r[\n]<size>\r[\n]<size raw bytes>`. Returns right after an ACK other than `0`,
   * with an empty payload.
   */
  async readAckSizePayload(
    progress?: (received: number, total: number) => void,
    idleMs = this.timeouts.idleMs,
    overallMs = this.timeouts.transferMs,
  ): Promise<{ ack: string; payload: Uint8Array }> {
    const start = Date.now();
    let lastData = Date.now();
    let seen = this.rx.received;
    let ack: string | null = null;
    let size: number | null = null;

    // An optional LF after a CR may arrive in a later chunk than the CR itself.
    let pendingLf = false;
    const takeLine = (): string | null => {
      const idx = this.rx.indexOf(CR);
      if (idx < 0) return null;
      const line = ascii(this.rx.take(idx));
      this.rx.take(1);
      pendingLf = true;
      return line;
    };

    for (;;) {
      if (pendingLf && this.rx.length > 0) {
        if (this.rx.peek(0) === LF) this.rx.take(1);
        pendingLf = false;
      }
      if (pendingLf && size !== null && size > 0) {
        // The payload has not started yet: wait for its first byte before deciding about
        // the LF (an Avro container starts with "Obj", never with LF).
      } else if (ack === null) {
        ack = takeLine();
        if (ack !== null && ack !== "0") return { ack, payload: new Uint8Array(0) }; // no size line follows
        if (ack !== null) continue;
      } else if (size === null) {
        const line = takeLine();
        if (line !== null) {
          if (!/^\s*\d+\s*$/.test(line))
            throw new TransportError(`Invalid size line: ${JSON.stringify(line)}`);
          size = Number(line.trim());
          continue;
        }
      } else {
        progress?.(Math.min(this.rx.length, size), size);
        if (this.rx.length >= size) return { ack, payload: this.rx.take(size) };
      }

      const now = Date.now();
      if (now - start > overallMs) {
        throw new TransportError(`Overall timeout (${overallMs / 1000} s) while reading ACK/size/payload.`);
      }
      if (this.rx.received > seen) {
        seen = this.rx.received;
        lastData = now;
      }
      if (now - lastData > idleMs) {
        const waitingFor = ack === null ? "ACK" : size === null ? "size" : "payload";
        throw new TransportError(`Idle timeout (${idleMs / 1000} s) while waiting for ${waitingFor}.`);
      }
      await this.waitForData(Math.min(idleMs - (now - lastData), overallMs - (now - start)) + 1);
    }
  }

  /** Close the underlying channel. */
  async close(): Promise<void> {
    this.closed = true;
    try {
      await this.channel.close();
    } finally {
      this.wake();
      await this.pump.catch(() => undefined);
    }
  }
}
