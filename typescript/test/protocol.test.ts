import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  ProtocolError,
  QUEEG_PROJECT_SCHEMA,
  decodeAvroContainer,
  fromTesterSeconds,
  parseIdentification,
  toTesterSeconds,
  writeContainer,
} from "../src/index.js";

describe("parseIdentification", () => {
  it("parses a 1674 FC with firmware 1.3.1", () => {
    expect(parseIdentification("FLUKE1674FC,1.3.1,5,1,7,12345678")).toEqual({
      name: "FLUKE1674FC",
      version: "1.3.1",
      protocolVersion: 5,
      serialNumber: "12345678",
      extraFields: ["1", "7"],
      raw: "FLUKE1674FC,1.3.1,5,1,7,12345678",
    });
  });

  it("normalises the model name and tolerates short lines", () => {
    const info = parseIdentification("Fluke 1673 FC, 1.1.1, x");
    expect(info.name).toBe("FLUKE1673FC");
    expect(info.protocolVersion).toBeNull();
    expect(info.serialNumber).toBeNull();
    expect(parseIdentification("FLUKE1672").version).toBe("");
  });

  it("rejects other devices", () => {
    expect(() => parseIdentification("FLUKE1664FC,1.0,1")).toThrow(ProtocolError);
  });
});

describe("tester clock values", () => {
  it("counts local wall-clock time as UTC", () => {
    const when = new Date(2026, 11, 14, 1, 22, 54); // local time of this computer
    expect(toTesterSeconds(when)).toBe(Date.UTC(2026, 11, 14, 1, 22, 54) / 1000);
    const t = fromTesterSeconds(0x6b1f44ee);
    expect(t.wallClock).toBe("2026-12-14 01:22:54");
    expect(t.date.getHours()).toBe(1);
    expect(toTesterSeconds(t.date)).toBe(0x6b1f44ee);
  });

  it("uses the current time by default", () => {
    const now = toTesterSeconds();
    expect(Math.abs(now - toTesterSeconds(new Date()))).toBeLessThanOrEqual(1);
  });
});

describe("decodeAvroContainer", () => {
  it("needs exactly one record", () => {
    expect(() => decodeAvroContainer(writeContainer("long", []))).toThrow(/no records/);
    expect(() => decodeAvroContainer(writeContainer("long", [1, 2]))).toThrow(/exactly one/);
    expect(decodeAvroContainer(writeContainer("long", [3]))).toBe(3);
    expect(() => decodeAvroContainer(new Uint8Array(3))).toThrow(ProtocolError);
  });
});

describe("embedded schema", () => {
  it("matches spec/schema/queeg_project.avsc (run npm run sync-schema after changes)", () => {
    const spec = fileURLToPath(new URL("../../spec/schema/queeg_project.avsc", import.meta.url));
    expect(QUEEG_PROJECT_SCHEMA).toEqual(JSON.parse(readFileSync(spec, "utf8")));
  });
});
