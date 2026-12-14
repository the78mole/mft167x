# mft167x (Python)

[![PyPI](https://img.shields.io/pypi/v/mft167x?label=mft167x)](https://pypi.org/project/mft167x/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/the78mole/mft167x/blob/main/LICENSE)

Python library and CLI to talk directly to the **Fluke 1672 / 1673 FC / 1674 FC** multifunction
installation testers over their serial interface (USB-C) or Bluetooth Low Energy, without TruTest.

Part of the [mft167x](https://github.com/the78mole/mft167x) project. The protocol itself is
described in [`spec/protocol.md`](https://github.com/the78mole/mft167x/blob/main/spec/protocol.md).

## Installation

```bash
uv tool install mft167x      # CLI on your PATH
uv add mft167x               # as a library in your project
```

On Linux your user needs access to the serial port (usually group `dialout`). The tester shows up
as `/dev/ttyACM<n>`.

For Bluetooth Low Energy install the `ble` extra (pulls in [bleak](https://github.com/hbldh/bleak)):

```bash
uv tool install "mft167x[ble]"
uv add "mft167x[ble]"
```

Bluetooth has to be switched on in the tester's settings. Over Bluetooth `identify`,
`list-projects`, `read-project`, `get-time` and `set-time` work; writing or deleting projects
needs USB.

## CLI

```bash
# Find the tester by USB VID/PID (1D6B:0104), show model, firmware and serial number
mft167x identify

# Read the tester clock, or set it to the current PC time
mft167x get-time
mft167x set-time

# List the projects on the tester, as a table or as JSON
mft167x list-projects
mft167x list-projects --json

# Read one project including circuits, test points and measurements
mft167x read-project 00000004
mft167x read-project 00000004 --json

# Give the serial port explicitly
mft167x --port /dev/ttyACM0 identify

# Over Bluetooth Low Energy: the one tester in range, or a given address
mft167x --ble list-projects
mft167x --address 00:16:A4:12:34:56 read-project 00000004 --json
```

## Library

```python
from mft167x import Mft167xClient, find_serial_port

with Mft167xClient(find_serial_port()) as tester:
    info = tester.identify()
    print(info.name, info.version, info.serial_number)

    for project in tester.read_project_list()["data"]["projectList"]:
        print(project["projectCode"], project["projectName"])

    project = tester.read_project("00000004")
```

Over Bluetooth Low Energy `Mft167xBleClient` offers the same read and clock methods:

```python
from mft167x import Mft167xBleClient, find_ble_devices

print(find_ble_devices())  # [(address, name), ...]

with Mft167xBleClient() as tester:  # or Mft167xBleClient("00:16:A4:12:34:56")
    info = tester.identify()
    project = tester.read_project("00000004")
```

## Status

| Command | Function | Status |
|---|---|---|
| `ID` | Identify tester | ✅ verified on hardware |
| `RLP` | List projects | ✅ verified on hardware |
| `QRP` | Read project | ✅ verified on hardware |
| `XG` / `XS` | Read / set clock | ✅ verified on hardware |
| `QWP` | Write project | 🚧 planned |
| `QDP` | Delete project | 🚧 planned |
| BLE download | List and read projects over Bluetooth Low Energy | ✅ verified on hardware |
| BLE clock | Read / set clock over Bluetooth Low Energy | ✅ verified on hardware |

Verified on a 1674 FC with firmware 1.1.1 (protocol version 2) and 1.3.1 (protocol version 5);
the Bluetooth functions with firmware 1.3.1.
