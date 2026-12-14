# mft167x (TypeScript)

[![TypeScript Tests](https://github.com/the78mole/mft167x/actions/workflows/typescript-tests.yml/badge.svg)](https://github.com/the78mole/mft167x/actions/workflows/typescript-tests.yml)
[![npm](https://img.shields.io/npm/v/@the78mole/mft167x?label=%40the78mole%2Fmft167x)](https://www.npmjs.com/package/@the78mole/mft167x)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/the78mole/mft167x/blob/main/LICENSE)

TypeScript library and CLI to talk directly to the **Fluke 1672 / 1673 FC / 1674 FC** multifunction
installation testers, in the browser and in Node.js, without TruTest.

Part of the [mft167x](https://github.com/the78mole/mft167x) project. The protocol itself is
described in [`spec/protocol.md`](https://github.com/the78mole/mft167x/blob/main/spec/protocol.md);
this package follows the Python package [`mft167x`](https://pypi.org/project/mft167x/) closely.

## Features

- Read the project list and complete projects with all measurement results, set the clock, write and
  delete projects
- Transports: **Web Serial** (Chrome / Edge desktop), **WebUSB** (Chrome on Android),
  **Web Bluetooth** (read-only, like the tester's Bluetooth interface), **Node.js** over USB
  ([`serialport`](https://serialport.io)) and Node.js over Bluetooth on Linux ([`node-ble`](https://github.com/chrvadala/node-ble), BlueZ)
- Own Avro implementation (object container files, deflate via [`fflate`](https://github.com/101arrowz/fflate)),
  no Node.js built-ins in the browser code
- TypeScript types for the complete project data model, generated from the tester's Avro schema
- ES modules, no framework dependencies

## Installation

```bash
npm install @the78mole/mft167x
npm install serialport          # only for Node.js over USB
npm install node-ble            # only for Node.js over Bluetooth (Linux)
```

## Browser

Web Serial, WebUSB and Web Bluetooth need a secure context (https or localhost) and a user gesture
(click) for the device dialog.

```ts
import { requestWebSerialTester, buildProject } from "@the78mole/mft167x";

button.onclick = async () => {
  const tester = await requestWebSerialTester(); // browser shows the port chooser
  try {
    const info = await tester.identify(); // { name: "FLUKE1674FC", version: "1.3.1", protocolVersion: 5, … }
    const list = await tester.readProjectList();
    for (const p of list.data.projectList) console.log(p.projectCode, p.projectName);

    const project = await tester.readProject("00000004", (received, total) => console.log(received, total));
    const circuits = project.data.projects[0]?.distributionBoards.flatMap((b) => b.circuits);

    // send a prepared project; the tester adds IDs and its test slots
    await tester.writeProject(
      buildProject({ code: "K4711", name: "Kitchen", boards: [{ code: "V1", circuits: [{ code: "C1" }] }] }),
    );
  } finally {
    await tester.close();
  }
};
```

| Function                                             | Transport                | Platform                                                                   |
| ---------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------- |
| `requestWebSerialTester()` / `getWebSerialTesters()` | Web Serial               | Chrome, Edge (desktop)                                                     |
| `requestWebUsbTester()`                              | WebUSB                   | Chrome on Android (on desktop Linux the kernel driver holds the interface) |
| `requestWebBluetoothTester()`                        | Web Bluetooth, read-only | Chrome, Edge; Bluetooth has to be switched on in the tester's settings     |

Firefox and Safari offer none of these APIs.

[`examples/browser.html`](examples/browser.html) is a small test page: run `npm run build`, serve the
`typescript/` folder (e.g. `npx serve .`) and open `/examples/browser.html` in Chrome.

## Node.js

```ts
import { openSerialTester } from "@the78mole/mft167x/node";

const tester = await openSerialTester(); // finds the port by USB VID/PID 1D6B:0104, or pass "/dev/ttyACM0"
console.log(await tester.identify());
console.log((await tester.readTime()).wallClock);
await tester.close();
```

On Linux your user needs access to the serial port (usually group `dialout`).

Over Bluetooth (Linux with BlueZ; Bluetooth has to be switched on in the tester's settings):

```ts
import { openBleTester } from "@the78mole/mft167x/node";

const tester = await openBleTester(); // the one tester in range, or pass its address
const list = await tester.readProjectList();
await tester.close();
```

## CLI

```bash
npx @the78mole/mft167x identify
npx @the78mole/mft167x list-projects [--json]
npx @the78mole/mft167x read-project 00000004 [--json]
npx @the78mole/mft167x get-time
npx @the78mole/mft167x set-time
npx @the78mole/mft167x write-project kitchen.json [--replace]
npx @the78mole/mft167x delete-project K4711
npx @the78mole/mft167x --port /dev/ttyACM0 identify
npx @the78mole/mft167x --ble list-projects                 # Bluetooth, Linux
npx @the78mole/mft167x --address 00:16:A4:12:34:56 get-time
```

The CLI needs `serialport` for USB and `node-ble` for Bluetooth. Over Bluetooth everything except
`write-project` and `delete-project` works. `write-project` takes the same JSON layouts as the Python
CLI (snake_case keys such as `test_points` and camelCase keys are both accepted), a full project as
printed by `read-project --json`, or an `.avro` file.

## API overview

| API                                                                              | Content                                                                                                                                                                                                |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Mft167xClient`                                                                  | `identify()`, `readProjectList()`, `readProject(code)`, `readTime()`, `writeTime(date?)`, `writeProject(project)`, `deleteProject(code)`, raw variants `readProjectListRaw()` / `readProjectRaw(code)` |
| `Mft167xBleClient`                                                               | the read and clock methods of `Mft167xClient` over Bluetooth                                                                                                                                           |
| `Mft167xReader`                                                                  | common interface of both clients                                                                                                                                                                       |
| `buildProject(layout)`, `encodeProject(project)`                                 | build a project skeleton for writing, encode it as Avro                                                                                                                                                |
| `readContainer()`, `writeContainer()`, `decodeAvroContainer()`                   | Avro object container files                                                                                                                                                                            |
| `QueegProject`, `ProjectList`, `Circuit`, `Result`, …                            | types of the data model                                                                                                                                                                                |
| `ByteChannel`, `BleLink`                                                         | interfaces for own transports (e.g. Capacitor or React Native plugins)                                                                                                                                 |
| `ProtocolError`, `TransportError`, `ProjectExistsError`, `TesterMemoryFullError` | errors                                                                                                                                                                                                 |

The tester has no time zones; `readTime()` returns `{ seconds, wallClock, date }`, where
`wallClock` is the time shown on the tester and `date` the same wall-clock time in the time zone of
the computer.

## Development

```bash
cd typescript
npm ci
npm test               # unit tests, no hardware needed
npm run coverage
npm run typecheck
npm run format
npm run build
npm run sync-schema    # after a change to spec/schema/queeg_project.avsc
```

The tests use the synthetic fixtures in [`spec/fixtures/synthetic/`](../spec/fixtures/synthetic/),
written by the Python package and fastavro, so both implementations are checked against each other.

## Tested hardware

Fluke 1674 FC, firmware 1.3.1 (protocol version 5):

- USB (Node.js): identify, project list, all projects, clock read/set, writing projects (also with
  measurement results), refusing a duplicate code, `--replace`, deleting
- Bluetooth (Node.js, BlueZ): identify, project list, all projects (same content as over USB), clock
  read/set
- Browser (Web Serial, WebUSB, Web Bluetooth): not yet tested with a device
