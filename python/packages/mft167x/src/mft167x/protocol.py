"""High-level protocol for the 167x tester family: commands and Avro decoding.

See ``spec/protocol.md`` for the full protocol description including sequence
diagrams.
"""

from __future__ import annotations

import io
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import fastavro

from mft167x.transport import InstrumentTransport, TransportError

KNOWN_INSTRUMENT_NAMES = {"FLUKE1672", "FLUKE1673FC", "FLUKE1674FC"}

# Position of the serial number in the comma-separated ID response, e.g.
# "FLUKE1674FC,1.1.1,2,1,<n>,<serial>". Verified on a 1674 FC with firmware
# 1.1.1 / protocol version 2: field 5 equals the toolSerialNumber the tester
# writes into its own measurement results (see the QRP response). Other models
# or firmware versions may use a different field count or position.
_SERIAL_NUMBER_FIELD_INDEX = 5


class ProtocolError(Exception):
    """Unexpected or implausible response from the tester."""


class ProjectExistsError(ProtocolError):
    """``QWP`` refused: a project with this code is already stored on the tester (status ``9``)."""


class TesterMemoryFullError(ProtocolError):
    """``QWP`` refused: the tester memory is full (status ``8``)."""


# Error statuses of QWP (both the ACK and the final status): "8" memory full,
# "9" project code exists. "0" means OK.
_WRITE_STATUS_ERRORS: dict[str, type[ProtocolError]] = {"8": TesterMemoryFullError, "9": ProjectExistsError}


@dataclass
class DeviceInfo:
    name: str
    version: str
    protocol_version: int | None
    serial_number: str | None
    extra_fields: tuple[str, ...]
    raw: str


def _normalize_name(name: str) -> str:
    return "".join(name.split()).strip().upper()


def parse_identification(line: str) -> DeviceInfo:
    """Parse the comma-separated identification line, e.g. ``FLUKE1674FC,1.3.1,5,1,<n>,<serial>``.

    The tester sends this line as the answer to ``ID`` and also writes it into
    the ``data.version`` field of every Avro export.
    """
    fields = [f.strip() for f in line.split(",")]
    raw_name = fields[0] if fields else ""
    name = _normalize_name(raw_name)
    version = fields[1] if len(fields) > 1 else ""
    protocol_version: int | None = None
    if len(fields) > 2:
        try:
            protocol_version = int(fields[2])
        except ValueError:
            protocol_version = None

    serial_number = fields[_SERIAL_NUMBER_FIELD_INDEX] if len(fields) > _SERIAL_NUMBER_FIELD_INDEX else None
    extra_fields = tuple(f for i, f in enumerate(fields) if i not in (0, 1, 2, _SERIAL_NUMBER_FIELD_INDEX))

    if name not in KNOWN_INSTRUMENT_NAMES:
        raise ProtocolError(
            f"Unknown or unsupported instrument type: {raw_name!r} (expected one of {sorted(KNOWN_INSTRUMENT_NAMES)})"
        )

    return DeviceInfo(
        name=name,
        version=version,
        protocol_version=protocol_version,
        serial_number=serial_number,
        extra_fields=extra_fields,
        raw=line,
    )


def to_tester_seconds(when: datetime | None = None) -> int:
    """Convert ``when`` (default: now) into the tester's clock value.

    The tester has no time zones: it counts local wall-clock time as if it were
    UTC. The value is the UTC Unix time plus the local UTC offset of this
    computer. A naive ``when`` is taken as UTC.
    """
    reference = when if when is not None else datetime.now(timezone.utc)
    if reference.tzinfo is None:
        reference = reference.replace(tzinfo=timezone.utc)
    utc_seconds = int(reference.astimezone(timezone.utc).timestamp())
    local_offset = datetime.now().astimezone().utcoffset()
    offset_seconds = round(local_offset.total_seconds()) if local_offset else 0
    return utc_seconds + offset_seconds


def from_tester_seconds(seconds: int) -> datetime:
    """Convert a tester clock value into a naive datetime matching the tester display."""
    return datetime.fromtimestamp(seconds, tz=timezone.utc).replace(tzinfo=None)


def decode_avro_container(payload: bytes) -> dict[str, Any]:
    """Decode an Avro object container file (the schema is embedded in its header)."""
    records = list(fastavro.reader(io.BytesIO(payload)))
    if not records:
        raise ProtocolError("The Avro container holds no records.")
    if len(records) > 1:
        raise ProtocolError(f"Expected exactly one Avro record, got {len(records)}.")
    return records[0]


class Mft167xClient:
    """Client for the 167x tester family (1672 / 1673 FC / 1674 FC)."""

    def __init__(self, port: str | None = None, timeout: float = 10.0, *, transport: Any = None) -> None:
        """Open the serial ``port``, or use an already prepared ``transport``.

        ``transport`` must provide the methods of :class:`InstrumentTransport`;
        tests pass a fake here.
        """
        if transport is None:
            if port is None:
                raise ValueError("Either port or transport is required.")
            transport = InstrumentTransport(port, timeout=timeout)
        self._transport = transport

    def close(self) -> None:
        self._transport.close()

    def __enter__(self) -> Mft167xClient:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    def identify(self) -> DeviceInfo:
        """Send ``ID`` and check that a known 167x tester answers."""
        self._transport.write_command("ID")
        response = self._transport.read_text_response()
        if not response:
            raise ProtocolError("No response to the ID command (timeout or wrong port).")
        lines = response.split("\r")
        if lines[0] != "0" or len(lines) < 2:
            raise ProtocolError(f"Unexpected ID response: {response!r}")
        return parse_identification(lines[1])

    def read_project_list(self) -> dict[str, Any]:
        """Send ``RLP`` and return the decoded project list.

        The result has the shape ``{"data": {"version": ..., "projectList": [...]}}``.
        """
        self._transport.write_command("RLP")
        try:
            ack, payload = self._transport.read_ack_size_payload()
        except TransportError as exc:
            raise ProtocolError(f"Error while reading the project list: {exc}") from exc
        if ack != "0":
            raise ProtocolError(f"Unexpected ACK to RLP: {ack!r}")
        return decode_avro_container(payload)

    def read_project(self, project_code: str) -> dict[str, Any]:
        """Send ``QRP <projectCode>`` and return the complete project.

        Unlike :meth:`read_project_list`, this includes circuits, test points and
        all measurement results with limits and status.
        """
        self._transport.write_command(f"QRP {project_code}")
        try:
            ack, payload = self._transport.read_ack_size_payload()
        except TransportError as exc:
            raise ProtocolError(f"Error while reading project {project_code!r}: {exc}") from exc
        if ack != "0":
            raise ProtocolError(f"Unexpected ACK to QRP {project_code!r}: {ack!r}")
        return decode_avro_container(payload)

    def read_time(self) -> datetime:
        """Send ``XG`` and read the tester clock.

        The tester has no notion of time zones (see :meth:`write_time`), so the
        result is a naive datetime that matches the clock shown on the tester.
        """
        self._transport.write_command("XG")
        response = self._transport.read_text_response()
        lines = response.split("\r")
        if not lines or lines[0] != "0" or len(lines) < 2:
            raise ProtocolError(f"Unexpected XG response: {response!r}")
        try:
            seconds = int(lines[1])
        except ValueError as exc:
            raise ProtocolError(f"Invalid time value in XG response: {lines[1]!r}") from exc
        return from_tester_seconds(seconds)

    def write_time(self, when: datetime | None = None) -> None:
        """Send ``XS <seconds>`` and set the tester clock (default: now).

        The value sent is the UTC Unix time plus the local UTC offset of this
        computer, so the tester stores local wall-clock time.
        """
        self._transport.write_command(f"XS {to_tester_seconds(when)}")
        response = self._transport.read_text_response()
        if not response or response[0] != "0":
            raise ProtocolError(f"Unexpected XS response: {response!r}")

    def write_project(self, project: dict[str, Any] | bytes) -> None:
        """Write a new project to the tester (``QWP <length>``).

        ``project`` is a full project record (see :func:`mft167x.project.build_project`)
        or an already encoded Avro container. The tester refuses to overwrite: if a
        project with the same code exists, :class:`ProjectExistsError` is raised -
        delete it first with :meth:`delete_project`.
        """
        if isinstance(project, (bytes, bytearray)):
            payload = bytes(project)
        else:
            from mft167x.project import encode_project  # local import: project.py imports this module

            payload = encode_project(project)
        self._transport.write_command(f"QWP {len(payload)}")
        try:
            ack = self._transport.read_single_byte_ack()
        except TransportError as exc:
            raise ProtocolError(f"No answer to QWP: {exc}") from exc
        if ack != "0":
            raise _WRITE_STATUS_ERRORS.get(ack, ProtocolError)(f"Tester refused QWP (status {ack!r}).")
        self._transport.write_raw(payload)
        try:
            status = self._transport.read_single_byte_ack()
        except TransportError as exc:
            raise ProtocolError(f"No status after sending the project: {exc}") from exc
        if status in _WRITE_STATUS_ERRORS:
            raise _WRITE_STATUS_ERRORS[status](f"Tester did not store the project (status {status!r}).")
        if status != "0":
            raise ProtocolError(f"Writing the project failed (status {status!r}).")

    def delete_project(self, project_code: str) -> None:
        """Delete a project and all its measurements from the tester (``QDP <projectCode>``)."""
        self._transport.write_command(f"QDP {project_code}")
        try:
            status = self._transport.read_single_byte_ack(overall_timeout=60.0)
        except TransportError as exc:
            raise ProtocolError(f"No answer to QDP {project_code!r}: {exc}") from exc
        if status != "0":
            raise ProtocolError(f"Deleting project {project_code!r} failed (status {status!r}).")
