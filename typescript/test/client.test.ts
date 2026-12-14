import { describe, expect, it } from "vitest";

import {
  InstrumentTransport,
  Mft167xClient,
  ProjectExistsError,
  ProtocolError,
  TesterMemoryFullError,
  TransportError,
  buildProject,
  type ByteChannel,
} from "../src/index.js";
import { FakeTester, fixture, fixtureJson } from "./helpers.js";

const projects = { K4711: fixture("project-skeleton.avro") };
const projectList = fixture("project-list.avro");
const fast = { textMs: 500, settleMs: 30, idleMs: 300, transferMs: 2000, ackMs: 300 };

function client(options: ConstructorParameters<typeof FakeTester>[0] = {}): [Mft167xClient, FakeTester] {
  const tester = new FakeTester({ projectList, projects, ...options });
  return [new Mft167xClient(tester, fast), tester];
}

describe("Mft167xClient reading", () => {
  it("identifies the tester", async () => {
    const [c, t] = client();
    const info = await c.identify();
    expect(info.name).toBe("FLUKE1674FC");
    expect(info.protocolVersion).toBe(5);
    expect(t.commands).toEqual(["ID"]);
    await c.close();
  });

  it("rejects bad ID answers", async () => {
    for (const id of ["1\r", "0\rFLUKE1664,1,1\r"]) {
      const [c] = client({ id });
      await expect(c.identify()).rejects.toThrow(ProtocolError);
    }
    const [c] = client({ silent: ["ID"] });
    await expect(c.identify()).rejects.toThrow(/No response/);
  });

  for (const [eol, chunkSize] of [
    ["\r", 64],
    ["\r\n", 1],
    ["\r", 4096],
  ] as const) {
    it(`reads the project list (eol ${JSON.stringify(eol)}, ${chunkSize} byte chunks)`, async () => {
      const [c] = client({ eol, chunkSize });
      const progress: number[] = [];
      const list = await c.readProjectList((n) => progress.push(n));
      expect(list).toEqual(fixtureJson("project-list.json"));
      expect(progress.at(-1)).toBe(projectList.length);
      await c.close();
    });
  }

  it("reads a project", async () => {
    const [c, t] = client();
    expect(await c.readProject("K4711")).toEqual(fixtureJson("project-skeleton.json"));
    expect(t.commands).toEqual(["QRP K4711"]);
  });

  it("reports an unknown project", async () => {
    const [c] = client();
    await expect(c.readProject("nope")).rejects.toThrow(/Unexpected ACK to QRP nope/);
  });

  it("times out on a silent tester", async () => {
    const [c] = client({ silent: ["RLP"] });
    await expect(c.readProjectList()).rejects.toThrow(/Idle timeout .* ACK/);
  });

  it("reads and sets the clock", async () => {
    const [c, t] = client({ clock: 0x6b1f44ee });
    expect((await c.readTime()).wallClock).toBe("2026-12-14 01:22:54");
    await c.writeTime(new Date(2027, 0, 2, 3, 4, 5));
    expect(t.commands[1]).toBe(`XS ${Date.UTC(2027, 0, 2, 3, 4, 5) / 1000}`);
    expect((await c.readTime()).wallClock).toBe("2027-01-02 03:04:05");
  });
});

describe("Mft167xClient writing", () => {
  it("writes a project", async () => {
    const [c, t] = client();
    const project = buildProject({ code: "P1", boards: [{ code: "V1", circuits: [{ code: "C1" }] }] });
    await c.writeProject(project);
    expect(t.commands[0]).toMatch(/^QWP \d+$/);
    expect(t.writtenProject()).toEqual(project);
  });

  it("writes raw bytes in 16 KiB blocks", async () => {
    const [c, t] = client({ chunkSize: 4096 });
    const payload = new Uint8Array(40_000).fill(1);
    await c.writeProject(payload);
    expect(t.written).toEqual(payload);
  });

  it("maps the status codes", async () => {
    const project = buildProject({ code: "P1" });
    await expect(client({ qwpAck: "9" })[0].writeProject(project)).rejects.toThrow(ProjectExistsError);
    await expect(client({ qwpAck: "8" })[0].writeProject(project)).rejects.toThrow(TesterMemoryFullError);
    await expect(client({ qwpAck: "5" })[0].writeProject(project)).rejects.toThrow(/refused QWP/);
    await expect(client({ qwpStatus: "9" })[0].writeProject(project)).rejects.toThrow(ProjectExistsError);
    await expect(client({ qwpStatus: "3" })[0].writeProject(project)).rejects.toThrow(
      /failed \(status "3"\)/,
    );
    await expect(client({ silent: ["QWP"] })[0].writeProject(project)).rejects.toThrow(/No answer to QWP/);
  });

  it("deletes a project", async () => {
    const [c, t] = client();
    await c.deleteProject("P1");
    expect(t.deleted).toEqual(["P1"]);
    await expect(client({ qdpStatus: "1" })[0].deleteProject("P1")).rejects.toThrow(/failed/);
  });
});

/** A channel whose bytes are scripted by the test. */
class ScriptedChannel implements ByteChannel {
  private chunks: Array<Uint8Array | Error | null> = [];
  private waiter: ((v: Uint8Array | null) => void) | null = null;
  private rejecter: ((e: Error) => void) | null = null;
  written: string[] = [];

  push(item: string | Uint8Array | Error | null): void {
    const v = typeof item === "string" ? new TextEncoder().encode(item) : item;
    if (this.waiter) {
      const [w, r] = [this.waiter, this.rejecter!];
      this.waiter = this.rejecter = null;
      if (v instanceof Error) r(v);
      else w(v);
    } else this.chunks.push(v);
  }

  async write(data: Uint8Array): Promise<void> {
    this.written.push(new TextDecoder().decode(data));
  }

  read(): Promise<Uint8Array | null> {
    if (this.chunks.length) {
      const v = this.chunks.shift()!;
      return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
    }
    return new Promise((resolve, reject) => {
      this.waiter = resolve;
      this.rejecter = reject;
    });
  }

  async close(): Promise<void> {
    this.push(null);
  }
}

describe("InstrumentTransport", () => {
  it("rejects an invalid size line", async () => {
    const ch = new ScriptedChannel();
    const tr = new InstrumentTransport(ch, fast);
    ch.push("0\rabc\r");
    await expect(tr.readAckSizePayload()).rejects.toThrow(/Invalid size line/);
  });

  it("does not look for CR inside the payload", async () => {
    const ch = new ScriptedChannel();
    const tr = new InstrumentTransport(ch, fast);
    ch.push("0\r\n4\r\n");
    ch.push(Uint8Array.of(13, 10, 13, 0));
    const frame = await tr.readAckSizePayload();
    expect(Array.from(frame.payload)).toEqual([13, 10, 13, 0]);
  });

  it("times out while waiting for the payload and overall", async () => {
    const ch = new ScriptedChannel();
    const tr = new InstrumentTransport(ch, fast);
    ch.push("0\r10\rabc");
    await expect(tr.readAckSizePayload()).rejects.toThrow(/waiting for payload/);
    const ch2 = new ScriptedChannel();
    const tr2 = new InstrumentTransport(ch2, { ...fast, transferMs: 100 });
    const feeder = setInterval(() => ch2.push("x"), 10);
    await expect(tr2.readAckSizePayload()).rejects.toThrow(/Overall timeout/);
    clearInterval(feeder);
  });

  it("reports a failed or closed connection", async () => {
    const ch = new ScriptedChannel();
    const tr = new InstrumentTransport(ch, fast);
    ch.push(new Error("device lost"));
    await expect(tr.readSingleByteAck()).rejects.toThrow(/device lost/);

    const ch2 = new ScriptedChannel();
    const tr2 = new InstrumentTransport(ch2, fast);
    ch2.push(null);
    await expect(tr2.readTextResponse()).rejects.toThrow(TransportError);
  });

  it("returns a partial text response when the channel closes", async () => {
    const ch = new ScriptedChannel();
    const tr = new InstrumentTransport(ch, fast);
    ch.push("0\r12");
    setTimeout(() => ch.push(null), 5);
    expect(await tr.readTextResponse(1000, 2000)).toBe("0\r12");
  });

  it("times out on a missing status byte and keeps a following LF out", async () => {
    const ch = new ScriptedChannel();
    const tr = new InstrumentTransport(ch, fast);
    await expect(tr.readSingleByteAck(50)).rejects.toThrow(/status byte/);
    ch.push("0");
    setTimeout(() => ch.push("\r\nX"), 20);
    expect(await tr.readSingleByteAck()).toBe("0");
    expect(await tr.readTextResponse()).toBe("X");
  });

  it("returns an empty string when nothing arrives", async () => {
    const tr = new InstrumentTransport(new ScriptedChannel(), fast);
    expect(await tr.readTextResponse(10, 50)).toBe("");
  });

  it("grows and compacts its receive buffer", async () => {
    const ch = new ScriptedChannel();
    const tr = new InstrumentTransport(ch, fast);
    const big = new Uint8Array(20_000).fill(65);
    ch.push(`0\r${big.length}\r`);
    for (let i = 0; i < big.length; i += 1000) ch.push(big.subarray(i, i + 1000));
    expect((await tr.readAckSizePayload()).payload).toEqual(big);
    for (let round = 0; round < 3; round++) {
      ch.push(`0\r3000\r`);
      ch.push(new Uint8Array(3000).fill(round));
      expect((await tr.readAckSizePayload()).payload[0]).toBe(round);
    }
  });
});
