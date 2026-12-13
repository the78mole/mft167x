"""Tests for the ACK/size/payload framing, without real hardware.

Uses an in-memory fake instead of a mocked serial.Serial to check the actual
byte-by-byte behaviour.
"""

from __future__ import annotations

import pytest

from mft167x.transport import InstrumentTransport, TransportError


class FakeSerial:
    """Minimal stand-in for serial.Serial that delivers data in small chunks."""

    def __init__(self, data: bytes, chunk_size: int = 4) -> None:
        self._data = data
        self._pos = 0
        self._chunk_size = chunk_size
        self.written: bytes = b""

    @property
    def in_waiting(self) -> int:
        return min(self._chunk_size, len(self._data) - self._pos)

    def read(self, n: int) -> bytes:
        n = min(n, len(self._data) - self._pos)
        chunk = self._data[self._pos : self._pos + n]
        self._pos += n
        return chunk

    def write(self, data: bytes) -> int:
        self.written += data
        return len(data)

    def reset_input_buffer(self) -> None:
        pass

    def reset_output_buffer(self) -> None:
        pass

    def close(self) -> None:
        pass


def _transport_with_fake(data: bytes, chunk_size: int = 4) -> InstrumentTransport:
    transport = InstrumentTransport.__new__(InstrumentTransport)
    transport._ser = FakeSerial(data, chunk_size=chunk_size)
    return transport


def test_read_ack_size_payload_basic() -> None:
    transport = _transport_with_fake(b"0\r5\rhello")
    ack, payload = transport.read_ack_size_payload(idle_timeout=1.0, overall_timeout=2.0)
    assert ack == "0"
    assert payload == b"hello"


def test_read_ack_size_payload_tolerates_crlf() -> None:
    transport = _transport_with_fake(b"0\r\n5\r\nhello")
    ack, payload = transport.read_ack_size_payload(idle_timeout=1.0, overall_timeout=2.0)
    assert ack == "0"
    assert payload == b"hello"


def test_read_ack_size_payload_binary_payload_may_contain_cr() -> None:
    # The payload itself may contain \r - once in payload mode the framing
    # logic must no longer look for CR.
    payload_bytes = b"\x00\x01\r\x02\x03"
    data = f"0\r{len(payload_bytes)}\r".encode("ascii") + payload_bytes
    transport = _transport_with_fake(data)
    ack, payload = transport.read_ack_size_payload(idle_timeout=1.0, overall_timeout=2.0)
    assert ack == "0"
    assert payload == payload_bytes


def test_read_ack_size_payload_unexpected_ack() -> None:
    transport = _transport_with_fake(b"1\r0\r")
    ack, payload = transport.read_ack_size_payload(idle_timeout=1.0, overall_timeout=2.0)
    assert ack == "1"
    assert payload == b""


def test_read_ack_size_payload_idle_timeout() -> None:
    transport = _transport_with_fake(b"0\r5\rhel")  # payload incomplete
    with pytest.raises(TransportError, match="Idle timeout"):
        transport.read_ack_size_payload(idle_timeout=0.1, overall_timeout=2.0)


def test_write_command_appends_cr() -> None:
    transport = _transport_with_fake(b"")
    transport.write_command("RLP")
    assert transport._ser.written == b"RLP\r"
