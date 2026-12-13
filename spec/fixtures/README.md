# Fixtures

Recorded data from real testers, shared by the Python and TypeScript test suites.

Planned layout:

| Path | Content |
|---|---|
| `<model>-<firmware>/id.txt` | Raw response to `ID` |
| `<model>-<firmware>/rlp.avro` | Raw payload of `RLP` |
| `<model>-<firmware>/qrp-<code>.avro` | Raw payload of `QRP <code>` |
| `<model>-<firmware>/session-*.jsonl` | Byte-level session transcripts (direction, timestamp, hex) for replay transports |

Before adding a capture, remove customer names, addresses and serial numbers. Raw captures
that are not anonymised yet belong in a local `captures/` folder, which git ignores.
