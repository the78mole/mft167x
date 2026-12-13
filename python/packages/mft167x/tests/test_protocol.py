"""Tests for Avro decoding and parsing of the ID response."""

from __future__ import annotations

import io
from datetime import datetime, timezone

import fastavro
import pytest

from mft167x.protocol import Mft167xClient, ProtocolError, decode_avro_container

LIST_SCHEMA = {
    "name": "AvroListOfProjectsModel",
    "namespace": "Queeg",
    "type": "record",
    "fields": [
        {
            "name": "data",
            "type": {
                "name": "ListOfProjectsData",
                "namespace": "Queeg",
                "type": "record",
                "fields": [
                    {"name": "version", "type": "string"},
                    {
                        "name": "projectList",
                        "type": {
                            "type": "array",
                            "items": {
                                "name": "Projectslist",
                                "namespace": "Queeg",
                                "type": "record",
                                "fields": [
                                    {"name": "projectCode", "type": "string"},
                                    {"name": "projectName", "type": "string"},
                                ],
                            },
                        },
                    },
                ],
            },
        }
    ],
}


def _make_container(record: dict) -> bytes:
    buf = io.BytesIO()
    fastavro.writer(buf, LIST_SCHEMA, [record], codec="deflate")
    return buf.getvalue()


def test_decode_avro_container_roundtrip() -> None:
    record = {
        "data": {
            "version": "1",
            "projectList": [{"projectCode": "AB12", "projectName": "Test project"}],
        }
    }
    payload = _make_container(record)
    decoded = decode_avro_container(payload)
    assert decoded == record


def test_decode_avro_container_empty_payload_raises() -> None:
    with pytest.raises(Exception):  # noqa: B017 - fastavro raises different errors depending on its version
        decode_avro_container(b"")


def test_decode_avro_container_multiple_records_raises() -> None:
    buf = io.BytesIO()
    records = [
        {"data": {"version": "1", "projectList": []}},
        {"data": {"version": "1", "projectList": []}},
    ]
    fastavro.writer(buf, LIST_SCHEMA, records, codec="deflate")
    with pytest.raises(ProtocolError, match="exactly one"):
        decode_avro_container(buf.getvalue())


class FakeTransport:
    """In-memory stand-in for InstrumentTransport to test Mft167xClient without hardware."""

    def __init__(self, text_response: str = "", ack_size_payload: tuple[str, bytes] | None = None) -> None:
        self.commands: list[str] = []
        self._text_response = text_response
        self._ack_size_payload = ack_size_payload

    def write_command(self, command: str) -> None:
        self.commands.append(command)

    def read_text_response(self, *args: object, **kwargs: object) -> str:
        return self._text_response

    def read_ack_size_payload(self, *args: object, **kwargs: object) -> tuple[str, bytes]:
        assert self._ack_size_payload is not None
        return self._ack_size_payload

    def close(self) -> None:
        pass


def _client_with_fake(transport: FakeTransport) -> Mft167xClient:
    return Mft167xClient(transport=transport)


def test_identify_parses_name_version_serial_and_extra_fields() -> None:
    # Shape of a real 1674 FC response (firmware 1.1.1, protocol version 2), serial numbers replaced.
    transport = FakeTransport(text_response="0\rFLUKE1674FC,1.1.1,2,1,1234567,7654321\r")
    client = _client_with_fake(transport)

    info = client.identify()

    assert info.name == "FLUKE1674FC"
    assert info.version == "1.1.1"
    assert info.protocol_version == 2
    assert info.serial_number == "7654321"
    assert info.extra_fields == ("1", "1234567")
    assert transport.commands == ["ID"]


def test_identify_rejects_unknown_instrument() -> None:
    transport = FakeTransport(text_response="0\rFLUKE0000,1.0.0,1\r")
    client = _client_with_fake(transport)

    with pytest.raises(ProtocolError, match="unsupported"):
        client.identify()


def test_identify_raises_on_empty_response() -> None:
    transport = FakeTransport(text_response="")
    client = _client_with_fake(transport)

    with pytest.raises(ProtocolError, match="No response"):
        client.identify()


def test_read_time_parses_unix_seconds() -> None:
    transport = FakeTransport(text_response="0\r1700000000\r")
    client = _client_with_fake(transport)

    result = client.read_time()

    assert result == datetime.fromtimestamp(1700000000, tz=timezone.utc).replace(tzinfo=None)
    assert transport.commands == ["XG"]


def test_read_time_raises_on_unexpected_response() -> None:
    transport = FakeTransport(text_response="ERROR")
    client = _client_with_fake(transport)

    with pytest.raises(ProtocolError, match="XG response"):
        client.read_time()


def test_write_time_encodes_utc_plus_local_offset() -> None:
    transport = FakeTransport(text_response="0\r")
    client = _client_with_fake(transport)
    when = datetime(2024, 1, 1, 12, 0, 0, tzinfo=timezone.utc)

    client.write_time(when)

    assert len(transport.commands) == 1
    command, _, value = transport.commands[0].partition(" ")
    assert command == "XS"
    sent_seconds = int(value)
    utc_seconds = int(when.timestamp())
    offset_seconds = sent_seconds - utc_seconds
    # Must be a plausible UTC offset (-12 h to +14 h), whatever the time zone
    # of the machine running the test.
    assert -12 * 3600 <= offset_seconds <= 14 * 3600


def test_write_time_raises_on_error_ack() -> None:
    transport = FakeTransport(text_response="ERROR")
    client = _client_with_fake(transport)

    with pytest.raises(ProtocolError, match="XS response"):
        client.write_time(datetime.now(timezone.utc))


PROJECT_SCHEMA = {
    "name": "QueegProject",
    "namespace": "Queeg",
    "type": "record",
    "fields": [
        {
            "name": "data",
            "type": {
                "name": "ProjectData",
                "namespace": "Queeg",
                "type": "record",
                "fields": [
                    {"name": "version", "type": "string"},
                    {
                        "name": "projects",
                        "type": {
                            "type": "array",
                            "items": {
                                "name": "Projects",
                                "namespace": "Queeg",
                                "type": "record",
                                "fields": [
                                    {"name": "projectCode", "type": "string"},
                                    {"name": "projectName", "type": "string"},
                                ],
                            },
                        },
                    },
                ],
            },
        }
    ],
}


def test_read_project_sends_qrp_and_decodes_payload() -> None:
    record = {"data": {"version": "1", "projects": [{"projectCode": "00000004", "projectName": "Demo"}]}}
    buf = io.BytesIO()
    fastavro.writer(buf, PROJECT_SCHEMA, [record], codec="deflate")

    transport = FakeTransport(ack_size_payload=("0", buf.getvalue()))
    client = _client_with_fake(transport)

    result = client.read_project("00000004")

    assert result == record
    assert transport.commands == ["QRP 00000004"]


def test_read_project_raises_on_unexpected_ack() -> None:
    transport = FakeTransport(ack_size_payload=("1", b""))
    client = _client_with_fake(transport)

    with pytest.raises(ProtocolError, match="QRP"):
        client.read_project("00000004")


def test_client_requires_port_or_transport() -> None:
    with pytest.raises(ValueError):
        Mft167xClient()


def test_read_project_list_decodes_payload() -> None:
    record = {"data": {"version": "1", "projectList": [{"projectCode": "1", "projectName": "A"}]}}
    transport = FakeTransport(ack_size_payload=("0", _make_container(record)))
    client = _client_with_fake(transport)

    assert client.read_project_list() == record
    assert transport.commands == ["RLP"]


def test_read_project_list_raises_on_unexpected_ack() -> None:
    transport = FakeTransport(ack_size_payload=("9", b""))
    with pytest.raises(ProtocolError, match="RLP"):
        _client_with_fake(transport).read_project_list()


def test_identify_rejects_bad_ack() -> None:
    transport = FakeTransport(text_response="1\r")
    with pytest.raises(ProtocolError, match="Unexpected ID response"):
        _client_with_fake(transport).identify()


def test_read_time_raises_on_invalid_number() -> None:
    transport = FakeTransport(text_response="0\rabc\r")
    with pytest.raises(ProtocolError, match="Invalid time value"):
        _client_with_fake(transport).read_time()
