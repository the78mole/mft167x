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
`list-projects`, `read-project`, `get-time` and `set-time` work; `write-project` and
`delete-project` need USB, the tester's Bluetooth interface is read-only.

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

# Write a new project from a JSON layout (USB only); --replace deletes an existing
# project with the same code first, including its measurements
mft167x write-project kitchen.json
mft167x write-project kitchen.json --replace

# Delete a project including all its measurements (USB only)
mft167x delete-project K4711

# Give the serial port explicitly
mft167x --port /dev/ttyACM0 identify

# Over Bluetooth Low Energy: the one tester in range, or a given address
mft167x --ble list-projects
mft167x --address 00:16:A4:12:34:56 read-project 00000004 --json
```

## Writing projects

`write-project` takes a compact JSON layout. The tester adds IDs and its standard test slots
to every distribution board, circuit and test point, so only the structure is needed:

```json
{
  "code": "K4711",
  "name": "Kitchen refurbishment",
  "client": {"name": "Smith", "street": "Main Street 1", "postal_code": "10115", "city": "Berlin"},
  "boards": [
    {
      "code": "V1",
      "name": "Main board",
      "system_type": "TN-C-S",
      "circuits": [
        {
          "code": "C1",
          "name": "Sockets kitchen",
          "test_points": [
            {"code": "M1", "name": "Socket left"},
            {"code": "M2", "name": "Socket right"}
          ]
        },
        {"code": "C2", "name": "Lights", "description": "Ceiling lights"}
      ]
    }
  ]
}
```

Unlike TruTest this also creates test points. A full project as printed by
`read-project --json`, or an `.avro` file, is accepted as well. The tester never overwrites a
project; `--replace` deletes it first, which also deletes its measurements.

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

Writing and deleting projects (USB only):

```python
from mft167x import Mft167xClient, ProjectExistsError, build_project, find_serial_port

layout = {
    "code": "K4711",
    "name": "Kitchen refurbishment",
    "boards": [{"code": "V1", "circuits": [{"code": "C1", "test_points": [{"code": "M1"}]}]}],
}

with Mft167xClient(find_serial_port()) as tester:
    try:
        tester.write_project(build_project(layout))
    except ProjectExistsError:
        tester.delete_project("K4711")  # also deletes its measurements
        tester.write_project(build_project(layout))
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
| `QWP` | Write project (including test points) | ✅ verified on hardware (firmware 1.3.1) |
| `QDP` | Delete project | ✅ verified on hardware (firmware 1.3.1) |
| BLE download | List and read projects over Bluetooth Low Energy | ✅ verified on hardware |
| BLE clock | Read / set clock over Bluetooth Low Energy | ✅ verified on hardware |

Verified on a 1674 FC with firmware 1.1.1 (protocol version 2) and 1.3.1 (protocol version 5);
the Bluetooth functions with firmware 1.3.1.
