/**
 * Bluetooth Low Energy transport for Node.js on Linux (BlueZ over D-Bus), on top of the
 * `node-ble` package (optional peer dependency: `npm install node-ble`). Read-only, like
 * the tester's Bluetooth interface: project list, projects and the clock.
 */

import {
  CLOCK_SERVICE_UUID,
  CLOCK_UUID,
  CONTROL_POINT_UUID,
  DATA_UUID,
  DOWNLOAD_SERVICE_UUID,
  Mft167xBleClient,
  type BleLink,
  type BleOptions,
} from "../ble.js";
import { TransportError } from "../errors.js";

// Minimal structural types of node-ble, so the package builds without it.
interface BusHelper {
  prop(name: string): Promise<unknown>;
}
interface Characteristic {
  helper: BusHelper;
  writeValueWithoutResponse(value: Buffer): Promise<void>;
  startNotifications(): Promise<void>;
  stopNotifications(): Promise<void>;
  on(event: "valuechanged", cb: (value: Buffer) => void): void;
  removeAllListeners(event: "valuechanged"): void;
}
interface Service {
  getCharacteristic(uuid: string): Promise<Characteristic>;
}
interface Device {
  helper: BusHelper;
  getName(): Promise<string>;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  gatt(): Promise<{ getPrimaryService(uuid: string): Promise<Service> }>;
}
interface Adapter {
  isDiscovering(): Promise<boolean>;
  startDiscovery(): Promise<void>;
  stopDiscovery(): Promise<void>;
  devices(): Promise<string[]>;
  getDevice(address: string): Promise<Device>;
  waitDevice(address: string, timeout?: number): Promise<Device>;
}
interface NodeBle {
  createBluetooth(): { bluetooth: { defaultAdapter(): Promise<Adapter> }; destroy(): void };
}

async function loadNodeBle(): Promise<NodeBle> {
  try {
    const mod = (await import(/* @vite-ignore */ "node-ble" as string)) as Partial<NodeBle> & {
      default?: NodeBle;
    };
    return mod.createBluetooth ? (mod as NodeBle) : mod.default!;
  } catch {
    throw new TransportError(
      "The Node.js Bluetooth transport needs the package node-ble: npm install node-ble",
    );
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function withAdapter<T>(fn: (adapter: Adapter, destroy: () => void) => Promise<T>): Promise<T> {
  const { createBluetooth } = await loadNodeBle();
  const { bluetooth, destroy } = createBluetooth();
  try {
    return await fn(await bluetooth.defaultAdapter(), destroy);
  } catch (err) {
    destroy();
    throw err;
  }
}

async function advertisesDownload(device: Device): Promise<boolean> {
  try {
    const uuids = (await device.helper.prop("UUIDs")) as string[] | undefined;
    return (uuids ?? []).some((u) => u.toLowerCase() === DOWNLOAD_SERVICE_UUID);
  } catch {
    return false;
  }
}

/**
 * Scan for testers that advertise the download service; returns `[address, name]` pairs.
 * Bluetooth has to be switched on in the tester's settings.
 */
export async function findBleTesters(timeoutMs = 10_000): Promise<Array<[string, string | null]>> {
  return withAdapter(async (adapter, destroy) => {
    const started = !(await adapter.isDiscovering());
    if (started) await adapter.startDiscovery();
    const found = new Map<string, string | null>();
    const deadline = Date.now() + timeoutMs;
    try {
      while (Date.now() < deadline) {
        for (const address of await adapter.devices()) {
          if (found.has(address)) continue;
          const device = await adapter.getDevice(address);
          if (await advertisesDownload(device)) found.set(address, await device.getName().catch(() => null));
        }
        if (found.size) break;
        await sleep(500);
      }
    } finally {
      if (started) await adapter.stopDiscovery().catch(() => undefined);
      destroy();
    }
    return [...found];
  });
}

/** {@link BleLink} on a BlueZ device (node-ble). */
export class NodeBleLink implements BleLink {
  private chars: Characteristic[] = [];

  private constructor(
    private readonly device: Device,
    private readonly destroy: () => void,
    private readonly control: Characteristic,
    private readonly data: Characteristic,
    private readonly clock: Characteristic,
    readonly mtu: number | undefined,
  ) {}

  /** Connect to the tester at `address` (default: the one tester in range). */
  static async connect(address?: string, timeoutMs = 20_000): Promise<NodeBleLink> {
    if (!address) {
      const testers = await findBleTesters(timeoutMs);
      if (testers.length === 0) {
        throw new TransportError(
          "No tester found over Bluetooth. Is Bluetooth switched on in the tester's settings?",
        );
      }
      if (testers.length > 1) {
        const list = testers.map(([a, n]) => `${a} (${n})`).join(", ");
        throw new TransportError(`Several testers found: ${list}. Select one by address.`);
      }
      address = testers[0]![0];
    }
    const target = address.toUpperCase();
    return withAdapter(async (adapter, destroy) => {
      const started = !(await adapter.isDiscovering());
      if (started) await adapter.startDiscovery();
      let device: Device;
      try {
        device = await adapter.waitDevice(target, timeoutMs);
      } catch {
        throw new TransportError(`Tester ${target} not found over Bluetooth.`);
      } finally {
        if (started) await adapter.stopDiscovery().catch(() => undefined);
      }
      await device.connect();
      try {
        const gatt = await device.gatt();
        const download = await gatt.getPrimaryService(DOWNLOAD_SERVICE_UUID);
        const clockService = await gatt.getPrimaryService(CLOCK_SERVICE_UUID);
        const control = await download.getCharacteristic(CONTROL_POINT_UUID);
        const mtu = Number(await control.helper.prop("MTU").catch(() => NaN));
        return new NodeBleLink(
          device,
          destroy,
          control,
          await download.getCharacteristic(DATA_UUID),
          await clockService.getCharacteristic(CLOCK_UUID),
          Number.isFinite(mtu) && mtu > 0 ? mtu : undefined,
        );
      } catch (err) {
        await device.disconnect().catch(() => undefined);
        throw err;
      }
    });
  }

  async subscribe(handlers: Parameters<BleLink["subscribe"]>[0]): Promise<void> {
    const pairs: Array<[Characteristic, (v: Uint8Array) => void]> = [
      [this.control, handlers.control],
      [this.data, handlers.data],
      [this.clock, handlers.clock],
    ];
    for (const [char, handler] of pairs) {
      char.on("valuechanged", (value) => handler(new Uint8Array(value)));
      await char.startNotifications();
      this.chars.push(char);
    }
  }

  async writeControl(data: Uint8Array): Promise<void> {
    await this.control.writeValueWithoutResponse(Buffer.from(data));
  }

  async writeClock(data: Uint8Array): Promise<void> {
    await this.clock.writeValueWithoutResponse(Buffer.from(data));
  }

  async close(): Promise<void> {
    for (const char of this.chars) {
      char.removeAllListeners("valuechanged");
      await char.stopNotifications().catch(() => undefined);
    }
    this.chars = [];
    try {
      await this.device.disconnect();
    } finally {
      this.destroy();
    }
  }
}

/** Connect to a tester over Bluetooth (Linux, BlueZ) and return a read-only client. */
export async function openBleTester(address?: string, options: BleOptions = {}): Promise<Mft167xBleClient> {
  return new Mft167xBleClient(await NodeBleLink.connect(address), options);
}
