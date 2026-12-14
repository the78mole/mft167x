/**
 * Web Bluetooth transport (Chrome, Edge; Android and desktop). Read-only: project list,
 * projects and the clock. Bluetooth has to be switched on in the tester's settings.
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

const view = (e: Event): Uint8Array => {
  const v = (e.target as BluetoothRemoteGATTCharacteristic).value!;
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
};

/** {@link BleLink} on a Web Bluetooth device. */
export class WebBluetoothLink implements BleLink {
  private listeners: Array<[BluetoothRemoteGATTCharacteristic, (e: Event) => void]> = [];

  private constructor(
    readonly device: BluetoothDevice,
    private readonly control: BluetoothRemoteGATTCharacteristic,
    private readonly data: BluetoothRemoteGATTCharacteristic,
    private readonly clockChar: BluetoothRemoteGATTCharacteristic,
  ) {}

  /** Connect to `device` and look up the download and clock characteristics. */
  static async connect(device: BluetoothDevice): Promise<WebBluetoothLink> {
    if (!device.gatt) throw new TransportError("The Bluetooth device has no GATT server.");
    const server = await device.gatt.connect();
    const download = await server.getPrimaryService(DOWNLOAD_SERVICE_UUID);
    const clock = await server.getPrimaryService(CLOCK_SERVICE_UUID);
    return new WebBluetoothLink(
      device,
      await download.getCharacteristic(CONTROL_POINT_UUID),
      await download.getCharacteristic(DATA_UUID),
      await clock.getCharacteristic(CLOCK_UUID),
    );
  }

  async subscribe(handlers: Parameters<BleLink["subscribe"]>[0]): Promise<void> {
    const pairs: Array<[BluetoothRemoteGATTCharacteristic, (v: Uint8Array) => void]> = [
      [this.control, handlers.control],
      [this.data, handlers.data],
      [this.clockChar, handlers.clock],
    ];
    for (const [char, handler] of pairs) {
      const listener = (e: Event): void => handler(view(e));
      char.addEventListener("characteristicvaluechanged", listener);
      this.listeners.push([char, listener]);
      await char.startNotifications();
    }
  }

  async writeControl(data: Uint8Array): Promise<void> {
    await this.control.writeValueWithoutResponse(data as Uint8Array<ArrayBuffer>);
  }

  async writeClock(data: Uint8Array): Promise<void> {
    await this.clockChar.writeValueWithoutResponse(data as Uint8Array<ArrayBuffer>);
  }

  async close(): Promise<void> {
    for (const [char, listener] of this.listeners)
      char.removeEventListener("characteristicvaluechanged", listener);
    this.listeners = [];
    this.device.gatt?.disconnect();
  }
}

/**
 * Ask the user to pick the tester (browser dialog, needs a user gesture) and return a
 * connected Bluetooth client.
 */
export async function requestWebBluetoothTester(options: BleOptions = {}): Promise<Mft167xBleClient> {
  const bluetooth = (globalThis.navigator as Navigator | undefined)?.bluetooth;
  if (!bluetooth)
    throw new TransportError("Web Bluetooth is not available in this browser (use Chrome or Edge).");
  const device = await bluetooth.requestDevice({
    filters: [{ services: [DOWNLOAD_SERVICE_UUID] }],
    optionalServices: [CLOCK_SERVICE_UUID, "device_information"],
  });
  return new Mft167xBleClient(await WebBluetoothLink.connect(device), options);
}
