/**
 * Protocol helpers shared by the USB and the Bluetooth client: identification line,
 * tester clock values and Avro payload decoding. See `spec/protocol.md`.
 */

import { readContainer } from "./avro.js";
import { ProtocolError } from "./errors.js";
import type { QueegProject } from "./types.js";

/** Model names known to speak this protocol (after removing spaces and upper-casing). */
export const KNOWN_INSTRUMENT_NAMES: readonly string[] = ["FLUKE1672", "FLUKE1673FC", "FLUKE1674FC"];

// Field 5 of the ID line equals the toolSerialNumber in measurement results
// (verified on a 1674 FC with firmware 1.1.1 and 1.3.1).
const SERIAL_NUMBER_FIELD_INDEX = 5;

/** Parsed identification of a tester. */
export interface DeviceInfo {
  /** Normalised model name, e.g. `FLUKE1674FC`. */
  name: string;
  /** Firmware version, e.g. `1.3.1`. */
  version: string;
  /** Protocol version (2 with firmware 1.1.1, 5 with firmware 1.3.1), or `null` if not numeric. */
  protocolVersion: number | null;
  /** Serial number (field 5), or `null` if the line is shorter. */
  serialNumber: string | null;
  /** Fields whose meaning is not (fully) known, in order: field 3, hardware revision, …. */
  extraFields: string[];
  /** The raw identification line. */
  raw: string;
}

/**
 * Parse the comma-separated identification line, e.g. `FLUKE1674FC,1.3.1,5,1,<n>,<serial>`.
 *
 * The tester sends this line as the answer to `ID` and also writes it into the
 * `data.version` field of every Avro export.
 */
export function parseIdentification(line: string): DeviceInfo {
  const fields = line.split(",").map((f) => f.trim());
  const rawName = fields[0] ?? "";
  const name = rawName.replace(/\s+/g, "").toUpperCase();
  if (!KNOWN_INSTRUMENT_NAMES.includes(name)) {
    throw new ProtocolError(
      `Unknown or unsupported instrument type: ${JSON.stringify(rawName)} ` +
        `(expected one of ${KNOWN_INSTRUMENT_NAMES.join(", ")})`,
    );
  }
  const protocolText = fields[2];
  const protocolVersion =
    protocolText !== undefined && /^\d+$/.test(protocolText) ? Number(protocolText) : null;
  return {
    name,
    version: fields[1] ?? "",
    protocolVersion,
    serialNumber: fields[SERIAL_NUMBER_FIELD_INDEX] ?? null,
    extraFields: fields.filter((_, i) => ![0, 1, 2, SERIAL_NUMBER_FIELD_INDEX].includes(i)),
    raw: line,
  };
}

/**
 * The tester clock as read from the device.
 *
 * The tester has no notion of time zones: it counts local wall-clock time as if it were UTC.
 */
export interface TesterTime {
  /** Raw clock value (seconds, local wall-clock time counted as UTC). */
  seconds: number;
  /** The time shown on the tester, `YYYY-MM-DD HH:MM:SS`. */
  wallClock: string;
  /** The same wall-clock time interpreted in the time zone of this computer. */
  date: Date;
}

/**
 * Convert `when` (default: now) into the tester's clock value: the local wall-clock time of
 * this computer, counted as if it were UTC.
 */
export function toTesterSeconds(when: Date = new Date()): number {
  return (
    Date.UTC(
      when.getFullYear(),
      when.getMonth(),
      when.getDate(),
      when.getHours(),
      when.getMinutes(),
      when.getSeconds(),
    ) / 1000
  );
}

/** Convert a tester clock value into a {@link TesterTime}. */
export function fromTesterSeconds(seconds: number): TesterTime {
  const utc = new Date(seconds * 1000);
  const date = new Date(
    utc.getUTCFullYear(),
    utc.getUTCMonth(),
    utc.getUTCDate(),
    utc.getUTCHours(),
    utc.getUTCMinutes(),
    utc.getUTCSeconds(),
  );
  const wallClock = utc.toISOString().slice(0, 19).replace("T", " ");
  return { seconds, wallClock, date };
}

/** Decode an Avro object container that holds exactly one record (all tester exports do). */
export function decodeAvroContainer<T = unknown>(payload: Uint8Array): T {
  let records: unknown[];
  try {
    records = readContainer(payload).records;
  } catch (err) {
    throw new ProtocolError(`Invalid Avro payload: ${(err as Error).message}`);
  }
  if (records.length === 0) throw new ProtocolError("The Avro container holds no records.");
  if (records.length > 1) throw new ProtocolError(`Expected exactly one Avro record, got ${records.length}.`);
  return records[0] as T;
}

/** One entry of the project list (`RLP`): metadata only, without circuits and results. */
export interface ProjectListEntry {
  projectCode: string;
  projectName: string;
  projectId: string;
  creationDate: number;
  lastUpdateTimestamp: number;
  lastUpdateMeasurementTimestamp: number;
  inspectionTemplateReference: string;
  region: string;
  projectDescription: { status: string };
  client: { code: string; name: string; clientId: string };
  site: { code: string; name: string; siteId: string };
}

/** The decoded project list as returned by `RLP` (or the Bluetooth download). */
export interface ProjectList {
  data: {
    /** Identification line of the tester, same as the answer to `ID`. */
    version: string;
    projectList: ProjectListEntry[];
  };
}

/** Common read API of the USB and the Bluetooth client. */
export interface Mft167xReader {
  identify(): Promise<DeviceInfo>;
  readProjectList(): Promise<ProjectList>;
  readProject(projectCode: string): Promise<QueegProject>;
  readTime(): Promise<TesterTime>;
  writeTime(when?: Date): Promise<void>;
  close(): Promise<void>;
}
