#!/usr/bin/env node
/** Command line interface (Node.js, USB serial port or Bluetooth on Linux) for the 167x tester family. */

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

import type { Mft167xBleClient } from "./ble.js";
import { Mft167xClient } from "./client.js";
import { ProjectExistsError, ProtocolError, TransportError } from "./errors.js";
import { buildProject, encodeProject, projectCodeOf, type ProjectLayout } from "./project.js";
import { decodeAvroContainer } from "./protocol.js";
import { NodeSerialChannel, findSerialPort } from "./transports/node.js";
import { openBleTester } from "./transports/nodeble.js";
import type { QueegProject, Result, Test } from "./types.js";

const USAGE = `Usage: mft167x [--port <path> | --ble [--address <addr>]] [--timeout <s>] <command> [options]

Talk to a Fluke 1672 / 1673 FC / 1674 FC installation tester over USB or Bluetooth.

Commands:
  identify                       Show model, firmware and serial number (ID)
  get-time                       Read the tester clock (XG)
  set-time [--yes]               Set the tester clock to the PC time (XS)
  list-projects [--json]         List the projects on the tester (RLP)
  read-project <code> [--json]   Read one project with all measurements (QRP)
  write-project <file> [--replace] [--yes]
                                 Write a project from a JSON layout, a full project JSON
                                 or an .avro file (QWP)
  delete-project <code> [--yes]  Delete a project and its measurements (QDP)

Options:
  --port <path>     Serial port (default: auto-detect by USB VID/PID 1D6B:0104)
  --ble             Connect over Bluetooth Low Energy instead of USB (Linux/BlueZ, needs
                    node-ble; read-only: everything except write-project / delete-project)
  --address <addr>  Bluetooth address of the tester (implies --ble; default: the one in range)
  --timeout <s>     Timeout for text commands in seconds (default 10)
  -h, --help        Show this help
  -v, --version     Show the version`;

class UsageError extends Error {}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N]: `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function resultLine(
  r: Pick<Result, "name" | "value" | "unit" | "unitPrefix" | "limit" | "status"> & { resultStatus?: string },
): string {
  let line = `${r.name ?? ""}: ${r.value ?? ""}${r.unitPrefix ?? ""}${r.unit ?? ""}`.trimEnd();
  const extras: string[] = [];
  if (r.limit) extras.push(`Limit: ${r.limit}`);
  const status = r.resultStatus || r.status;
  if (status) extras.push(`Status: ${status}`);
  if (extras.length) line += `  (${extras.join(", ")})`;
  return line;
}

function printTests(tests: Test[], indent: string): void {
  for (const test of tests) {
    if (!test.results?.length) continue;
    console.log(`${indent}${test.function}`);
    for (const result of test.results) {
      console.log(`${indent}  ${resultLine(result)}`);
      if (result.parameters?.length) {
        console.log(`${indent}    [${result.parameters.map((p) => `${p.name}=${p.value}`).join(", ")}]`);
      }
      for (const sub of result.subResults ?? []) console.log(`${indent}    - ${resultLine(sub as Result)}`);
    }
  }
}

function printProjectTree(project: QueegProject["data"]["projects"][number]): void {
  const d = project.projectDescription;
  console.log(`Project ${project.projectCode}: ${project.projectName}`);
  console.log(`  Status:       ${d.status}`);
  console.log(`  Certificate:  ${d.certificateType}`);
  console.log(`  Order no.:    ${d.orderNo}`);
  console.log(`  Client:       ${project.client.name}`);
  console.log(`  Site:         ${project.site.name}`);
  for (const board of project.distributionBoards) {
    const bd = board.distributionBoardDescription;
    console.log(`\n  Distribution board ${board.code}: ${board.name}`);
    console.log(`    System: ${bd.systemType}, phases: ${bd.nrOfPhases}`);
    printTests(board.distributionBoardTests, "    ");
    for (const circuit of board.circuits) {
      console.log(`\n    Circuit ${circuit.code}: ${circuit.name}`);
      if (circuit.circuitDescription.description) {
        console.log(`      Description: ${circuit.circuitDescription.description}`);
      }
      printTests(circuit.circuitTests, "      ");
      for (const tp of circuit.testPoints) {
        console.log(`      Test point ${tp.code}: ${tp.name}`);
        printTests(tp.testPointTests, "        ");
      }
    }
  }
}

function loadProjectFile(path: string): { code: string; payload: Uint8Array } {
  if (path.toLowerCase().endsWith(".avro")) {
    const payload = new Uint8Array(readFileSync(path));
    return { code: projectCodeOf(decodeAvroContainer<QueegProject>(payload)), payload };
  }
  const data = JSON.parse(readFileSync(path, "utf8")) as QueegProject | ProjectLayout;
  const record = "data" in data ? data : buildProject(data);
  return { code: projectCodeOf(record), payload: encodeProject(record) };
}

const json = (value: unknown): string => JSON.stringify(value, null, 2);

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      port: { type: "string" },
      ble: { type: "boolean", default: false },
      address: { type: "string" },
      timeout: { type: "string", default: "10" },
      json: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      replace: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
  if (values.version) {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version: string;
    };
    console.log(pkg.version);
    return 0;
  }
  const [command, arg] = positionals;
  if (values.help || !command) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  const known = [
    "identify",
    "get-time",
    "set-time",
    "list-projects",
    "read-project",
    "write-project",
    "delete-project",
  ];
  if (!known.includes(command)) throw new UsageError(`Unknown command: ${command}`);
  if (["read-project", "write-project", "delete-project"].includes(command) && !arg) {
    throw new UsageError(`${command} needs an argument.`);
  }

  const useBle = values.ble || values.address !== undefined;
  if (useBle && values.port)
    throw new UsageError("--port is for USB and cannot be combined with --ble / --address.");
  if (useBle && (command === "write-project" || command === "delete-project")) {
    throw new UsageError(
      `${command} is only possible over USB; the tester's Bluetooth interface is read-only.`,
    );
  }

  // Load the file and ask for confirmations before touching the tester.
  const file = command === "write-project" ? loadProjectFile(arg!) : null;
  if (
    command === "set-time" &&
    !values.yes &&
    !(await confirm("Set the tester clock to the current PC time now?"))
  ) {
    return 1;
  }
  if (
    command === "delete-project" &&
    !values.yes &&
    !(await confirm(`Delete project ${JSON.stringify(arg)} and all its measurements from the tester?`))
  ) {
    return 1;
  }

  const timeoutMs = Number(values.timeout) * 1000;
  let label: string;
  let client: Mft167xClient | Mft167xBleClient;
  if (useBle) {
    label = values.address ? `Bluetooth ${values.address}` : "Bluetooth";
    client = await openBleTester(values.address, { replyTimeoutMs: timeoutMs });
  } else {
    label = values.port ?? (await findSerialPort());
    client = new Mft167xClient(await NodeSerialChannel.open(label), { textMs: timeoutMs });
  }
  try {
    switch (command) {
      case "identify": {
        const info = await client.identify();
        console.log(`Connection:        ${label}`);
        console.log(`Device:            ${info.name}`);
        console.log(`Firmware version:  ${info.version}`);
        console.log(`Protocol version:  ${info.protocolVersion}`);
        console.log(`Serial number:     ${info.serialNumber ?? "(not in ID response)"}`);
        if (info.extraFields.length)
          console.log(`Other raw fields:  ${info.extraFields.join(", ")}  (meaning unknown)`);
        break;
      }
      case "get-time":
        console.log(`Tester time: ${(await client.readTime()).wallClock}`);
        break;
      case "set-time":
        await client.writeTime();
        console.log("Tester clock set.");
        break;
      case "list-projects": {
        const list = await client.readProjectList();
        if (values.json) {
          console.log(json(list));
          break;
        }
        const projects = list.data.projectList;
        if (!projects.length) {
          console.log("No projects found on the tester.");
          break;
        }
        const header = ["Code", "Name", "Client", "Site"];
        const rows = projects.map((p) => [p.projectCode, p.projectName, p.client.name, p.site.name]);
        const widths = header.map((_, i) => Math.max(...[header, ...rows].map((r) => r[i]!.length)));
        const fmt = (r: string[]): string =>
          r
            .map((c, i) => c.padEnd(widths[i]!))
            .join("  ")
            .trimEnd();
        console.log(fmt(header));
        console.log(widths.map((w) => "-".repeat(w)).join("  "));
        for (const r of rows) console.log(fmt(r));
        console.log(`\n${projects.length} project(s) on the tester.`);
        break;
      }
      case "read-project": {
        const project = await client.readProject(arg!);
        // For an unknown code the tester answers with an empty project record.
        if (!project.data.projects.some((p) => p.projectCode)) {
          throw new ProtocolError(`Project ${JSON.stringify(arg)} not found on the tester.`);
        }
        if (values.json) console.log(json(project));
        else project.data.projects.forEach(printProjectTree);
        break;
      }
      case "write-project": {
        if (!(client instanceof Mft167xClient)) break; // checked above
        const { code, payload } = file!;
        const codes = (await client.readProjectList()).data.projectList.map((p) => p.projectCode);
        if (codes.includes(code)) {
          if (!values.replace) {
            throw new ProjectExistsError(
              `Project ${JSON.stringify(code)} already exists on the tester. Use --replace to delete and rewrite it.`,
            );
          }
          const question = `Delete project ${JSON.stringify(code)} on the tester, including all its measurements, and write it again?`;
          if (!values.yes && !(await confirm(question))) return 1;
          await client.deleteProject(code);
        }
        await client.writeProject(payload);
        console.log(`Project ${JSON.stringify(code)} written (${payload.length} bytes).`);
        break;
      }
      case "delete-project": {
        if (!(client instanceof Mft167xClient)) break; // checked above
        const codes = (await client.readProjectList()).data.projectList.map((p) => p.projectCode);
        if (!codes.includes(arg!))
          throw new ProtocolError(`Project ${JSON.stringify(arg)} not found on the tester.`);
        await client.deleteProject(arg!);
        console.log(`Project ${JSON.stringify(arg)} deleted.`);
        break;
      }
    }
  } finally {
    await client.close();
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    if (err instanceof UsageError) {
      console.error(`Error: ${err.message}\n\n${USAGE}`);
      process.exit(2);
    }
    const known = err instanceof ProtocolError || err instanceof TransportError || err instanceof SyntaxError;
    console.error(`Error: ${known || err instanceof Error ? (err as Error).message : String(err)}`);
    process.exit(1);
  },
);
