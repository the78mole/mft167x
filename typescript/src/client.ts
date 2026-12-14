/**
 * High-level client for a tester connected over its USB serial interface (or any other
 * byte channel that carries the ASCII protocol). See `spec/protocol.md`.
 */

import { ProjectExistsError, ProtocolError, TesterMemoryFullError, TransportError } from "./errors.js";
import { encodeProject } from "./project.js";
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
import { InstrumentTransport, type ByteChannel, type TransportTimeouts } from "./transport.js";
import type { QueegProject } from "./types.js";

/** Progress callback of a transfer: bytes received so far and total size. */
export type ProgressCallback = (received: number, total: number) => void;

const WRITE_STATUS_ERRORS: Record<string, typeof ProtocolError> = {
  "8": TesterMemoryFullError,
  "9": ProjectExistsError,
};

/** Client for the 167x tester family (1672 / 1673 FC / 1674 FC) over the serial protocol. */
export class Mft167xClient implements Mft167xReader {
  readonly transport: InstrumentTransport;

  /** Use an already open byte channel (Web Serial, WebUSB, Node.js serial port, …). */
  constructor(channel: ByteChannel | InstrumentTransport, timeouts: Partial<TransportTimeouts> = {}) {
    this.transport =
      channel instanceof InstrumentTransport ? channel : new InstrumentTransport(channel, timeouts);
  }

  async close(): Promise<void> {
    await this.transport.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  /** Send `ID` and check that a known 167x tester answers. */
  async identify(): Promise<DeviceInfo> {
    await this.transport.writeCommand("ID");
    const response = await this.transport.readTextResponse();
    if (!response) throw new ProtocolError("No response to the ID command (timeout or wrong port).");
    const lines = response.split("\r").map((l) => l.replace(/^\n/, ""));
    if (lines[0] !== "0" || lines.length < 2 || !lines[1]) {
      throw new ProtocolError(`Unexpected ID response: ${JSON.stringify(response)}`);
    }
    return parseIdentification(lines[1]);
  }

  private async readFrame(command: string, what: string, progress?: ProgressCallback): Promise<Uint8Array> {
    await this.transport.writeCommand(command);
    let frame: { ack: string; payload: Uint8Array };
    try {
      frame = await this.transport.readAckSizePayload(progress);
    } catch (err) {
      if (err instanceof TransportError) {
        throw new ProtocolError(`Error while reading ${what}: ${err.message}`);
      }
      throw err;
    }
    if (frame.ack !== "0")
      throw new ProtocolError(`Unexpected ACK to ${command}: ${JSON.stringify(frame.ack)}`);
    return frame.payload;
  }

  /** Send `RLP` and return the raw Avro container of the project list. */
  async readProjectListRaw(progress?: ProgressCallback): Promise<Uint8Array> {
    return this.readFrame("RLP", "the project list", progress);
  }

  /** Send `RLP` and return the decoded project list (metadata of every project). */
  async readProjectList(progress?: ProgressCallback): Promise<ProjectList> {
    return decodeAvroContainer<ProjectList>(await this.readProjectListRaw(progress));
  }

  /** Send `QRP <projectCode>` and return the raw Avro container of the project. */
  async readProjectRaw(projectCode: string, progress?: ProgressCallback): Promise<Uint8Array> {
    return this.readFrame(`QRP ${projectCode}`, `project ${JSON.stringify(projectCode)}`, progress);
  }

  /**
   * Send `QRP <projectCode>` and return the complete project with distribution boards,
   * circuits, test points and all measurement results.
   */
  async readProject(projectCode: string, progress?: ProgressCallback): Promise<QueegProject> {
    return decodeAvroContainer<QueegProject>(await this.readProjectRaw(projectCode, progress));
  }

  /** Send `XG` and read the tester clock. */
  async readTime(): Promise<TesterTime> {
    await this.transport.writeCommand("XG");
    const response = await this.transport.readTextResponse();
    const lines = response.split("\r").map((l) => l.replace(/^\n/, ""));
    if (lines[0] !== "0" || lines.length < 2) {
      throw new ProtocolError(`Unexpected XG response: ${JSON.stringify(response)}`);
    }
    const text = (lines[1] ?? "").trim();
    if (!/^\d+$/.test(text))
      throw new ProtocolError(`Invalid time value in XG response: ${JSON.stringify(text)}`);
    return fromTesterSeconds(Number(text));
  }

  /**
   * Send `XS <seconds>` and set the tester clock (default: now). The tester stores local
   * wall-clock time, so the local time of this computer is sent.
   */
  async writeTime(when: Date = new Date()): Promise<void> {
    await this.transport.writeCommand(`XS ${toTesterSeconds(when)}`);
    const response = await this.transport.readTextResponse();
    if (!response || response[0] !== "0") {
      throw new ProtocolError(`Unexpected XS response: ${JSON.stringify(response)}`);
    }
  }

  /**
   * Write a new project to the tester (`QWP <length>`).
   *
   * `project` is a full project record (see {@link buildProject}) or an already encoded Avro
   * container. The tester never overwrites: if a project with the same code exists,
   * {@link ProjectExistsError} is raised; delete it first with {@link deleteProject}.
   */
  async writeProject(project: QueegProject | Uint8Array): Promise<void> {
    const payload = project instanceof Uint8Array ? project : encodeProject(project);
    await this.transport.writeCommand(`QWP ${payload.length}`);
    let ack: string;
    try {
      ack = await this.transport.readSingleByteAck();
    } catch (err) {
      throw new ProtocolError(`No answer to QWP: ${(err as Error).message}`);
    }
    if (ack !== "0") {
      const ErrorType = WRITE_STATUS_ERRORS[ack] ?? ProtocolError;
      throw new ErrorType(`Tester refused QWP (status ${JSON.stringify(ack)}).`);
    }
    await this.transport.writeRaw(payload);
    let status: string;
    try {
      status = await this.transport.readSingleByteAck();
    } catch (err) {
      throw new ProtocolError(`No status after sending the project: ${(err as Error).message}`);
    }
    const ErrorType = WRITE_STATUS_ERRORS[status];
    if (ErrorType)
      throw new ErrorType(`Tester did not store the project (status ${JSON.stringify(status)}).`);
    if (status !== "0")
      throw new ProtocolError(`Writing the project failed (status ${JSON.stringify(status)}).`);
  }

  /** Delete a project and all its measurements from the tester (`QDP <projectCode>`). */
  async deleteProject(projectCode: string): Promise<void> {
    await this.transport.writeCommand(`QDP ${projectCode}`);
    let status: string;
    try {
      status = await this.transport.readSingleByteAck(60_000);
    } catch (err) {
      throw new ProtocolError(`No answer to QDP ${JSON.stringify(projectCode)}: ${(err as Error).message}`);
    }
    if (status !== "0") {
      throw new ProtocolError(
        `Deleting project ${JSON.stringify(projectCode)} failed (status ${JSON.stringify(status)}).`,
      );
    }
  }
}
