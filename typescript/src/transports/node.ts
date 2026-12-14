/**
 * Node.js transport on top of the `serialport` package (optional peer dependency:
 * `npm install serialport`).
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

// Minimal structural types, so the package builds without serialport installed.
interface NodeSerialPort {
  write(data: Uint8Array, cb: (err: Error | null | undefined) => void): boolean;
  drain(cb: (err: Error | null) => void): void;
  close(cb: (err: Error | null) => void): void;
  on(event: "data", cb: (chunk: Uint8Array) => void): this;
  on(event: "close" | "error", cb: (err?: Error) => void): this;
  readonly isOpen: boolean;
}
interface PortInfo {
  path: string;
  vendorId?: string;
  productId?: string;
}
interface SerialPortModule {
  SerialPort: {
    new (options: Record<string, unknown>, cb: (err: Error | null) => void): NodeSerialPort;
    list(): Promise<PortInfo[]>;
  };
}

async function loadSerialPort(): Promise<SerialPortModule> {
  try {
    return (await import(/* @vite-ignore */ "serialport" as string)) as SerialPortModule;
  } catch {
    throw new TransportError("The Node.js transport needs the package serialport: npm install serialport");
  }
}

/** Byte channel on a Node.js serial port. */
export class NodeSerialChannel implements ByteChannel {
  private chunks: Uint8Array[] = [];
  private waiter: ((chunk: Uint8Array | null) => void) | null = null;
  private ended = false;
  private error: Error | null = null;

  constructor(readonly port: NodeSerialPort) {
    port.on("data", (chunk) => this.deliver(new Uint8Array(chunk)));
    port.on("error", (err) => {
      this.error = err ?? new Error("serial port error");
      this.end();
    });
    port.on("close", () => this.end());
  }

  /** Open the serial port at `path` with the tester's settings (115200 8N1). */
  static async open(path: string): Promise<NodeSerialChannel> {
    const { SerialPort } = await loadSerialPort();
    const port = await new Promise<NodeSerialPort>((resolve, reject) => {
      const p = new SerialPort(
        {
          path,
          baudRate: BAUD_RATE,
          dataBits: 8,
          parity: "none",
          stopBits: 1,
          rtscts: false,
          xon: false,
          xoff: false,
        },
        (err) => (err ? reject(new TransportError(`Cannot open ${path}: ${err.message}`)) : resolve(p)),
      );
    });
    return new NodeSerialChannel(port);
  }

  private deliver(chunk: Uint8Array): void {
    const w = this.waiter;
    if (w) {
      this.waiter = null;
      w(chunk);
    } else {
      this.chunks.push(chunk);
    }
  }

  private end(): void {
    this.ended = true;
    const w = this.waiter;
    this.waiter = null;
    w?.(null);
  }

  write(data: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      this.port.write(data, (err) => {
        if (err) reject(new TransportError(`Write failed: ${err.message}`));
      });
      this.port.drain((err) =>
        err ? reject(new TransportError(`Write failed: ${err.message}`)) : resolve(),
      );
    });
  }

  read(): Promise<Uint8Array | null> {
    const chunk = this.chunks.shift();
    if (chunk) return Promise.resolve(chunk);
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  close(): Promise<void> {
    if (!this.port.isOpen) {
      this.end();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.port.close(() => {
        this.end();
        resolve();
      });
    });
  }
}

/** List serial ports with the USB VID/PID of the 167x testers (1D6B:0104). */
export async function findSerialPorts(): Promise<string[]> {
  const { SerialPort } = await loadSerialPort();
  const ports = await SerialPort.list();
  const hex = (n: number): string => n.toString(16).padStart(4, "0");
  return ports
    .filter(
      (p) =>
        p.vendorId?.toLowerCase() === hex(USB_VENDOR_ID) &&
        p.productId?.toLowerCase() === hex(USB_PRODUCT_ID),
    )
    .map((p) => p.path);
}

/** Return the serial port of the one connected tester, or throw {@link TransportError}. */
export async function findSerialPort(): Promise<string> {
  const ports = await findSerialPorts();
  if (ports.length === 0) {
    throw new TransportError(
      `No device with USB VID:PID ${hex4(USB_VENDOR_ID)}:${hex4(USB_PRODUCT_ID)} found. Give the port explicitly.`,
    );
  }
  if (ports.length > 1)
    throw new TransportError(`Several matching devices found: ${ports.join(", ")}. Select one.`);
  return ports[0]!;
}

const hex4 = (n: number): string => n.toString(16).toUpperCase().padStart(4, "0");

/** Open the tester at `path` (default: auto-detect by USB VID/PID) and return a client. */
export async function openSerialTester(
  path?: string,
  timeouts: Partial<TransportTimeouts> = {},
): Promise<Mft167xClient> {
  return new Mft167xClient(await NodeSerialChannel.open(path ?? (await findSerialPort())), timeouts);
}
