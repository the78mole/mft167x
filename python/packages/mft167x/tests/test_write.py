"""Tests for building projects and writing / deleting them (QWP / QDP)."""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Any, ClassVar

import pytest
from click.testing import CliRunner

from mft167x import cli as cli_module
from mft167x.project import MAX_NODES, WRITE_VERSION, build_project, encode_project, project_code_of
from mft167x.protocol import (
    Mft167xClient,
    ProjectExistsError,
    ProtocolError,
    decode_avro_container,
)
from mft167x.protocol import TesterMemoryFullError as MemoryFullError
from mft167x.transport import TransportError

LAYOUT = {
    "code": "K4711",
    "name": "Kitchen",
    "client": {"name": "Smith", "city": "Berlin", "postal_code": "10115"},
    "boards": [
        {
            "code": "V1",
            "name": "Main board",
            "system_type": "TT",
            "circuits": [
                {
                    "code": "C1",
                    "name": "Sockets",
                    "description": "Kitchen sockets",
                    "test_points": [{"code": "M1", "name": "Socket left"}, {"code": "M2"}],
                },
                {"code": "C2"},
            ],
        }
    ],
}


# --- build_project / encode_project -------------------------------------------------------------


def test_build_project_layout() -> None:
    record = build_project(LAYOUT, now=datetime(2026, 12, 14, 12, 0, 0))
    assert record["data"]["version"] == WRITE_VERSION
    project = record["data"]["projects"][0]
    assert project["projectCode"] == "K4711"
    assert project["projectName"] == "Kitchen"
    assert project["projectId"] == ""
    assert project["region"] == "Germany"
    assert project["creationDate"] % 1000 == 0
    assert project["client"]["name"] == "Smith"
    assert project["client"]["code"] == "Smith"
    assert project["client"]["address"]["postalCode"] == "10115"
    assert project["site"]["name"] == "Default"
    board = project["distributionBoards"][0]
    assert board["distributionBoardDescription"]["systemType"] == "TT"
    assert board["distributionBoardDescription"]["nrOfPhases"] == "3-phase 4-wires"
    assert board["distributionBoardTests"] == []
    c1, c2 = board["circuits"]
    assert c1["circuitDescription"]["description"] == "Kitchen sockets"
    assert [(p["code"], p["name"]) for p in c1["testPoints"]] == [("M1", "Socket left"), ("M2", "M2")]
    assert c1["testPoints"][0]["testPointTests"] == []
    assert c2["name"] == "C2"
    assert c2["testPoints"] == []


def test_encode_project_roundtrip() -> None:
    record = build_project(LAYOUT)
    assert decode_avro_container(encode_project(record)) == record


def test_encode_project_rejects_invalid_record() -> None:
    with pytest.raises(ValueError, match="schema"):
        encode_project({"data": {"version": "1"}})


@pytest.mark.parametrize(
    ("layout", "message"),
    [
        ({"name": "no code"}, "project needs a code"),
        ({"code": "X", "boards": [{"name": "no code"}]}, "Every distribution board needs a code"),
        ({"code": "X", "boards": [{"code": "V1"}, {"code": "V1"}]}, "Duplicate distribution board code"),
        (
            {"code": "X", "boards": [{"code": "V1", "circuits": [{"code": "C1"}, {"code": "C1"}]}]},
            "Duplicate circuit code",
        ),
        (
            {"code": "X", "boards": [{"code": "V1", "circuits": [{"code": "C1", "test_points": [{"code": ""}]}]}]},
            "Every test point needs a code",
        ),
    ],
)
def test_build_project_validation(layout: dict[str, Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        build_project(layout)


def test_same_codes_on_different_levels_are_allowed() -> None:
    layout = {
        "code": "X",
        "boards": [{"code": "V1", "circuits": [{"code": "C1"}]}, {"code": "V2", "circuits": [{"code": "C1"}]}],
    }
    assert len(build_project(layout)["data"]["projects"][0]["distributionBoards"]) == 2


def test_build_project_node_limit() -> None:
    layout = {"code": "X", "boards": [{"code": "V1", "circuits": [{"code": f"C{i}"} for i in range(MAX_NODES)]}]}
    with pytest.raises(ValueError, match="Too many"):
        build_project(layout)


def test_project_code_of() -> None:
    assert project_code_of(build_project(LAYOUT)) == "K4711"
    with pytest.raises(ValueError, match="Not a project record"):
        project_code_of({"data": {}})


# --- QWP / QDP on the client --------------------------------------------------------------------


class ScriptedTransport:
    """Fake transport answering single-byte ACKs from a script; records commands and raw data."""

    def __init__(self, acks: list[str | Exception]) -> None:
        self.acks = list(acks)
        self.commands: list[str] = []
        self.raw: list[bytes] = []

    def write_command(self, command: str) -> None:
        self.commands.append(command)

    def read_single_byte_ack(self, overall_timeout: float = 360.0) -> str:
        ack = self.acks.pop(0)
        if isinstance(ack, Exception):
            raise ack
        return ack

    def write_raw(self, data: bytes) -> None:
        self.raw.append(data)

    def close(self) -> None:
        pass


def test_write_project_sends_length_then_payload() -> None:
    transport = ScriptedTransport(["0", "0"])
    record = build_project(LAYOUT)
    Mft167xClient(transport=transport).write_project(record)
    payload = transport.raw[0]
    assert transport.commands == [f"QWP {len(payload)}"]
    assert decode_avro_container(payload) == record


def test_write_project_accepts_encoded_bytes() -> None:
    transport = ScriptedTransport(["0", "0"])
    Mft167xClient(transport=transport).write_project(b"abc")
    assert transport.commands == ["QWP 3"]
    assert transport.raw == [b"abc"]


@pytest.mark.parametrize(
    ("acks", "error"),
    [
        (["9"], ProjectExistsError),
        (["8"], MemoryFullError),
        (["X"], ProtocolError),
        (["0", "9"], ProjectExistsError),
        (["0", "8"], MemoryFullError),
        (["0", "5"], ProtocolError),
        ([TransportError("timeout")], ProtocolError),
        (["0", TransportError("timeout")], ProtocolError),
    ],
)
def test_write_project_errors(acks: list[str | Exception], error: type[Exception]) -> None:
    transport = ScriptedTransport(acks)
    with pytest.raises(error):
        Mft167xClient(transport=transport).write_project(b"abc")
    if acks[0] != "0":
        assert transport.raw == []


def test_delete_project() -> None:
    transport = ScriptedTransport(["0"])
    Mft167xClient(transport=transport).delete_project("K4711")
    assert transport.commands == ["QDP K4711"]


@pytest.mark.parametrize("ack", ["1", TransportError("timeout")])
def test_delete_project_errors(ack: str | Exception) -> None:
    with pytest.raises(ProtocolError):
        Mft167xClient(transport=ScriptedTransport([ack])).delete_project("K4711")


# --- CLI ----------------------------------------------------------------------------------------


class FakeWriteClient:
    """Stand-in for Mft167xClient with an in-memory project store."""

    codes: ClassVar[list[str]] = []
    written: ClassVar[list[bytes]] = []
    deleted: ClassVar[list[str]] = []

    def __init__(self, port: str, timeout: float = 10.0) -> None:
        pass

    def __enter__(self) -> FakeWriteClient:
        return self

    def __exit__(self, *exc_info: object) -> None:
        pass

    def read_project_list(self) -> dict[str, Any]:
        return {"data": {"projectList": [{"projectCode": c} for c in FakeWriteClient.codes]}}

    def write_project(self, payload: bytes) -> None:
        code = project_code_of(decode_avro_container(payload))
        if code in FakeWriteClient.codes:
            raise ProjectExistsError("exists")
        FakeWriteClient.codes.append(code)
        FakeWriteClient.written.append(payload)

    def delete_project(self, code: str) -> None:
        FakeWriteClient.codes.remove(code)
        FakeWriteClient.deleted.append(code)


@pytest.fixture(autouse=True)
def fake_write_client(monkeypatch: pytest.MonkeyPatch) -> None:
    FakeWriteClient.codes = ["Other"]
    FakeWriteClient.written = []
    FakeWriteClient.deleted = []
    monkeypatch.setattr(cli_module, "Mft167xClient", FakeWriteClient)
    monkeypatch.setattr(cli_module, "find_serial_port", lambda: "/dev/fake")


def run(*args: str, input_text: str | None = None) -> Any:
    return CliRunner().invoke(cli_module.cli, list(args), obj={}, input=input_text)


@pytest.fixture
def layout_file(tmp_path: Path) -> Path:
    path = tmp_path / "layout.json"
    path.write_text(json.dumps(LAYOUT))
    return path


def test_cli_write_project_from_layout(layout_file: Path) -> None:
    result = run("write-project", str(layout_file))
    assert result.exit_code == 0, result.output
    assert "Project 'K4711' written" in result.output
    assert FakeWriteClient.codes == ["Other", "K4711"]


def test_cli_write_project_from_full_record_and_avro(tmp_path: Path) -> None:
    record = build_project(LAYOUT)
    json_file = tmp_path / "full.json"
    json_file.write_text(json.dumps(record))
    assert run("write-project", str(json_file)).exit_code == 0
    FakeWriteClient.codes.remove("K4711")
    avro_file = tmp_path / "project.avro"
    avro_file.write_bytes(encode_project(record))
    result = run("write-project", str(avro_file))
    assert result.exit_code == 0, result.output
    assert FakeWriteClient.written[-1] == avro_file.read_bytes()


def test_cli_write_project_existing_needs_replace(layout_file: Path) -> None:
    FakeWriteClient.codes.append("K4711")
    result = run("write-project", str(layout_file))
    assert result.exit_code != 0
    assert "--replace" in result.output
    assert FakeWriteClient.written == []


def test_cli_write_project_replace_asks_and_rewrites(layout_file: Path) -> None:
    FakeWriteClient.codes.append("K4711")
    aborted = run("write-project", str(layout_file), "--replace", input_text="n\n")
    assert aborted.exit_code != 0
    assert FakeWriteClient.deleted == []
    result = run("write-project", str(layout_file), "--replace", input_text="y\n")
    assert result.exit_code == 0, result.output
    assert FakeWriteClient.deleted == ["K4711"]
    assert FakeWriteClient.codes == ["Other", "K4711"]


def test_cli_write_project_invalid_file(tmp_path: Path) -> None:
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"name": "no code"}))
    result = run("write-project", str(bad))
    assert result.exit_code != 0
    assert "project needs a code" in result.output


def test_cli_delete_project() -> None:
    assert run("delete-project", "Other", input_text="n\n").exit_code != 0
    assert FakeWriteClient.deleted == []
    result = run("delete-project", "Other", "--yes")
    assert result.exit_code == 0, result.output
    assert FakeWriteClient.deleted == ["Other"]


def test_cli_delete_unknown_project() -> None:
    result = run("delete-project", "Missing", "--yes")
    assert result.exit_code != 0
    assert "not found" in result.output


@pytest.mark.parametrize("command", [["write-project", "layout"], ["delete-project", "Other", "--yes"]])
def test_cli_write_and_delete_need_usb(command: list[str], layout_file: Path) -> None:
    args = [str(layout_file) if a == "layout" else a for a in command]
    result = run("--ble", *args)
    assert result.exit_code != 0
    assert "only possible over USB" in result.output


def test_packaged_schema_matches_spec() -> None:
    spec = Path(__file__).resolve().parents[4] / "spec" / "schema" / "queeg_project.avsc"
    if not spec.exists():
        pytest.skip("spec directory not available (e.g. installed from sdist)")
    packaged = Path(cli_module.__file__).parent / "schemas" / "queeg_project.avsc"
    assert json.loads(packaged.read_text()) == json.loads(spec.read_text())
