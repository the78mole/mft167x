"""Tests for the CLI commands with a fake client (no hardware access)."""

from __future__ import annotations

import json
from datetime import datetime
from typing import Any, ClassVar

import pytest
from click.testing import CliRunner

import mft167x.cli as cli_module
from mft167x.protocol import DeviceInfo, ProtocolError
from mft167x.transport import TransportError

PROJECT = {
    "data": {
        "version": "1",
        "projects": [
            {
                "projectCode": "00000004",
                "projectName": "Demo",
                "projectDescription": {"status": "Open", "certificateType": "Installation", "orderNo": "A-1"},
                "client": {"name": "Client"},
                "site": {"name": "Site"},
                "distributionBoards": [
                    {
                        "code": "1",
                        "name": "DB1",
                        "distributionBoardDescription": {"systemType": "TN-S", "nrOfPhases": "3"},
                        "distributionBoardTests": [],
                        "circuits": [
                            {
                                "code": "1",
                                "name": "Sockets",
                                "circuitDescription": {"description": "Workshop"},
                                "circuitTests": [
                                    {
                                        "function": "RCD Time",
                                        "results": [
                                            {
                                                "name": "t trip",
                                                "value": "28.4",
                                                "unit": "s",
                                                "unitPrefix": "m",
                                                "parameters": [{"name": "RCD Type", "value": "A"}],
                                                "subResults": [{"name": "U fault", "value": "1", "unit": "V"}],
                                            }
                                        ],
                                    },
                                    {"function": "Continuity", "results": []},
                                ],
                                "testPoints": [{"code": "1", "name": "Socket 1", "testPointTests": []}],
                            }
                        ],
                    }
                ],
            }
        ],
    }
}

PROJECT_LIST = {
    "data": {
        "version": "1",
        "projectList": [{"projectCode": "00000004", "projectName": "Demo", "client": {"name": "C"}, "site": {}}],
    }
}


class FakeClient:
    """Stand-in for Mft167xClient; ``fail`` makes every call raise."""

    fail: Exception | None = None
    time_written = False

    def __init__(self, port: str, timeout: float = 10.0) -> None:
        self.port = port

    def __enter__(self) -> FakeClient:
        return self

    def __exit__(self, *exc_info: object) -> None:
        pass

    def _check(self) -> None:
        if FakeClient.fail is not None:
            raise FakeClient.fail

    def identify(self) -> DeviceInfo:
        self._check()
        return DeviceInfo("FLUKE1674FC", "1.1.1", 2, "7654321", ("1", "1234567"), "raw")

    def read_time(self) -> datetime:
        self._check()
        return datetime(2026, 12, 13, 22, 0, 0)

    def write_time(self) -> None:
        self._check()
        FakeClient.time_written = True

    def read_project(self, code: str) -> dict[str, Any]:
        self._check()
        return PROJECT if code == "00000004" else {"data": {"projects": []}}

    def read_project_list(self) -> dict[str, Any]:
        self._check()
        return PROJECT_LIST


@pytest.fixture(autouse=True)
def fake_client(monkeypatch: pytest.MonkeyPatch) -> None:
    FakeClient.fail = None
    FakeClient.time_written = False
    monkeypatch.setattr(cli_module, "Mft167xClient", FakeClient)
    monkeypatch.setattr(cli_module, "find_serial_port", lambda: "/dev/fake")


def run(*args: str, input_text: str | None = None) -> Any:
    return CliRunner().invoke(cli_module.cli, list(args), obj={}, input=input_text)


def test_identify_prints_device_info() -> None:
    result = run("identify")
    assert result.exit_code == 0
    assert "FLUKE1674FC" in result.output
    assert "7654321" in result.output
    assert "/dev/fake" in result.output


def test_explicit_port_is_used() -> None:
    result = run("--port", "/dev/ttyACM9", "identify")
    assert "/dev/ttyACM9" in result.output


def test_port_autodetect_failure_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    def no_port() -> str:
        raise TransportError("No device")

    monkeypatch.setattr(cli_module, "find_serial_port", no_port)
    result = run("identify")
    assert result.exit_code != 0
    assert "No device" in result.output


@pytest.mark.parametrize("command", [["identify"], ["get-time"], ["set-time", "--yes"], ["list-projects"]])
def test_errors_become_click_exceptions(command: list[str]) -> None:
    FakeClient.fail = ProtocolError("boom")
    result = run(*command)
    assert result.exit_code == 1
    assert "boom" in result.output


def test_read_project_error_is_reported() -> None:
    FakeClient.fail = TransportError("port closed")
    result = run("read-project", "1")
    assert result.exit_code == 1
    assert "port closed" in result.output


def test_get_time() -> None:
    result = run("get-time")
    assert "2026-12-13 22:00:00" in result.output


def test_set_time_asks_for_confirmation() -> None:
    result = run("set-time", input_text="n\n")
    assert result.exit_code != 0
    assert not FakeClient.time_written

    result = run("set-time", input_text="y\n")
    assert result.exit_code == 0
    assert FakeClient.time_written


def test_read_project_tree() -> None:
    result = run("read-project", "00000004")
    assert result.exit_code == 0
    assert "Project 00000004: Demo" in result.output
    assert "Circuit 1: Sockets" in result.output
    assert "t trip: 28.4ms" in result.output
    assert "[RCD Type=A]" in result.output
    assert "- U fault: 1V" in result.output
    assert "Test point 1: Socket 1" in result.output


def test_read_project_json() -> None:
    result = run("read-project", "00000004", "--json")
    assert json.loads(result.output) == PROJECT


def test_read_project_not_found() -> None:
    result = run("read-project", "999")
    assert "not found" in result.output


def test_list_projects_table_and_json() -> None:
    result = run("list-projects")
    assert "00000004" in result.output
    assert "1 project(s)" in result.output

    result = run("list-projects", "--json")
    assert json.loads(result.output) == PROJECT_LIST


def test_list_projects_empty(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(FakeClient, "read_project_list", lambda self: {"data": {"projectList": []}})
    result = run("list-projects")
    assert "No projects" in result.output


class FakeBleClient(FakeClient):
    """Stand-in for Mft167xBleClient; remembers the address it was opened with."""

    opened_with: ClassVar[list[str | None]] = []

    def __init__(self, address: str | None = None, timeout: float = 10.0) -> None:
        FakeBleClient.opened_with.append(address)


@pytest.fixture()
def fake_ble(monkeypatch: pytest.MonkeyPatch) -> None:
    FakeBleClient.opened_with = []
    monkeypatch.setattr(cli_module, "Mft167xBleClient", FakeBleClient)


@pytest.mark.usefixtures("fake_ble")
def test_ble_identify_and_address() -> None:
    result = run("--ble", "identify")
    assert result.exit_code == 0
    assert "Bluetooth" in result.output
    assert FakeBleClient.opened_with == [None]

    result = run("--address", "00:11:22:33:44:55", "list-projects")
    assert result.exit_code == 0
    assert "Demo" in result.output
    assert FakeBleClient.opened_with == [None, "00:11:22:33:44:55"]


@pytest.mark.usefixtures("fake_ble")
def test_ble_and_port_are_exclusive() -> None:
    result = run("--ble", "--port", "/dev/ttyACM0", "identify")
    assert result.exit_code != 0
    assert "--port" in result.output


@pytest.mark.usefixtures("fake_ble")
def test_clock_over_ble() -> None:
    result = run("--ble", "get-time")
    assert result.exit_code == 0
    assert "2026-12-13 22:00:00" in result.output

    result = run("--ble", "set-time", "--yes")
    assert result.exit_code == 0
    assert FakeClient.time_written
    assert FakeBleClient.opened_with == [None, None]
