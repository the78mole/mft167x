"""Build and encode projects for writing them to the tester (``QWP``).

A project sent to the tester is a skeleton: project, client, site, distribution
boards, circuits and test points. All IDs stay empty and no tests are sent; the
tester assigns the IDs and adds its standard set of test slots to every board,
circuit and test point. See ``spec/protocol.md`` (section "Writing projects").

:func:`build_project` turns a compact layout into the full record::

    {
        "code": "K4711",
        "name": "Kitchen refurbishment",
        "boards": [
            {
                "code": "V1",
                "name": "Main board",
                "circuits": [
                    {
                        "code": "C1",
                        "name": "Sockets kitchen",
                        "test_points": [{"code": "M1", "name": "Socket left"}],
                    }
                ],
            }
        ],
    }
"""

from __future__ import annotations

import io
import json
from datetime import datetime
from functools import cache
from importlib import resources
from typing import Any

import fastavro

from mft167x.protocol import to_tester_seconds

# The tester (and TruTest) reject projects with more distribution boards plus
# circuits than this (protocol version 3 and later).
MAX_NODES = 3000

# Version string TruTest puts into projects it writes; the tester replaces it
# with its own ID line.
WRITE_VERSION = "1.0.0"

DEFAULT_REGION = "Germany"
DEFAULT_TEMPLATE = "IEC 60364-6"
# Spelling as used by the tester firmware.
DEFAULT_CERTIFICATE_TYPE = "Intitial verification"
DEFAULT_STATUS = "Open"
DEFAULT_SYSTEM_TYPE = "TN-C-S"
DEFAULT_PHASES = "3-phase 4-wires"
DEFAULT_PARTY = "Default"

_ADDRESS_FIELDS = {
    "street": "street",
    "city": "city",
    "postal_code": "postalCode",
    "country": "country",
    "gps": "gpsData",
    "contact": "contactPerson",
    "email": "email",
    "phone": "phone",
    "fax": "fax",
}


@cache
def project_schema() -> Any:
    """Return the parsed Avro schema of a single project (``Queeg.QueegProject``).

    Taken from the tester itself (firmware 1.3.1, protocol version 5), which
    includes the ``region`` field.
    """
    text = resources.files("mft167x").joinpath("schemas/queeg_project.avsc").read_text(encoding="utf-8")
    return fastavro.parse_schema(json.loads(text))


def encode_project(project: dict[str, Any]) -> bytes:
    """Encode a full project record as a deflate Avro container, as ``QWP`` expects it."""
    buf = io.BytesIO()
    try:
        fastavro.writer(buf, project_schema(), [project], codec="deflate")
    except (ValueError, TypeError, KeyError) as exc:
        raise ValueError(f"The project does not match the tester's project schema: {exc}") from exc
    return buf.getvalue()


def _text(value: Any) -> str:
    return "" if value is None else str(value)


def _address(data: dict[str, Any] | None) -> dict[str, str]:
    data = data or {}
    address = {"addressId": ""}
    address.update({avro: _text(data.get(key)) for key, avro in _ADDRESS_FIELDS.items()})
    return address


def _party(data: dict[str, Any] | None, id_field: str) -> dict[str, Any]:
    data = data or {}
    name = _text(data.get("name")) or DEFAULT_PARTY
    return {
        "code": _text(data.get("code")) or name,
        "name": name,
        id_field: "",
        "lastUpdateTimestamp": 0,
        "address": _address(data),
    }


def _protective_device() -> dict[str, Any]:
    return {
        "protectiveDeviceRoe": {"typeRoe": "", "nrOfPhases": "", "currentRating": ""},
        "protectiveDeviceUk": {"typeUk": "", "ratedCurrent": "", "bsEN": "", "breakingCap": "", "maxPermittedZs": ""},
    }


def _location(name: Any = None, description: Any = None) -> dict[str, str]:
    return {"locationTagName": _text(name), "locationTagDescription": _text(description)}


def _code_and_name(item: dict[str, Any], kind: str, seen: set[str]) -> tuple[str, str]:
    code = _text(item.get("code")).strip()
    if not code:
        raise ValueError(f"Every {kind} needs a code.")
    if code in seen:
        raise ValueError(f"Duplicate {kind} code {code!r}.")
    seen.add(code)
    return code, _text(item.get("name")) or code


def _test_point(item: dict[str, Any], seen: set[str], now_ms: int) -> dict[str, Any]:
    code, name = _code_and_name(item, "test point", seen)
    return {
        "code": code,
        "name": name,
        "testPointId": "",
        "lastUpdateTimestamp": now_ms,
        "testPointTextNotes": [],
        "testPointTests": [],
    }


def _circuit(item: dict[str, Any], seen: set[str], now_ms: int) -> dict[str, Any]:
    code, name = _code_and_name(item, "circuit", seen)
    point_codes: set[str] = set()
    return {
        "code": code,
        "name": name,
        "circuitId": "",
        "lastUpdateTimestamp": now_ms,
        "circuitDescription": {
            "circuitNumber": _text(item.get("number")),
            "locationTagCircuit": _location(item.get("location"), item.get("location_description")),
            "protectiveDevice": _protective_device(),
            "rcd": {
                "rcdRoe": {"typeRoe": "", "nominalCurrent": "", "nominalTripCurrent": ""},
                "rcdUk": {"bsEN": "", "typeUk": "", "rating": "", "rcdIdeltaN": ""},
            },
            "conductor": {
                "conductorRoe": {"typeRoe": "", "numberOfWires": "", "cpcMm2": ""},
                "conductorUk": {"typeUk": "", "refMethod": "", "numberOfPoints": "", "liveMm2": "", "cpcMm2": ""},
            },
            "description": _text(item.get("description")),
        },
        "circuitTextNotes": [],
        "circuitTests": [],
        "testPoints": [_test_point(p, point_codes, now_ms) for p in item.get("test_points", [])],
    }


def _board(item: dict[str, Any], seen: set[str], now_ms: int) -> dict[str, Any]:
    code, name = _code_and_name(item, "distribution board", seen)
    circuit_codes: set[str] = set()
    return {
        "code": code,
        "name": name,
        "distributionBoardId": "",
        "lastUpdateTimestamp": now_ms,
        "distributionBoardDescription": {
            "distributionNumber": _text(item.get("number")),
            "suppliedFrom": _text(item.get("supplied_from")),
            "systemType": _text(item.get("system_type")) or DEFAULT_SYSTEM_TYPE,
            "nrOfPhases": _text(item.get("phases")) or DEFAULT_PHASES,
            "distributionBoardProtectiveDevice": _protective_device(),
            "locationTagDistributionBoard": _location(item.get("location"), item.get("location_description")),
        },
        "spd": {"T1": False, "T2": False, "T3": False},
        "distributionBoardTextNotes": [],
        "distributionBoardTests": [],
        "circuits": [_circuit(c, circuit_codes, now_ms) for c in item.get("circuits", [])],
    }


def build_project(layout: dict[str, Any], *, now: datetime | None = None) -> dict[str, Any]:
    """Build a full project record (``{"data": {...}}``) from a compact layout.

    Recognised keys - project: ``code`` (required), ``name``, ``region``,
    ``template``, ``certificate_type``, ``status``, ``order_no``, ``client``,
    ``site`` (each with ``name``, ``code`` and address fields such as
    ``street``, ``city``, ``postal_code``), ``boards``. Board: ``code``,
    ``name``, ``number``, ``supplied_from``, ``system_type``, ``phases``,
    ``location``, ``circuits``. Circuit: ``code``, ``name``, ``number``,
    ``description``, ``location``, ``test_points``. Test point: ``code``,
    ``name``. Codes must be unique within their level.

    Timestamps use the tester convention (local wall-clock time as Unix time).
    """
    code = _text(layout.get("code")).strip()
    if not code:
        raise ValueError("The project needs a code.")
    now_ms = to_tester_seconds(now) * 1000
    board_codes: set[str] = set()
    boards = [_board(b, board_codes, now_ms) for b in layout.get("boards", [])]
    nodes = len(boards) + sum(len(b["circuits"]) for b in boards)
    if nodes > MAX_NODES:
        raise ValueError(
            f"Too many distribution boards and circuits ({nodes}); the tester accepts at most {MAX_NODES}."
        )
    project = {
        "projectCode": code,
        "projectName": _text(layout.get("name")) or code,
        "projectId": "",
        "inspectionTemplateReference": _text(layout.get("template")) or DEFAULT_TEMPLATE,
        "region": _text(layout.get("region")) or DEFAULT_REGION,
        "creationDate": now_ms,
        "lastUpdateTimestamp": now_ms,
        "lastUpdateMeasurementTimestamp": 0,
        "projectDescription": {
            "projectDescriptionId": "",
            "certificateType": _text(layout.get("certificate_type")) or DEFAULT_CERTIFICATE_TYPE,
            "status": _text(layout.get("status")) or DEFAULT_STATUS,
            "orderNo": _text(layout.get("order_no")),
        },
        "client": _party(layout.get("client"), "clientId"),
        "site": _party(layout.get("site"), "siteId"),
        "visualChecks": {"lastUpdateTimestamp": 0, "predefined": [], "custom": []},
        "distributionBoards": boards,
    }
    return {"data": {"version": WRITE_VERSION, "projects": [project]}}


def project_code_of(project: dict[str, Any]) -> str:
    """Return the project code of a full project record."""
    try:
        return str(project["data"]["projects"][0]["projectCode"])
    except (KeyError, IndexError, TypeError) as exc:
        raise ValueError("Not a project record: expected data.projects[0].projectCode.") from exc
