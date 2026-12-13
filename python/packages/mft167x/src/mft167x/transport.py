"""Serial transport layer for the 167x tester family (1672 / 1673 FC / 1674 FC).

Handles the raw byte level: ASCII command lines and the ACK/size/payload frame
used for Avro transfers. See ``spec/protocol.md`` for the framing details.
"""

from __future__ import annotations

import time

import serial
from serial.tools import list_ports

BAUDRATE = 115200
BYTESIZE = serial.EIGHTBITS
PARITY = serial.PARITY_NONE
STOPBITS = serial.STOPBITS_ONE

# USB IDs of the 167x tester family. 1D6B is the Linux Foundation vendor ID used
# by generic USB gadgets, so the pair is not globally unique - always confirm
# with the ID command.
USB_VID = 0x1D6B
USB_PID = 0x0104

CR = b"\r"
LF = b"\n"


class TransportError(Exception):
    """Error on the transport layer (timeout, port closed, I/O error)."""


def find_serial_port() -> str:
    """Find the serial port of a connected tester by its USB VID/PID.

    Only covers USB. Over Bluetooth there is no reliable VID/PID match, so the
    port has to be given explicitly (``--port``).
    """
    matches = [p.device for p in list_ports.comports() if p.vid == USB_VID and p.pid == USB_PID]
    if not matches:
        raise TransportError(
            f"No device with USB VID:PID {USB_VID:04X}:{USB_PID:04X} found. Specify the port with --port."
        )
    if len(matches) > 1:
        raise TransportError(f"Several matching devices found: {', '.join(matches)}. Select one with --port.")
    return matches[0]


class InstrumentTransport:
    """Raw communication with the tester: text lines and ACK/size/payload frames."""

    def __init__(self, port: str, timeout: float = 10.0) -> None:
        self._ser = serial.Serial(
            port=port,
            baudrate=BAUDRATE,
            bytesize=BYTESIZE,
            parity=PARITY,
            stopbits=STOPBITS,
            timeout=timeout,
            write_timeout=5.0,
        )

    def close(self) -> None:
        self._ser.close()

    def __enter__(self) -> InstrumentTransport:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    def _flush_buffers(self) -> None:
        self._ser.reset_input_buffer()
        self._ser.reset_output_buffer()

    def write_command(self, command: str) -> None:
        """Send an ASCII command terminated by ``\\r``."""
        self._flush_buffers()
        self._ser.write(command.encode("ascii") + CR)

    def read_text_response(self, settle_time: float = 0.3, overall_timeout: float = 10.0) -> str:
        """Read a plain text response, e.g. to ID, XG, XS or QDP.

        Collects bytes until nothing has arrived for ``settle_time`` seconds.
        """
        deadline = time.monotonic() + overall_timeout
        text = ""
        last_receive = time.monotonic()
        while time.monotonic() < deadline:
            n = self._ser.in_waiting
            if n:
                text += self._ser.read(n).decode("ascii", errors="replace")
                last_receive = time.monotonic()
            elif text and (time.monotonic() - last_receive) > settle_time:
                break
            else:
                time.sleep(0.02)
        return text

    def read_single_byte_ack(self, overall_timeout: float = 360.0) -> str:
        """Read a single ACK character (plus an optional CR), as answered to QWP."""
        deadline = time.monotonic() + overall_timeout
        while time.monotonic() < deadline:
            if self._ser.in_waiting > 0:
                ack = self._ser.read(1).decode("ascii", errors="replace")
                time.sleep(0.1)
                if self._ser.in_waiting > 0:
                    self._ser.read(1)  # discard CR
                return ack
            time.sleep(0.005)
        raise TransportError("Timeout while waiting for the ACK byte.")

    def write_raw(self, data: bytes) -> None:
        self._ser.write(data)

    def read_ack_size_payload(self, idle_timeout: float = 60.0, overall_timeout: float = 420.0) -> tuple[str, bytes]:
        """Read the ACK/size/payload frame of an Avro response (e.g. RLP, QRP).

        Format: ``<ack>\\r[\\n]<size>\\r[\\n]<size raw bytes>``.
        """
        buf = bytearray()
        cursor = 0
        ack: str | None = None
        size: int | None = None
        start = time.monotonic()
        last_data = time.monotonic()

        while True:
            if time.monotonic() - start > overall_timeout:
                raise TransportError(f"Overall timeout ({overall_timeout}s) while reading ACK/size/payload.")

            if ack is None:
                idx = buf.find(CR, cursor)
                if idx >= 0:
                    ack = bytes(buf[cursor:idx]).decode("ascii", errors="replace")
                    cursor = idx + 1
                    if cursor < len(buf) and buf[cursor : cursor + 1] == LF:
                        cursor += 1
                    continue
            elif size is None:
                idx = buf.find(CR, cursor)
                if idx >= 0:
                    size_text = bytes(buf[cursor:idx]).decode("ascii", errors="replace")
                    try:
                        size = int(size_text)
                    except ValueError as exc:
                        raise TransportError(f"Invalid size line: {size_text!r}") from exc
                    if size < 0:
                        raise TransportError(f"Negative size: {size}")
                    cursor = idx + 1
                    if cursor < len(buf) and buf[cursor : cursor + 1] == LF:
                        cursor += 1
                    continue
            elif len(buf) - cursor >= size:
                payload = bytes(buf[cursor : cursor + size])
                return ack, payload

            if time.monotonic() - last_data > idle_timeout:
                waiting_for = "ACK" if ack is None else ("size" if size is None else "payload")
                raise TransportError(f"Idle timeout ({idle_timeout}s) while waiting for {waiting_for}.")

            n = self._ser.in_waiting
            if n:
                chunk = self._ser.read(n)
                if chunk:
                    buf.extend(chunk)
                    last_data = time.monotonic()
            else:
                time.sleep(0.02)
