import { describe, expect, it, vi } from "vitest";

const sim = vi.hoisted(() => ({
  devices: {} as Record<string, { name: string; uuids: string[] }>,
  connected: [] as string[],
  disconnected: [] as string[],
  destroyed: 0,
  clock: 0x6b1f44ee,
}));

vi.mock("node-ble", async () => {
  const { EventEmitter } = await import("node:events");
  const DOWNLOAD = "b6981809-7562-11e2-b50d-00163e46f8fe";

  class Char extends EventEmitter {
    helper = { prop: async (name: string) => (name === "MTU" ? 517 : undefined) };
    constructor(readonly uuid: string) {
      super();
    }
    async startNotifications(): Promise<void> {}
    async stopNotifications(): Promise<void> {}
    async writeValueWithoutResponse(value: Buffer): Promise<void> {
      if (this.uuid.startsWith("b698290e")) {
        if (value[0] === 1) sim.clock = Number(value.readBigUInt64LE(1));
        const out = Buffer.alloc(8);
        out.writeBigUInt64LE(BigInt(sim.clock));
        setTimeout(() => this.emit("valuechanged", out), 1);
      }
    }
  }
  const device = (address: string) => ({
    helper: { prop: async () => sim.devices[address]?.uuids },
    getName: async () => sim.devices[address]?.name,
    connect: async () => void sim.connected.push(address),
    disconnect: async () => void sim.disconnected.push(address),
    gatt: async () => ({
      getPrimaryService: async () => ({ getCharacteristic: async (uuid: string) => new Char(uuid) }),
    }),
  });
  const adapter = {
    discovering: false,
    isDiscovering: async () => adapter.discovering,
    startDiscovery: async () => void (adapter.discovering = true),
    stopDiscovery: async () => void (adapter.discovering = false),
    devices: async () => Object.keys(sim.devices),
    getDevice: async (a: string) => device(a),
    waitDevice: async (a: string) => {
      if (!sim.devices[a]) throw new Error("timeout");
      return device(a);
    },
  };
  return {
    createBluetooth: () => ({
      bluetooth: { defaultAdapter: async () => adapter },
      destroy: () => void sim.destroyed++,
    }),
    DOWNLOAD,
  };
});

import { findBleTesters, openBleTester } from "../src/node.js";

const DOWNLOAD = "b6981809-7562-11e2-b50d-00163e46f8fe";

describe("Node.js Bluetooth transport", () => {
  it("finds testers by the advertised download service", async () => {
    sim.devices = {
      "AA:BB:CC:DD:EE:01": { name: "Phone", uuids: ["0000180a-0000-1000-8000-00805f9b34fb"] },
      "00:16:A4:00:00:01": { name: "1674FC", uuids: [DOWNLOAD.toUpperCase()] },
    };
    expect(await findBleTesters(100)).toEqual([["00:16:A4:00:00:01", "1674FC"]]);
  });

  it("connects to the one tester in range and uses the clock", async () => {
    sim.devices = { "00:16:A4:00:00:01": { name: "1674FC", uuids: [DOWNLOAD] } };
    const client = await openBleTester();
    expect(client.link.mtu).toBe(517);
    expect((await client.readTime()).wallClock).toBe("2026-12-14 01:22:54");
    await client.writeTime(new Date(2027, 0, 2, 3, 4, 5));
    expect(sim.clock).toBe(Date.UTC(2027, 0, 2, 3, 4, 5) / 1000);
    const destroyed = sim.destroyed;
    await client.close();
    expect(sim.disconnected.at(-1)).toBe("00:16:A4:00:00:01");
    expect(sim.destroyed).toBe(destroyed + 1);
  });

  it("connects to a given address (case-insensitive)", async () => {
    sim.devices = { "00:16:A4:00:00:02": { name: "1673FC", uuids: [DOWNLOAD] } };
    const client = await openBleTester("00:16:a4:00:00:02");
    expect(sim.connected.at(-1)).toBe("00:16:A4:00:00:02");
    await client.close();
  });

  it("reports missing or ambiguous testers", async () => {
    sim.devices = {};
    await expect(openBleTester("00:16:A4:00:00:09")).rejects.toThrow(/not found over Bluetooth/);
    sim.devices = {
      "00:16:A4:00:00:01": { name: "1674FC", uuids: [DOWNLOAD] },
      "00:16:A4:00:00:02": { name: "1673FC", uuids: [DOWNLOAD] },
    };
    await expect(openBleTester()).rejects.toThrow(/Several testers/);
  });
});
