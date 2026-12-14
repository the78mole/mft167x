# Serial protocol of the Fluke 1672 / 1673 FC / 1674 FC

This document describes how a PC talks to the testers of the 167x family (1672, 1673 FC,
1674 FC). It is the common reference for all implementations in this repository. Where a
statement is an observation on real hardware, the firmware version is given.

## Overview

- The tester is addressed as a **serial port** (USB-C, CDC-ACM), 115200 baud, 8N1.
- Commands are **ASCII lines** terminated by `\r`.
- Projects and project lists are transferred as **Apache Avro object container files**
  (codec `deflate`, schema embedded in the header).
- There is no authentication and no encryption on this link.
- Over **Bluetooth Low Energy** a download service delivers the same Avro exports (project
  list and projects) and a clock characteristic replaces `XG` / `XS`, see [Bluetooth Low Energy download](#bluetooth-low-energy-download).

```mermaid
flowchart LR
    subgraph PC["PC / phone / browser"]
        APP["Client<br/>(mft167x)"]
    end
    subgraph Link["Transport"]
        USB["USB-C<br/>CDC-ACM serial port<br/>VID 1D6B / PID 0104"]
        BT["Bluetooth Low Energy<br/>download + clock<br/>(no writing of projects)"]
    end
    subgraph DUT["Tester 1672 / 1673 FC / 1674 FC"]
        FW["Firmware<br/>ASCII command interpreter"]
    end

    APP -- "115200 8N1, ASCII + Avro" --> USB --> FW
    APP -. "binary commands, Avro exports" .-> BT -.-> FW
```

## Transport

### Connection parameters

```
Baud rate:  115200
Data bits:  8
Parity:     none
Stop bits:  1
Handshake:  none (no RTS/CTS, no XON/XOFF)
Timeouts:   text commands about 10 s read / 5 s write
            Avro transfers: up to 7 minutes in total, 60 s idle
```

### USB identification

The testers enumerate as a CDC-ACM device with

```
VID = 1D6B
PID = 0104
```

`1D6B` is the vendor ID of the Linux Foundation, used by generic USB gadgets, so this pair
is not globally unique. A client should always confirm the device with the `ID` command.

The device is a composite gadget. With firmware 1.3.1 it shows interface 0/1 as an RNDIS
network adapter (Linux driver `rndis_host`, no IP address is offered) and interface 2 as the
CDC-ACM serial port (product string `FLK-167x Series`). Only the serial port is used here.

### Operating systems and browsers

- **Linux:** the kernel driver `cdc_acm` creates `/dev/ttyACM<n>`. The user needs access to
  the port (usually group `dialout`). ModemManager may probe new ACM devices and get in the
  way; a udev rule avoids that:

  ```
  ATTRS{idVendor}=="1d6b", ATTRS{idProduct}=="0104", ENV{ID_MM_DEVICE_IGNORE}="1"
  ```

- **Windows:** the built-in `usbser` driver creates a COM port.
- **Browser, desktop:** [Web Serial](https://developer.mozilla.org/docs/Web/API/Web_Serial_API)
  (Chrome, Edge) on top of the OS driver. Recommended for web applications.
- **Browser, Android:** [WebUSB](https://developer.mozilla.org/docs/Web/API/WebUSB_API)
  (Chrome). Claim the data interface (class `0x0A`, one bulk IN and one bulk OUT endpoint);
  optionally send `SET_LINE_CODING` (`0x20`, 115200 8N1) and `SET_CONTROL_LINE_STATE`
  (`0x22`, DTR+RTS) to the control interface. On desktop Linux WebUSB usually fails because
  `cdc_acm` already holds the interface.
- **Firefox / Safari:** neither Web Serial nor WebUSB; only file import/export is possible.

### Bluetooth

There is **no Bluetooth serial port** (checked on a 1674 FC with firmware 1.3.1): the radio is
dual mode, but classic Bluetooth only offers the PnP information record (no RFCOMM / SPP), so
the ASCII commands of this document cannot be used over Bluetooth. Instead the tester offers a
**download service over Bluetooth Low Energy** that delivers the same Avro exports as `RLP`
and `QRP`, plus a clock characteristic that works like `XG` / `XS`. See [Bluetooth Low Energy download](#bluetooth-low-energy-download).

## Command set

All commands are ASCII lines terminated by `\r` (no `\n`). There are two kinds of
responses: plain text and an ACK/size/payload frame for Avro data.

| Command | Meaning | Response |
|---|---|---|
| `ID\r` | Identify the tester | text |
| `RLP\r` | Read the list of projects | ACK + size + Avro payload |
| `QRP <projectCode>\r` | Read one project | ACK + size + Avro payload |
| `QWP <length>\r` | Announce writing a project of `<length>` bytes | single ACK byte, then send raw bytes |
| `QDP <projectCode>\r` | Delete a project | single status byte (`0` = OK) |
| `XG\r` | Read the clock | text |
| `XS <seconds>\r` | Set the clock | text |

### `ID` – identify the tester

```mermaid
sequenceDiagram
    participant Client
    participant Tester
    Client->>Tester: "ID\r"
    Tester-->>Client: "0\rFLUKE1674FC,<firmware>,<protocolVersion>,...\r"
```

Split the response at `\r`: part 0 is the ACK (`0`), part 1 a comma-separated list.

| Field | Content | Example |
|---|---|---|
| 0 | Model name | `FLUKE1674FC` |
| 1 | Firmware version | `1.1.1`, `1.3.1` |
| 2 | Protocol version | `2` (firmware 1.1.1), `5` (firmware 1.3.1) |
| 3 | unknown | `1` |
| 4 | Hardware revision (the same value appears as "Hardware Revision String" in the Bluetooth device information) | – |
| 5 | Serial number (same value as `toolSerialNumber` in measurement results) | – |

Known model names, after removing spaces and upper-casing: `FLUKE1672`, `FLUKE1673FC`,
`FLUKE1674FC`. Reading projects needs at least protocol version 2. Seen so far: version 2
with firmware 1.1.1 and version 5 with firmware 1.3.1, both on a 1674 FC. The read commands
(`ID`, `RLP`, `QRP`, `XG`) and the Avro schema are unchanged between the two; a client should
not reject higher protocol versions.

### `RLP` – read the project list

```mermaid
sequenceDiagram
    participant Client
    participant Tester
    Client->>Tester: "RLP\r"
    Tester-->>Client: ACK line "0" + CR (+ optional LF)
    Tester-->>Client: size line "<N>" + CR (+ optional LF)
    Tester-->>Client: N raw bytes (Avro object container file, deflate)
```

Framing: read up to the first `\r` (ACK, expected `0`), then up to the next `\r` (size as
decimal ASCII), then exactly `size` raw bytes. Skip one optional `\n` after each `\r`; it may
arrive in a later USB packet than the `\r`.
After switching to payload mode the client must not look for `\r` any more, because the
binary payload may contain that byte.

The payload is a project list with only the metadata of each project (code, name,
timestamps, short client and site info), without circuits and measurements:
`{ data: { version, projectList: [...] } }`.

### `QRP <projectCode>` – read one project

Same frame as `RLP`, with the project code as parameter, e.g. `QRP 00000004\r`. The payload
is a complete `QueegProject` (see [Data model](#data-model)).

For an unknown project code the tester still answers with ACK `0` and a container whose project
record is empty (empty `projectCode`, no distribution boards; firmware 1.3.1). A client should
check the project code of the answer.

### `QWP <length>` – write a project

```mermaid
sequenceDiagram
    participant Client
    participant Tester
    Client->>Tester: "QWP <byteLength>\r"
    Tester-->>Client: 1 byte ACK (+ 1 byte CR)
    alt ACK == "0"
        Client->>Tester: <byteLength> raw bytes (Avro QueegProject, deflate)
        Tester-->>Client: 1 byte status (+ CR)
    end
```

Both the ACK and the final status are **single ASCII digits** (optionally followed by CR),
not text lines.

| Code | Meaning |
|---|---|
| `0` | Project written |
| `8` | Tester memory full |
| `9` | A project with this code already exists on the tester |
| other | Communication or device error |

The tester never overwrites a project: to change one, delete it with `QDP` and write it again.

Verified on a 1674 FC with firmware 1.3.1 (protocol version 5): the ACK arrives after about
0.2 s, the status about 0.5 s after an 8.5 KB project; nothing has to be confirmed on the
tester. TruTest waits up to 6 minutes for both, so larger projects may take longer. An
independent browser implementation ([kylewismith/fluke-usb](https://github.com/kylewismith/fluke-usb))
sends the Avro bytes in blocks of 16 KiB.

#### What to send

TruTest, and this repository, send a **skeleton** and let the tester fill in the rest:

- `data.version` = `"1.0.0"`; the tester replaces it with its own ID line.
- All IDs (`projectId`, `clientId`, `siteId`, `distributionBoardId`, `circuitId`,
  `testPointId`, `addressId`, `projectDescriptionId`) are empty strings.
- `distributionBoardTests`, `circuitTests` and `testPointTests` are empty arrays.
- Timestamps follow the tester convention (local wall-clock time as Unix time, milliseconds).

The tester then assigns the next free `projectId` (IDs are not reused after a delete), links
client and site `Default` to its existing entries, and adds its standard test slots: 13 per
distribution board, 14 per circuit and 14 per test point (see
[Test slots](#test-slots-testfunction-and-testtemplatecolumnname)).

**Test points can be written, too.** TruTest always sends empty `testPoints` arrays, so test
points can otherwise only be created on the tester itself. A test point needs only `code` and
`name`; the tester adds its test slots like for a circuit.

Projects that already contain measurement results can be written as well: a project read with
`QRP`, given a new `projectCode` and sent back unchanged otherwise was accepted, and reading it
again returned all its results (1674 FC, firmware 1.3.1, a project with 3 results).

In the exports (`QRP`, Bluetooth download) only `projectId` is filled; `distributionBoardId`,
`circuitId` and `testPointId` are empty, also for projects created on the tester (firmware 1.3.1).

The Avro schema to use is the tester's own (see [`schema/queeg_project.avsc`](schema/queeg_project.avsc)),
deflate-compressed. Firmware before protocol version 4 used the same schema without
`region`.

### `QDP <projectCode>` – delete a project

```mermaid
sequenceDiagram
    participant Client
    participant Tester
    Client->>Tester: "QDP <projectCode>\r"
    Tester-->>Client: 1 byte status (+ CR): "0" = OK, anything else = error
```

Deletes the project including all its measurements, without a confirmation on the tester.
Verified on a 1674 FC with firmware 1.3.1. For an unknown project code the status is `2`.

### `XG` / `XS` – read and set the clock

```mermaid
sequenceDiagram
    participant Client
    participant Tester
    Client->>Tester: "XG\r"
    Tester-->>Client: "0\r<unixSeconds>\r"

    Client->>Tester: "XS <unixSecondsLocal>\r"
    Tester-->>Client: status ("0" = OK)
```

The tester has no notion of time zones and keeps local wall-clock time. To set it, send the
current UTC Unix time **plus** the local UTC offset in seconds. `XG` returns the same kind of
value, so interpreting it as UTC gives the local time shown on the tester.

A tester clock that is far off (e.g. reset to an old date) makes all measurement
timestamps wrong, so clients should check it before a test session.

## Bluetooth Low Energy download

Verified on a 1674 FC with firmware 1.3.1. Bluetooth has to be switched on in the tester's
settings. The tester then advertises as `1674FC` with the download service UUID.

| Service | Characteristic | Use |
|---|---|---|
| Device Information `180A` | `2A24` model, `2A25` serial number, `2A26` firmware, `2A27` hardware revision, `2A29` manufacturer | read |
| `b6981809-7562-11e2-b50d-00163e46f8fe` (advertised) | `b698293f-…` **control point** | write without response (commands), notify (replies) |
| | `b6982940-…` **data** | notify (export bytes) |
| `b6981801-7562-11e2-b50d-00163e46f8fe` | `b698290e-…` **clock** | write without response (commands), notify (clock value) |

All vendor UUIDs share the suffix `-7562-11e2-b50d-00163e46f8fe`. The control point rejects
writes with response ("Write Not Permitted"); use write without response.

### Commands (control point)

| Bytes | Meaning |
|---|---|
| `80` | Prepare the project list export (like `RLP`) and report its size |
| `84` + project code in ASCII | Prepare one project export (like `QRP <projectCode>`) and report its size, e.g. `84 30 30 30 30 30 30 30 34` for `00000004` |
| `82` + offset (u32 LE) + length (u32 LE) | Send `length` bytes of the prepared export from `offset` as data notifications (9 bytes in total) |
| `83` | Cancel the running download |

### Replies (control point notifications)

| Bytes | Meaning |
|---|---|
| `01 <op>` | Command accepted |
| `02 <op>` | Command completed; for `80` / `84` followed by the export size as u32 LE (`02 80 06 06 00 00` = 1542 bytes) |
| `03 <op>` | Command failed, e.g. unknown project code or unknown command (an ASCII `ID` answers `03 86`) |

### Sequence

Request an MTU of 512 after connecting: the tester then hands out blocks of up to 500 bytes
(with the default MTU of 23 only 20 bytes fit into one notification). The data notifications of a
block may arrive before or after its `02 82` reply, so wait until the requested bytes are there.

```mermaid
sequenceDiagram
    participant C as Client
    participant T as Tester
    C->>T: enable notifications on control point and data
    C->>T: 80 (or 84 + project code)
    T-->>C: 01 80
    T-->>C: 02 80 <size u32 LE>
    loop until size bytes received
        C->>T: 82 <offset u32 LE> <length u32 LE>
        T-->>C: 01 82
        T-->>C: data notifications (length bytes)
        T-->>C: 02 82
    end
    Note over C: the bytes form an Avro object container file
```

The result is the same Avro container as over USB. The tester builds a fresh export for every
request, so `resultId` GUIDs, `creationDate`, `lastUpdateTimestamp`,
`lastUpdateMeasurementTimestamp` and the empty-default
`client.code` / `site.code` change between two downloads of the same project; the measurement
content stays identical. The `data.version` field holds the same identification line as the
answer to `ID` (`FLUKE1674FC,1.3.1,5,1,<hardware revision>,<serial number>`).

### Clock

The clock characteristic `b698290e-…` (service `b6981801-…`) replaces `XG` / `XS`. Enable its
notifications first. The value is the same as over USB: local wall-clock time counted as if it
were UTC (see [`XG` / `XS`](#xg--xs--read-and-set-the-clock)), here as an unsigned 64-bit
little-endian number of seconds.

| Write | Answer (notification) |
|---|---|
| `00` | current clock value, 8 bytes, e.g. `ee 44 1f 6b 00 00 00 00` = 2026-12-14 01:22:54 |
| `01` + clock value (8 bytes) | the new clock value, 8 bytes |

Verified on a 1674 FC with firmware 1.3.1.

Not available over Bluetooth: writing (`QWP`) and deleting (`QDP`) projects.

## Payload format: Apache Avro

Project lists and projects are standard **Avro object container files** with codec
`deflate`. The schema is embedded in the container header, so any Avro reader (e.g.
`fastavro` in Python, or the small implementation in the TypeScript package) can decode a
payload without a hand-written schema. Reading is therefore robust against schema changes in new firmware; writing must
match what the firmware expects.

The complete schema of a single project (`Queeg.QueegProject`) is in
[`schema/queeg_project.avsc`](schema/queeg_project.avsc).

### Data model

```mermaid
classDiagram
    QueegProject --> ProjectData : data
    ProjectData --> Projects : projects[]
    Projects --> ProjectDescription
    Projects --> Client
    Projects --> Site
    Projects --> VisualChecks
    Projects --> DistributionBoard : distributionBoards[]
    Client --> Address
    Site --> Address
    DistributionBoard --> ProtectiveDevice
    DistributionBoard --> Spd
    DistributionBoard --> Circuit : circuits[]
    DistributionBoard --> Test : distributionBoardTests[]
    Circuit --> ProtectiveDevice
    Circuit --> Rcd
    Circuit --> Conductor
    Circuit --> Test : circuitTests[]
    Circuit --> TestPoint : testPoints[]
    TestPoint --> Test : testPointTests[]
    Test --> Result : results[]
    Result --> SubResult : subResults[]
    Result --> Parameter : parameters[]
```

Main records and fields:

| Record | Fields |
|---|---|
| `Projects` | `projectCode`, `projectName`, `projectId`, `inspectionTemplateReference`, `region`, `creationDate`, `lastUpdateTimestamp`, `lastUpdateMeasurementTimestamp`, `projectDescription`, `client`, `site`, `visualChecks`, `distributionBoards` |
| `ProjectDescription` | `projectDescriptionId`, `certificateType`, `status`, `orderNo` |
| `Client` / `Site` | `code`, `name`, `clientId` / `siteId`, `lastUpdateTimestamp`, `address` |
| `DistributionBoard` | `code`, `name`, `distributionBoardId`, `distributionBoardDescription` (`distributionNumber`, `suppliedFrom`, `systemType`, `nrOfPhases`, protective device, location tag), `spd` (`T1`, `T2`, `T3`), text notes, tests, `circuits` |
| `Circuit` | `code`, `name`, `circuitId`, `circuitDescription` (`circuitNumber`, location tag, `protectiveDevice`, `rcd`, `conductor`, `description`), text notes, tests, `testPoints` |
| `TestPoint` | `code`, `name`, `testPointId`, text notes, tests |
| `Test` | `function`, `templateColumnName`, `results` |
| `Result` | `toolSerialNumber`, `toolModelNumber`, `resultId`, `timestamp`, `name`, `value`, `unit`, `unitPrefix`, `limit`, `resultStatus`, `status`, `subResults`, `parameters` |

Protective device, RCD and conductor each come in two variants: `…Roe` ("rest of Europe",
IEC) and `…Uk` (BS 7671). Which one is used depends on the region of the project.

| Record | IEC variant (`…Roe`) | UK variant (`…Uk`) |
|---|---|---|
| Protective device | `typeRoe`, `nrOfPhases`, `currentRating` | `typeUk`, `ratedCurrent`, `bsEN`, `breakingCap`, `maxPermittedZs` |
| RCD | `typeRoe`, `nominalCurrent`, `nominalTripCurrent` | `bsEN`, `typeUk`, `rating`, `rcdIdeltaN` |
| Conductor | `typeRoe`, `numberOfWires`, `cpcMm2` | `typeUk`, `refMethod`, `numberOfPoints`, `liveMm2`, `cpcMm2` |

Values seen in real projects (region `International`): protective device `typeRoe` `LS B`,
`LS C`, `LS K`; RCD `typeRoe` `RCD/FI A`, `RCD/FI B`, `RDC-DD`; conductor `typeRoe` `NYM-J`,
`H07V-U`; `systemType` `TN-S`, `TN-C-S`; `nrOfPhases` of a board `3-phase 4-wires`,
`3-phase 3-wires`. Whether these are fixed lists on the tester or free text is not known yet.

A project created with firmware 1.3.1 writes some of these differently than the older
projects: RCD `typeRoe` `RCD-A` (older: `RCD/FI A`), `nominalCurrent` `40 A` and
`nominalTripCurrent` `30 mA` with units (older: `40`, `30`), and a board protective device
`typeRoe` of `Custom`. Clients should accept both spellings and parse numbers with an
optional unit.

### Labels vs. actual test classification

1. **`Circuit.circuitDescription.rcd.rcdRoe.typeRoe`** is a free string, used only as a
   label for reports. It does not define a test procedure. Values seen in real projects:
   `"RDC-DD"`, `"RCD/FI A"`, `"RCD/FI B"`.

2. **`Result.parameters[]`** of the tests `RCD Time`, `RCD Ramp` and `RCD Current` holds the
   classification the tester actually used for each single measurement:

   | Parameter | Values seen | Meaning |
   |---|---|---|
   | `RCD Type` | `AC`, `A`, `B`, `RDC-DD` | RCD characteristic tested |
   | `RCD Current` | e.g. `30 mA`, `6 mA` | Rated residual current of the test |
   | `RCD Polarity` | `0°`, `180°` | Positive or negative half-wave |
   | `RCD Current Multiplier` | `x0.5`, `x1`, `x5` (fixed `6mA` for `RDC-DD`) | Multiple of the rated current |

   Loop tests carry `Line Pair` (`L-N`, `L-PE`), `Zmax` (`Zmax OFF`), `Loop Resolution` and,
   new with firmware 1.3.1, `Wire Count` (seen: `EV OFF`), presumably a switch for a loop
   test mode for EV chargers.

   These values are set by the firmware. Observed on a 1674 FC with firmware 1.1.1: a circuit
   labelled **type B** automatically runs an additional full AC sub-test (x0.5/x1/x5, both
   polarities) during `RCD Time`, i.e. the backward compatibility check required by
   IEC 60364-6. `RDC-DD` (pulsed 6 mA DC, typical for EV chargers) runs as a separate, simpler
   test without the multiplier matrix.

   Whether further types such as `F` or `B+` occur is not known yet; measurement data only
   shows what was actually tested.

### EV chargers (wallboxes)

The tester has **no combined EV charger test**. A typical wallbox installation is protected by an
RCD type A plus a 6 mA DC fault current detection (RDC-DD, IEC 62955), either as a separate device
or built into the charger. The tester treats `RDC-DD` as a protection device type of its own, next
to `RCD/FI A`: one circuit (or test point) can only carry one of them. To test both, a circuit
has to be defined twice, once with RCD type A and once with RDC-DD 6 mA. Observed with firmware
1.1.1 and still the same in 1.3.1: the device offers RCD type A and RDC-DD only as separate
choices.

Recommendation for clients: model a wallbox as **one** logical test object. When writing the
project, create the two nodes (RCD type A and RDC-DD 6 mA) automatically, with names that link
them (e.g. `WB1 RCD A` and `WB1 RDC-DD`). When reading results back, merge both into one EV
charger test in the report.

### Test slots: `Test.function` and `Test.templateColumnName`

When writing a project, the client creates empty `Test` entries (`results: []`) for each
distribution board, circuit and test point. They define which measurements the tester offers
in form mode at that node and where it stores the results. `function` is the tester function,
`templateColumnName` the column of the report template.

Values of the British template (`region = "United_Kingdom"`,
`inspectionTemplateReference = "BS7671-2022"`), as sent by
[kylewismith/fluke-usb](https://github.com/kylewismith/fluke-usb):

| Level | `function` | `templateColumnName` |
|---|---|---|
| Distribution board | `Loop No Trip` | `Zdb` |
| Distribution board | `Checkmark` | `Correct Polarity`, `Phase sequence`, `Correct SPD` |
| Circuit | `Continuity` | `R1 (Line)`, `Rn (Neutral)`, `R2 (CPC)`, `(R1 + R2)`, `(R2)` |
| Circuit | `Insulation Resistance` | `Live - Live`, `Live - Earth` |
| Circuit | `Checkmark` | `Correct Polarity`, `Test button` |
| Circuit | `Loop No Trip` | `Zs` |
| Circuit | `RCD Time` | `Disconnection Time` |
| Circuit | `AFDD` | `AFDD test button` |
| both | `Other` | `Other` |

Values of the international template (`region = "International"`,
`inspectionTemplateReference = "IEC 60364-6"`), read from projects on a 1674 FC (firmware
1.3.1). Distribution boards and circuits use the same set, except that `Earth Resistance` only
appears on distribution boards and `AFDD` and `Voltage Drop` only on circuits:

| `function` | `templateColumnName` |
|---|---|
| `Voltage` | `Voltage` |
| `Continuity` | `Continuity` |
| `Insulation Resistance` | `Riso` |
| `Loop No Trip` | `Zi (NT)` |
| `Loop Trip` | `Zi (HC)` |
| `RCD Time` | `RCD-DeltaT` |
| `RCD Ramp` | `RCD (ramp)` |
| `Checkmark` | `Polarity (L-N)`, `RCD (test button)` |
| `Phase Rotation` | `Phase Sequence` |
| `Surge Protection Device` | `SPD` |
| `Earth Resistance` (board only) | `Re` |
| `AFDD` (circuit only) | `AFDD (test button)` |
| `Voltage Drop` (circuit only) | `DeltaV` |
| `Other` | `Other` |

`certificateType` values seen in these projects: `Intitial verification` (spelled like this by
the tester), `Periodic verification`, `Minor works`.

A project created on the tester with firmware 1.3.1 and the region set to Germany reads back
as `region = "Germany"` with `inspectionTemplateReference = "IEC 60364-6"` and **exactly the
same** `function` / `templateColumnName` set as above, on distribution boards, circuits and
test points alike. So for European countries only `region` changes; the template is the IEC
one. Further country names (other than `International`, `Germany` and `United_Kingdom`) have
not been read yet.

## Limits when writing

According to Fluke knowledge base article KA-04327 (firmware 1.1.1 and later), one project
holds at most:

| Level | Limit |
|---|---|
| Distribution boards | 5 |
| Circuits per distribution board | 50 |
| Test points per circuit | 20 |
| Nodes in total (boards + circuits) | 3000 |

A client should check this before `QWP` and split large installations into several projects.

Observed by an independent implementation, not confirmed here: `projectCode` should be
numeric (up to 9 digits); `projectName` is shortened to 30 characters, circuit and test point
names to 20. Firmware 1.3.1 accepts alphanumeric project codes such as `QWPTEST`.

TruTest itself only checks the per-level limits for protocol version 2; for later versions it
only checks the total of 3000 nodes, as does this repository.

## Firmware notes

- Firmware updates are SWUpdate containers (`Fluke-167x-<version>.swu`). The tester runs an
  embedded Linux and keeps its data in an SQLite database; the Avro data on the serial link
  is an export of it.
- Fluke release notes: firmware 1.1.1 changed how projects are stored, 1.2.0 may delete
  existing projects during the update, 1.3.0 improved the stability of sending projects to
  the tester.
- The Python implementation was verified with firmware 1.1.1 (protocol version 2) and with
  firmware 1.3.1 (protocol version 5); writing and deleting projects only with 1.3.1. The
  TypeScript implementation was verified with firmware 1.3.1 over USB (reading, writing,
  deleting, clock) and over Bluetooth Low Energy with Node.js / BlueZ (reading, clock).
  The embedded Avro schema of 1.3.1 is identical to [`schema/queeg_project.avsc`](schema/queeg_project.avsc) (same canonical form).

## Open points

- [x] Verify the read commands with firmware 1.3.x and note the protocol version.
- [x] Find the European values for `region`, `inspectionTemplateReference`, `certificateType`, `templateColumnName` (Germany checked).
- [ ] Collect valid values for `ProtectiveDeviceRoe.typeRoe`, `ConductorRoe.typeRoe`, `systemType`, `nrOfPhases`.
- [x] Test `QWP` with a throwaway project (firmware 1.3.1, including test points).
- [x] Test `QDP` (firmware 1.3.1).
- [x] Test writing a project that already contains measurement results (works, firmware 1.3.1).
- [ ] Record real sessions (anonymised) as fixtures in [`fixtures/`](fixtures/).
- [x] EV chargers: check whether firmware 1.3.x offers a combined RCD type A + RDC-DD test (it does not, 1.3.1).
- [ ] Find out what the loop test parameter `Wire Count` (`EV OFF`) of firmware 1.3.1 switches.
- [x] Bluetooth: check whether the 1674 FC offers a serial port profile at all (it does not).
- [x] Bluetooth: check whether the commands work over the Fluke Connect BLE characteristics (they do not).
- [x] Bluetooth: read the project list and projects over the BLE download service (works, firmware 1.3.1).
- [x] Bluetooth: read and set the clock over BLE (works, firmware 1.3.1).
