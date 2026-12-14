/**
 * WebUSB transport (Chrome on Android). Talks CDC-ACM directly: claims the data interface
 * (class 0x0A) and sets the line coding on the control interface. On desktop Linux this
 * usually fails because the kernel driver `cdc_acm` already holds the interface; use Web
 * Serial there.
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

const CDC_DATA_CLASS = 0x0a;
const CDC_COMM_CLASS = 0x02;
const SET_LINE_CODING = 0x20;
const SET_CONTROL_LINE_STATE = 0x22;
const READ_SIZE = 16 * 1024;

/** USB filter for `navigator.usb.requestDevice()`. */
export const USB_DEVICE_FILTERS: USBDeviceFilter[] = [{ vendorId: USB_VENDOR_ID, productId: USB_PRODUCT_ID }];

/** Byte channel on a CDC-ACM device opened over WebUSB. */
export class WebUsbChannel implements ByteChannel {
  private closing = false;

  private constructor(
    readonly device: USBDevice,
    private readonly dataInterface: number,
    private readonly endpointIn: number,
    private readonly endpointOut: number,
  ) {}

  /** Open `device`, claim the CDC data interface and configure 115200 8N1 with DTR/RTS set. */
  static async open(device: USBDevice): Promise<WebUsbChannel> {
    if (!device.opened) await device.open();
    if (device.configuration === null) await device.selectConfiguration(1);
    const config = device.configuration;
    if (!config) throw new TransportError("The USB device has no configuration.");

    const dataIf = config.interfaces.find((i) =>
      i.alternates.some((a) => a.interfaceClass === CDC_DATA_CLASS),
    );
    if (!dataIf) throw new TransportError("No CDC data interface found on the USB device.");
    const alt = dataIf.alternates.find((a) => a.interfaceClass === CDC_DATA_CLASS)!;
    const epIn = alt.endpoints.find((e) => e.direction === "in" && e.type === "bulk");
    const epOut = alt.endpoints.find((e) => e.direction === "out" && e.type === "bulk");
    if (!epIn || !epOut) throw new TransportError("The CDC data interface has no bulk endpoints.");

    try {
      await device.claimInterface(dataIf.interfaceNumber);
    } catch (err) {
      throw new TransportError(
        `Cannot claim the serial interface (${(err as Error).message}). ` +
          "On desktop systems the operating system driver holds it; use Web Serial instead.",
      );
    }
    if (alt.alternateSetting !== 0)
      await device.selectAlternateInterface(dataIf.interfaceNumber, alt.alternateSetting);

    // Line coding on the control interface is optional for a USB gadget, but harmless.
    const commIf = config.interfaces.find((i) =>
      i.alternates.some((a) => a.interfaceClass === CDC_COMM_CLASS),
    );
    if (commIf) {
      try {
        await device.claimInterface(commIf.interfaceNumber);
        const coding = new Uint8Array(7);
        new DataView(coding.buffer).setUint32(0, BAUD_RATE, true); // 1 stop bit, no parity
        coding[6] = 8; // data bits
        const setup = {
          requestType: "class",
          recipient: "interface",
          index: commIf.interfaceNumber,
        } as const;
        await device.controlTransferOut({ ...setup, request: SET_LINE_CODING, value: 0 }, coding);
        await device.controlTransferOut({ ...setup, request: SET_CONTROL_LINE_STATE, value: 0x03 });
      } catch {
        // not needed by the tester
      }
    }
    return new WebUsbChannel(device, dataIf.interfaceNumber, epIn.endpointNumber, epOut.endpointNumber);
  }

  async write(data: Uint8Array): Promise<void> {
    const result = await this.device.transferOut(this.endpointOut, data as Uint8Array<ArrayBuffer>);
    if (result.status !== "ok") throw new TransportError(`USB write failed: ${result.status}`);
  }

  async read(): Promise<Uint8Array | null> {
    while (!this.closing) {
      let result: USBInTransferResult;
      try {
        result = await this.device.transferIn(this.endpointIn, READ_SIZE);
      } catch (err) {
        if (this.closing || !this.device.opened) return null;
        throw err;
      }
      if (result.status === "stall") {
        await this.device.clearHalt("in", this.endpointIn);
        continue;
      }
      if (result.data && result.data.byteLength > 0) {
        return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength);
      }
    }
    return null;
  }

  async close(): Promise<void> {
    this.closing = true;
    try {
      await this.device.releaseInterface(this.dataInterface);
    } catch {
      // ignore
    }
    await this.device.close();
  }
}

function usbApi(): USB {
  const usb = (globalThis.navigator as Navigator | undefined)?.usb;
  if (!usb) throw new TransportError("WebUSB is not available in this browser (use Chrome).");
  return usb;
}

/** Ask the user to pick the tester (browser dialog, needs a user gesture) and return a connected client. */
export async function requestWebUsbTester(timeouts: Partial<TransportTimeouts> = {}): Promise<Mft167xClient> {
  const device = await usbApi().requestDevice({ filters: USB_DEVICE_FILTERS });
  return new Mft167xClient(await WebUsbChannel.open(device), timeouts);
}
