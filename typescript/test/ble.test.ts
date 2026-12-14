import { describe, expect, it } from "vitest";

import {
  BleDownloader,
  MAX_BLOCK_SIZE,
  Mft167xBleClient,
  ProtocolError,
  blockRequest,
  blockSizeForMtu,
  clockSetRequest,
  parseClock,
  parseSizeReply,
  sizeRequest,
  type BleLink,
} from "../src/index.js";
import { fixture, fixtureJson } from "./helpers.js";

interface SimOptions {
  /** Max bytes per data notification (ATT MTU - 3). */
  notifySize?: number;
  /** Only the first notification of a block is sent (a tester behind a small MTU that truncates). */
  truncate?: boolean;
  /** Send the data after the 02 82 reply instead of before. */
  dataAfterReply?: boolean;
  mtu?: number;
  /** Send no data at all. */
  noData?: boolean;
  /** Ignore clock writes. */
  silentClock?: boolean;
  /** Clock value reported after a set (default: the value sent). */
  clockOverride?: number;
}

/** Simulated tester behind the BLE download and clock characteristics. */
class SimulatedTester implements BleLink {
  readonly writes: Uint8Array[] = [];
  private handlers!: Parameters<BleLink["subscribe"]>[0];
  private export: Uint8Array | null = null;
  clock = 0x6b1f44ee;
  closed = false;
  readonly mtu?: number;

  constructor(
    private readonly exports: Record<string, Uint8Array>,
    private readonly options: SimOptions = {},
  ) {
    if (options.mtu) this.mtu = options.mtu;
  }

  async subscribe(handlers: Parameters<BleLink["subscribe"]>[0]): Promise<void> {
    this.handlers = handlers;
  }

  private later(fn: () => void): void {
    setTimeout(fn, 1);
  }

  async writeControl(data: Uint8Array): Promise<void> {
    this.writes.push(data);
    const op = data[0]!;
    this.later(() => this.handlers.control(Uint8Array.of(0x01, op)));
    if (op === 0x80 || op === 0x84) {
      const key = op === 0x80 ? "" : new TextDecoder().decode(data.subarray(1));
      const exp = this.exports[key];
      if (!exp) {
        this.later(() => this.handlers.control(Uint8Array.of(0x03, op)));
        return;
      }
      this.export = exp;
      const reply = new Uint8Array(6);
      reply.set([0x02, op]);
      new DataView(reply.buffer).setUint32(2, exp.length, true);
      this.later(() => this.handlers.control(reply));
    } else if (op === 0x82) {
      const view = new DataView(data.buffer, data.byteOffset);
      const offset = view.getUint32(1, true);
      const length = view.getUint32(5, true);
      const block = this.export!.subarray(offset, offset + length);
      const size = this.options.notifySize ?? MAX_BLOCK_SIZE;
      const sendData = (): void => {
        if (this.options.noData) return;
        for (let i = 0; i < block.length; i += size) {
          this.handlers.data(block.slice(i, i + size));
          if (this.options.truncate) break;
        }
      };
      if (this.options.dataAfterReply) {
        this.later(() => this.handlers.control(Uint8Array.of(0x02, 0x82)));
        this.later(sendData);
      } else {
        this.later(sendData);
        this.later(() => this.handlers.control(Uint8Array.of(0x02, 0x82)));
      }
    } else {
      this.later(() => this.handlers.control(Uint8Array.of(0x03, op)));
    }
  }

  async writeClock(data: Uint8Array): Promise<void> {
    if (this.options.silentClock) return;
    if (data[0] === 0x01) {
      this.clock = Number(new DataView(data.buffer, data.byteOffset).getBigUint64(1, true));
    }
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, BigInt(this.options.clockOverride ?? this.clock), true);
    this.later(() => this.handlers.clock(out));
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

const exports = { "": fixture("project-list.avro"), K4711: fixture("project-skeleton.avro") };

describe("BLE commands", () => {
  it("builds and parses the byte-level commands", () => {
    expect(Array.from(sizeRequest())).toEqual([0x80]);
    expect(Array.from(sizeRequest("00000004"))).toEqual([
      0x84, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x30, 0x34,
    ]);
    expect(Array.from(blockRequest(0x0102, 500))).toEqual([0x82, 0x02, 0x01, 0, 0, 0xf4, 0x01, 0, 0]);
    expect(parseSizeReply(Uint8Array.of(0x02, 0x80, 0x06, 0x06, 0, 0))).toBe(1542);
    expect(() => parseSizeReply(Uint8Array.of(0x02, 0x80))).toThrow(ProtocolError);
    expect(Array.from(clockSetRequest(1))).toEqual([1, 1, 0, 0, 0, 0, 0, 0, 0]);
    expect(parseClock(Uint8Array.of(0xee, 0x44, 0x1f, 0x6b, 0, 0, 0, 0))).toBe(0x6b1f44ee);
    expect(() => parseClock(Uint8Array.of(1))).toThrow(ProtocolError);
    expect(blockSizeForMtu(23)).toBe(20);
    expect(blockSizeForMtu(517)).toBe(500);
    expect(blockSizeForMtu(5)).toBe(20);
  });
});

describe("Mft167xBleClient", () => {
  for (const options of [{}, { dataAfterReply: true }, { notifySize: 20, mtu: 23 }, { notifySize: 182 }]) {
    it(`downloads the project list ${JSON.stringify(options)}`, async () => {
      const sim = new SimulatedTester(exports, options);
      const client = new Mft167xBleClient(sim);
      const progress: number[] = [];
      expect(await client.readProjectList((n) => progress.push(n))).toEqual(fixtureJson("project-list.json"));
      expect(progress.at(-1)).toBe(exports[""].length);
      await client.close();
      expect(sim.closed).toBe(true);
    });
  }

  it("downloads a project and identifies the tester", async () => {
    const client = new Mft167xBleClient(new SimulatedTester(exports));
    expect(await client.readProject("K4711")).toEqual(fixtureJson("project-skeleton.json"));
    expect((await client.identify()).serialNumber).toBe("12345678");
  });

  it("reduces the block size when the MTU truncates blocks", async () => {
    const sim = new SimulatedTester(exports, { notifySize: 20, truncate: true });
    const client = new Mft167xBleClient(sim, { replyTimeoutMs: 50 });
    expect(await client.readProject("K4711")).toEqual(fixtureJson("project-skeleton.json"));
  });

  it("reports a rejected command and stalled data", async () => {
    const client = new Mft167xBleClient(new SimulatedTester(exports), { replyTimeoutMs: 100 });
    await expect(client.readProject("nope")).rejects.toThrow(/rejected command 0x84/);
    const stalled = new Mft167xBleClient(new SimulatedTester(exports, { noData: true }), {
      replyTimeoutMs: 50,
    });
    await expect(stalled.readProject("K4711")).rejects.toThrow(/Data stalled/);
  });

  it("reads and sets the clock", async () => {
    const sim = new SimulatedTester(exports);
    const client = new Mft167xBleClient(sim);
    expect((await client.readTime()).wallClock).toBe("2026-12-14 01:22:54");
    await client.writeTime(new Date(2027, 0, 2, 3, 4, 5));
    expect(sim.clock).toBe(Date.UTC(2027, 0, 2, 3, 4, 5) / 1000);
  });

  it("checks the clock answer", async () => {
    const client = new Mft167xBleClient(new SimulatedTester(exports, { clockOverride: 5 }));
    await expect(client.writeTime()).rejects.toThrow(/did not take the new time/);
    const silent = new Mft167xBleClient(new SimulatedTester(exports, { silentClock: true }), {
      replyTimeoutMs: 30,
    });
    await expect(silent.readTime()).rejects.toThrow(/no notification/);
  });
});

describe("BleDownloader", () => {
  it("times out without a reply and skips foreign replies", async () => {
    const writes: Uint8Array[] = [];
    const dl = new BleDownloader(async (d) => void writes.push(d), { replyTimeoutMs: 30 });
    await expect(dl.download(sizeRequest())).rejects.toThrow(/No reply to command 0x80/);

    const dl2 = new BleDownloader(
      async (d) => {
        if (d[0] === 0x80) {
          setTimeout(() => {
            dl2.onControl(new Uint8Array(0));
            dl2.onControl(Uint8Array.of(0x02, 0x82)); // late reply to an older block request
            dl2.onControl(Uint8Array.of(0x05, 0x80));
          }, 1);
        }
      },
      { replyTimeoutMs: 100 },
    );
    await expect(dl2.download(sizeRequest())).rejects.toThrow(/Unexpected reply/);
  });
});
