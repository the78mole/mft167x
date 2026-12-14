/**
 * Web Serial transport (Chrome, Edge on desktop). The browser talks to the operating
 * system's CDC-ACM driver, so this is the recommended way for web applications.
 */

import { Mft167xClient } from "../client.js";
import { TransportError } from "../errors.js";
import {
  BAUD_RATE,
  USB_PRODUCT_ID,
  USB_VENDOR_ID,
  type ByteChannel,
  type TransportTimeouts,
} from "../transport.js";

/** USB filter for `navigator.serial.requestPort()`. */
export const SERIAL_PORT_FILTERS: SerialPortFilter[] = [
  { usbVendorId: USB_VENDOR_ID, usbProductId: USB_PRODUCT_ID },
];

/** Byte channel on an open Web Serial port. */
export class WebSerialChannel implements ByteChannel {
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private closing = false;

  constructor(readonly port: SerialPort) {}

  /** Open `port` with the tester's settings (115200 8N1, no flow control). */
  static async open(port: SerialPort): Promise<WebSerialChannel> {
    if (!port.readable) {
      await port.open({ baudRate: BAUD_RATE, dataBits: 8, parity: "none", stopBits: 1, flowControl: "none" });
    }
    return new WebSerialChannel(port);
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.port.writable) throw new TransportError("The serial port is not open.");
    const writer = this.port.writable.getWriter();
    try {
      await writer.write(data);
    } finally {
      writer.releaseLock();
    }
  }

  async read(): Promise<Uint8Array | null> {
    while (!this.closing) {
      if (!this.port.readable) return null;
      this.reader ??= this.port.readable.getReader();
      try {
        const { value, done } = await this.reader.read();
        if (done) {
          this.reader.releaseLock();
          this.reader = null;
          if (this.closing) return null;
          continue; // stream ended after a non-fatal error: get a new reader
        }
        return value;
      } catch (err) {
        if (this.closing) return null;
        // Non-fatal errors (framing, buffer overrun) end the stream but keep the port usable.
        this.reader?.releaseLock();
        this.reader = null;
        if (!this.port.readable) throw err;
      }
    }
    return null;
  }

  async close(): Promise<void> {
    this.closing = true;
    try {
      await this.reader?.cancel();
    } catch {
      // ignore
    }
    this.reader?.releaseLock();
    this.reader = null;
    await this.port.close();
  }
}

function serialApi(): Serial {
  const serial = (globalThis.navigator as Navigator | undefined)?.serial;
  if (!serial) throw new TransportError("Web Serial is not available in this browser (use Chrome or Edge).");
  return serial;
}

/**
 * Ask the user to pick the tester (browser dialog, needs a user gesture) and return a
 * connected client.
 */
export async function requestWebSerialTester(
  timeouts: Partial<TransportTimeouts> = {},
): Promise<Mft167xClient> {
  const port = await serialApi().requestPort({ filters: SERIAL_PORT_FILTERS });
  return new Mft167xClient(await WebSerialChannel.open(port), timeouts);
}

/** Return clients for testers the user has already granted access to (no dialog). */
export async function getWebSerialTesters(
  timeouts: Partial<TransportTimeouts> = {},
): Promise<Mft167xClient[]> {
  const ports = (await serialApi().getPorts()).filter((p) => {
    const info = p.getInfo();
    return info.usbVendorId === USB_VENDOR_ID && info.usbProductId === USB_PRODUCT_ID;
  });
  return Promise.all(ports.map(async (p) => new Mft167xClient(await WebSerialChannel.open(p), timeouts)));
}
