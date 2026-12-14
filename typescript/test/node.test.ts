import type { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const ports = vi.hoisted(() => ({
  list: [] as Array<{ path: string; vendorId?: string; productId?: string }>,
  openError: null as Error | null,
  instances: [] as unknown[],
}));

vi.mock("serialport", async () => {
  const { EventEmitter } = await import("node:events");
  class SerialPort extends EventEmitter {
    isOpen = true;
    written: Uint8Array[] = [];
    constructor(
      readonly options: Record<string, unknown>,
      cb: (err: Error | null) => void,
    ) {
      super();
      ports.instances.push(this);
      setTimeout(() => cb(ports.openError), 0);
    }
    static async list(): Promise<typeof ports.list> {
      return ports.list;
    }
    write(data: Uint8Array, cb: (err?: Error | null) => void): boolean {
      this.written.push(data);
      if (new TextDecoder().decode(data) === "ID\r") {
        setTimeout(() => this.emit("data", Buffer.from("0\rFLUKE1674FC,1.3.1,5,1,0,42\r")), 1);
      }
      cb(null);
      return true;
    }
    drain(cb: (err: Error | null) => void): void {
      cb(null);
    }
    close(cb: (err: Error | null) => void): void {
      this.isOpen = false;
      this.emit("close");
      cb(null);
    }
  }
  return { SerialPort };
});

import { NodeSerialChannel, findSerialPort, findSerialPorts, openSerialTester } from "../src/node.js";

describe("Node.js transport", () => {
  it("finds the tester by VID/PID", async () => {
    ports.list = [
      { path: "/dev/ttyACM0", vendorId: "1a86", productId: "55d4" },
      { path: "/dev/ttyACM2", vendorId: "1D6B", productId: "0104" },
    ];
    expect(await findSerialPorts()).toEqual(["/dev/ttyACM2"]);
    expect(await findSerialPort()).toBe("/dev/ttyACM2");
    ports.list = [];
    await expect(findSerialPort()).rejects.toThrow(/1D6B:0104/);
    ports.list = [
      { path: "a", vendorId: "1d6b", productId: "0104" },
      { path: "b", vendorId: "1d6b", productId: "0104" },
    ];
    await expect(findSerialPort()).rejects.toThrow(/Several/);
  });

  it("opens the port with 115200 8N1 and talks to the tester", async () => {
    ports.list = [{ path: "/dev/ttyACM2", vendorId: "1d6b", productId: "0104" }];
    const client = await openSerialTester();
    const port = ports.instances.at(-1) as { options: Record<string, unknown> };
    expect(port.options).toMatchObject({
      path: "/dev/ttyACM2",
      baudRate: 115200,
      dataBits: 8,
      parity: "none",
    });
    expect((await client.identify()).serialNumber).toBe("42");
    await client.close();
  });

  it("reports open errors and port errors", async () => {
    ports.openError = new Error("Permission denied");
    await expect(NodeSerialChannel.open("/dev/x")).rejects.toThrow(/Cannot open \/dev\/x: Permission denied/);
    ports.openError = null;
    const ch = await NodeSerialChannel.open("/dev/x");
    const port = ports.instances.at(-1) as EventEmitter;
    port.emit("data", Buffer.from("ab"));
    expect(Array.from((await ch.read())!)).toEqual([97, 98]);
    const pending = ch.read();
    port.emit("error", new Error("unplugged"));
    expect(await pending).toBeNull();
    await expect(ch.read()).rejects.toThrow(/unplugged/);
    await ch.close();
    await ch.close();
  });
});
