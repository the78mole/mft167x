"""Generate the synthetic fixtures in this folder (no data from real testers).

Run from the repository root:

    cd python && uv run python ../spec/fixtures/synthetic/generate.py

The containers are written with fastavro, so the TypeScript test suite can check its own
Avro decoder against an independent implementation.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import fastavro

from mft167x.project import build_project, encode_project

HERE = Path(__file__).parent
FIXED_SYNC = bytes(range(16))

# Same layout as used by the TypeScript tests.
LAYOUT = {
    "code": "K4711",
    "name": "Küche Müller",
    "client": {"name": "Smith", "street": "Main Street 1", "postal_code": "10115", "city": "Berlin"},
    "site": {"name": "Workshop"},
    "boards": [
        {
            "code": "V1",
            "name": "Main board",
            "circuits": [
                {"code": "C1", "name": "Sockets", "test_points": [{"code": "M1", "name": "Socket left"}]},
                {"code": "C2", "name": "Wallbox", "description": "EV charger"},
            ],
        }
    ],
}
NOW = datetime(2026, 12, 14, 3, 0, 0, tzinfo=timezone.utc)

# Project list schema as sent by the tester (firmware 1.3.1) for RLP.
PROJECT_LIST_SCHEMA = {
    "type": "record",
    "name": "Queeg.QueegListOfProjectsModel",
    "fields": [
        {
            "name": "data",
            "type": {
                "type": "record",
                "name": "Queeg.ListOfProjectsData",
                "fields": [
                    {"name": "version", "type": "string"},
                    {
                        "name": "projectList",
                        "type": {
                            "type": "array",
                            "items": {
                                "type": "record",
                                "name": "Queeg.Projectslist",
                                "fields": [
                                    {"name": "projectCode", "type": "string"},
                                    {"name": "projectName", "type": "string"},
                                    {"name": "projectId", "type": "string"},
                                    {"name": "creationDate", "type": "long"},
                                    {"name": "lastUpdateTimestamp", "type": "long"},
                                    {"name": "lastUpdateMeasurementTimestamp", "type": "long"},
                                    {"name": "inspectionTemplateReference", "type": "string"},
                                    {"name": "region", "type": "string"},
                                    {
                                        "name": "projectDescription",
                                        "type": {
                                            "type": "record",
                                            "name": "Queeg.Projectdescription",
                                            "fields": [{"name": "status", "type": "string"}],
                                        },
                                    },
                                    {
                                        "name": "client",
                                        "type": {
                                            "type": "record",
                                            "name": "Queeg.ClientInformation",
                                            "fields": [
                                                {"name": "code", "type": "string"},
                                                {"name": "name", "type": "string"},
                                                {"name": "clientId", "type": "string"},
                                            ],
                                        },
                                    },
                                    {
                                        "name": "site",
                                        "type": {
                                            "type": "record",
                                            "name": "Queeg.SiteInformation",
                                            "fields": [
                                                {"name": "code", "type": "string"},
                                                {"name": "name", "type": "string"},
                                                {"name": "siteId", "type": "string"},
                                            ],
                                        },
                                    },
                                ],
                            },
                        },
                    },
                ],
            },
        }
    ],
}

PROJECT_LIST = {
    "data": {
        "version": "FLUKE1674FC,1.3.1,5,1,0,12345678",
        "projectList": [
            {
                "projectCode": code,
                "projectName": name,
                "projectId": str(i + 1),
                "creationDate": 1_765_000_000_000 + i,
                "lastUpdateTimestamp": 1_765_000_100_000 + i,
                "lastUpdateMeasurementTimestamp": 0,
                "inspectionTemplateReference": "IEC 60364-6",
                "region": "Germany",
                "projectDescription": {"status": "Open"},
                "client": {"code": "Default", "name": "Default", "clientId": "1"},
                "site": {"code": "Default", "name": "Default", "siteId": "1"},
            }
            for i, (code, name) in enumerate([("00000001", "Demo house"), ("K4711", "Küche Müller")])
        ],
    }
}

# Exercises Avro features the tester does not use (yet): unions, enums, maps, fixed, floats, bytes.
TYPES_SCHEMA = {
    "type": "record",
    "name": "Sample",
    "namespace": "test",
    "fields": [
        {"name": "id", "type": "long"},
        {"name": "small", "type": "int"},
        {"name": "ratio", "type": "double"},
        {"name": "approx", "type": "float"},
        {"name": "flag", "type": "boolean"},
        {"name": "label", "type": ["null", "string"]},
        {"name": "kind", "type": {"type": "enum", "name": "Kind", "symbols": ["A", "B", "RDC_DD"]}},
        {"name": "tags", "type": {"type": "map", "values": "string"}},
        {"name": "raw", "type": "bytes"},
        {"name": "mac", "type": {"type": "fixed", "name": "Mac", "size": 6}},
        {"name": "other", "type": ["null", "Kind"]},
        {"name": "children", "type": {"type": "array", "items": "Sample"}},
    ],
}


def sample(i: int, children: list | None = None) -> dict:
    return {
        "id": -(2**40) + i if i % 2 else 2**52 + i,
        "small": -i,
        "ratio": i / 3,
        "approx": 1.5,
        "flag": i % 2 == 0,
        "label": None if i % 3 == 0 else f"Größe {i}",
        "kind": ["A", "B", "RDC_DD"][i % 3],
        "tags": {} if i % 2 else {"a": "1", "ü": "2"},
        "raw": bytes([i, 0, 255]),
        "mac": bytes([0, 0x16, 0xA4, 0, 0, i]),
        "other": None if i % 2 else "B",
        "children": children or [],
    }


def main() -> None:
    project = build_project(LAYOUT, now=NOW)
    (HERE / "project-skeleton.avro").write_bytes(encode_project(project))
    (HERE / "project-skeleton.json").write_text(json.dumps(project, indent=2, ensure_ascii=False) + "\n")
    (HERE / "project-layout.json").write_text(json.dumps(LAYOUT, indent=2, ensure_ascii=False) + "\n")

    with (HERE / "project-list.avro").open("wb") as f:
        fastavro.writer(
            f, fastavro.parse_schema(PROJECT_LIST_SCHEMA), [PROJECT_LIST], codec="deflate", sync_marker=FIXED_SYNC
        )
    (HERE / "project-list.json").write_text(json.dumps(PROJECT_LIST, indent=2, ensure_ascii=False) + "\n")

    records = [sample(i, [sample(i + 10)] if i == 2 else None) for i in range(7)]
    for codec in ("null", "deflate"):
        with (HERE / f"types-{codec}.avro").open("wb") as f:
            # small sync_interval: several blocks per file
            fastavro.writer(
                f, fastavro.parse_schema(TYPES_SCHEMA), records, codec=codec, sync_interval=64, sync_marker=FIXED_SYNC
            )

    def to_json(value):  # bytes as lists of numbers
        if isinstance(value, bytes):
            return list(value)
        if isinstance(value, dict):
            return {k: to_json(v) for k, v in value.items()}
        if isinstance(value, list):
            return [to_json(v) for v in value]
        return value

    (HERE / "types.json").write_text(json.dumps(to_json(records), indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
