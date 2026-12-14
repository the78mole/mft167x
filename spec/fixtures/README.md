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

## Synthetic fixtures

[`synthetic/`](synthetic/) holds data that does not come from a tester: a project skeleton built
by the Python package, a project list in the tester's list schema with made-up values, and
containers that exercise Avro features the tester does not use (unions, enums, maps, fixed,
several blocks). They are written with fastavro by [`synthetic/generate.py`](synthetic/generate.py),
so the TypeScript tests check their own Avro implementation against an independent one:

```bash
cd python && uv run python ../spec/fixtures/synthetic/generate.py
```
