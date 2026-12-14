# mft167x

[![Python Release](https://github.com/the78mole/mft167x/actions/workflows/pypi-publish.yml/badge.svg)](https://github.com/the78mole/mft167x/actions/workflows/pypi-publish.yml) [![Python Tests](https://github.com/the78mole/mft167x/actions/workflows/python-tests.yml/badge.svg)](https://github.com/the78mole/mft167x/actions/workflows/python-tests.yml) [![TypeScript Tests](https://github.com/the78mole/mft167x/actions/workflows/typescript-tests.yml/badge.svg)](https://github.com/the78mole/mft167x/actions/workflows/typescript-tests.yml) [![PyPI](https://img.shields.io/pypi/v/mft167x?label=mft167x)](https://pypi.org/project/mft167x/) [![Python](https://img.shields.io/badge/python-3.10%2B-blue)](https://pypi.org/project/mft167x/)
[![GitHub issues](https://img.shields.io/github/issues/the78mole/mft167x)](https://github.com/the78mole/mft167x/issues) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE) [![Renovate](https://img.shields.io/badge/renovate-enabled-brightgreen.svg)](https://renovatebot.com) [![uv](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/astral-sh/uv/main/assets/badge/v0.json)](https://github.com/astral-sh/uv) [![Ruff](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/astral-sh/ruff/main/assets/badge/v2.json)](https://github.com/astral-sh/ruff)

Libraries and command line tools for the **Fluke 1672 / 1673 FC / 1674 FC** multifunction
installation testers. Read projects and measurement results straight from the tester, set its
clock and (soon) send prepared test projects to it, without TruTest.

The goal is to make the tester usable from your own tools: planning software that sends the
required tests to the tester, test reports in your own layout, or an AI assistant that reads the
results.

## Features

- Talks to the tester over its USB-C serial interface (115200 baud, ASCII commands, Avro data)
- Reads projects and reads or sets the clock wirelessly over Bluetooth Low Energy as well
- Identifies model, firmware, protocol version and serial number
- Lists the projects stored on the tester
- Reads a complete project with distribution boards, circuits, test points and all measurement
  results, including limits and test parameters (RCD type, polarity, multiplier, …)
- Reads and sets the tester clock
- Output as a readable tree or as JSON for further processing
- Fully documented protocol, independent of the programming language

## Packages

| Package | Language | Content | Status |
|---|---|---|---|
| [`mft167x`](python/packages/mft167x/) | Python | Library and CLI | ✅ reading and writing projects |
| [`@the78mole/mft167x`](typescript/) | TypeScript | Library and CLI for the browser (Web Serial, WebUSB, Web Bluetooth) and Node.js | ✅ reading and writing projects |
| MCP server | Python | Access for AI assistants | 🚧 planned |

## Quick start (Python)

```bash
uv tool install mft167x
mft167x identify
mft167x list-projects
mft167x read-project 00000004
mft167x write-project kitchen.json   # see the package README for the JSON layout

# reading over Bluetooth Low Energy (needs the "ble" extra)
uv tool install "mft167x[ble]"
mft167x --ble list-projects
```

See the [Python package README](python/packages/mft167x/README.md) for all commands and the
library API.

## Quick start (TypeScript)

```bash
npm install @the78mole/mft167x
```

```ts
import { requestWebSerialTester } from "@the78mole/mft167x";

const tester = await requestWebSerialTester(); // in a click handler, Chrome / Edge
console.log(await tester.identify());
const project = await tester.readProject("00000004");
```

In Node.js use `openSerialTester()` (USB) or `openBleTester()` (Bluetooth, Linux) from
`@the78mole/mft167x/node`; the package also has a CLI
(`npx @the78mole/mft167x list-projects`). See the [TypeScript package README](typescript/README.md).

## Documentation

| Document | Content |
|---|---|
| [spec/protocol.md](spec/protocol.md) | Serial protocol: transport, commands, framing, Avro data model, limits, open points |
| [spec/schema/queeg_project.avsc](spec/schema/queeg_project.avsc) | Avro schema of a complete project |
| [spec/fixtures/](spec/fixtures/) | Recorded tester data used by the test suites |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development setup, tests, commit and release conventions |

## Compatibility

| Tester | Firmware | Protocol | Status |
|---|---|---|---|
| 1674 FC | 1.1.1 | 2 | ✅ reading verified on hardware |
| 1674 FC | 1.3.1 | 5 | ✅ reading and writing verified on hardware |
| 1672, 1673 FC | – | – | expected to work, not verified |

Reports from other models and firmware versions are welcome: please open an issue with the
output of `mft167x identify`.

## Repository layout

```
spec/          protocol description, Avro schema, fixtures (shared by all languages)
python/        uv workspace with the Python packages
typescript/    TypeScript package @the78mole/mft167x
```

Releases are tagged per language: `py/vX.Y.Z` and `ts/vX.Y.Z`.

## Disclaimer

This project is not affiliated with, endorsed by or supported by Fluke Corporation. "Fluke",
"TruTest" and "Fluke Connect" are trademarks of their respective owners and are used here only
to describe compatibility. Use at your own risk: the person carrying out an inspection remains
responsible for the measurements and their evaluation.

## License

[MIT](LICENSE)
