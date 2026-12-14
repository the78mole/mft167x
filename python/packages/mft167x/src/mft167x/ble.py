"""Bluetooth Low Energy transport for the 167x tester family.

Over BLE the tester offers a download service that delivers the same Avro
exports as the serial commands ``RLP`` (project list) and ``QRP`` (one
project), and a clock characteristic like ``XG`` / ``XS``. Writing or deleting
projects is not possible over BLE. See ``spec/protocol.md`` ("Bluetooth Low
Energy") for the byte-level description.

Needs the optional dependency ``bleak`` (``pip install "mft167x[ble]"``).
"""

from __future__ import annotations

import asyncio
import contextlib
import struct
import threading
from collections.abc import Awaitable, Callable, Coroutine
from datetime import datetime
from typing import Any, TypeVar

from mft167x.protocol import (
    DeviceInfo,
    ProtocolError,
    decode_avro_container,
    from_tester_seconds,
    parse_identification,
    to_tester_seconds,
)
from mft167x.transport import TransportError

DOWNLOAD_SERVICE_UUID = "b6981809-7562-11e2-b50d-00163e46f8fe"
CONTROL_POINT_UUID = "b698293f-7562-11e2-b50d-00163e46f8fe"
DATA_UUID = "b6982940-7562-11e2-b50d-00163e46f8fe"
CLOCK_SERVICE_UUID = "b6981801-7562-11e2-b50d-00163e46f8fe"
CLOCK_UUID = "b698290e-7562-11e2-b50d-00163e46f8fe"

CLOCK_READ = 0x00
CLOCK_SET = 0x01

OP_PROJECT_LIST_SIZE = 0x80
OP_READ_BLOCK = 0x82
OP_CANCEL = 0x83
OP_PROJECT_SIZE = 0x84

STATUS_ACCEPTED = 0x01
STATUS_COMPLETE = 0x02
STATUS_FAILED = 0x03

# Largest block the tester hands out per read request. Needs an ATT MTU of at
# least MAX_BLOCK_SIZE + 3; with the default MTU of 23 only 20 bytes fit.
MAX_BLOCK_SIZE = 500
MIN_BLOCK_SIZE = 20

T = TypeVar("T")


def size_request(project_code: str | None = None) -> bytes:
    """Command that prepares an export and asks for its size.

    Without ``project_code`` the project list (like ``RLP``), otherwise one
    project (like ``QRP <project_code>``).
    """
    if project_code is None:
        return bytes([OP_PROJECT_LIST_SIZE])
    return bytes([OP_PROJECT_SIZE]) + project_code.encode("ascii")


def block_request(offset: int, length: int) -> bytes:
    """Command that asks for ``length`` bytes of the prepared export from ``offset``."""
    return struct.pack("<BII", OP_READ_BLOCK, offset, length)


def parse_size_reply(reply: bytes) -> int:
    """Read the export size from a ``02 <opcode> <u32 little endian>`` reply."""
    if len(reply) < 6:
        raise ProtocolError(f"Size reply too short: {reply.hex(' ')}")
    return struct.unpack_from("<I", reply, 2)[0]


def clock_read_request() -> bytes:
    """Command that asks for the tester clock; the answer is a notification of :func:`parse_clock`."""
    return bytes([CLOCK_READ])


def clock_set_request(seconds: int) -> bytes:
    """Command that sets the tester clock to ``seconds`` (tester clock value, see ``to_tester_seconds``)."""
    return bytes([CLOCK_SET]) + struct.pack("<Q", seconds)


def parse_clock(value: bytes) -> int:
    """Read the tester clock value from a clock notification (u64 little endian seconds)."""
    if len(value) < 8:
        raise ProtocolError(f"Clock notification too short: {value.hex(' ')}")
    return struct.unpack_from("<Q", value)[0]


def block_size_for_mtu(mtu: int) -> int:
    return max(MIN_BLOCK_SIZE, min(MAX_BLOCK_SIZE, mtu - 3))


class BleDownloader:
    """Download state machine, independent of the BLE library.

    Feed control point notifications into :meth:`on_control` and data
    notifications into :meth:`on_data`; ``write`` sends a command to the
    control point (write without response).
    """

    def __init__(
        self,
        write: Callable[[bytes], Awaitable[None]],
        block_size: int = MAX_BLOCK_SIZE,
        reply_timeout: float = 10.0,
    ) -> None:
        self._write = write
        self._block_size = block_size
        self._reply_timeout = reply_timeout
        self._replies: asyncio.Queue[bytes] = asyncio.Queue()
        self._data = bytearray()
        self._data_event = asyncio.Event()

    def on_control(self, value: bytes) -> None:
        self._replies.put_nowait(bytes(value))

    def on_data(self, value: bytes) -> None:
        self._data.extend(value)
        self._data_event.set()

    async def _reply(self, opcode: int) -> bytes:
        """Wait for the final reply (complete or failed) to ``opcode``."""
        while True:
            try:
                reply = await asyncio.wait_for(self._replies.get(), self._reply_timeout)
            except asyncio.TimeoutError as exc:
                raise TransportError(f"No reply to command 0x{opcode:02X} within {self._reply_timeout}s.") from exc
            if not reply:
                continue
            if reply[0] == STATUS_ACCEPTED:
                continue
            if len(reply) > 1 and reply[1] != opcode:
                continue  # late reply to an earlier command
            if reply[0] == STATUS_FAILED:
                raise ProtocolError(f"The tester rejected command 0x{opcode:02X} (reply {reply.hex(' ')}).")
            if reply[0] != STATUS_COMPLETE:
                raise ProtocolError(f"Unexpected reply to command 0x{opcode:02X}: {reply.hex(' ')}")
            return reply

    async def _wait_for_data(self, length: int) -> None:
        while len(self._data) < length:
            self._data_event.clear()
            try:
                await asyncio.wait_for(self._data_event.wait(), self._reply_timeout)
            except asyncio.TimeoutError as exc:
                raise TransportError(
                    f"Data stalled at {len(self._data)} of {length} bytes ({self._reply_timeout}s without data)."
                ) from exc

    async def download(self, request: bytes, progress: Callable[[int, int], None] | None = None) -> bytes:
        """Send a size ``request`` and download the prepared export."""
        self._data.clear()
        opcode = request[0]
        await self._write(request)
        size = parse_size_reply(await self._reply(opcode))
        while len(self._data) < size:
            offset = len(self._data)
            length = min(self._block_size, size - offset)
            await self._write(block_request(offset, length))
            await self._reply(OP_READ_BLOCK)
            await self._wait_for_data(offset + length)
            if progress is not None:
                progress(len(self._data), size)
        return bytes(self._data[:size])


def _import_bleak() -> Any:
    try:
        import bleak
    except ImportError as exc:  # pragma: no cover - depends on the environment
        raise TransportError('Bluetooth needs the optional dependency bleak: pip install "mft167x[ble]"') from exc
    return bleak


class _LoopThread:
    """An asyncio event loop in a background thread, for a synchronous API."""

    def __init__(self) -> None:
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, name="mft167x-ble", daemon=True)
        self._thread.start()

    def run(self, coro: Coroutine[Any, Any, T]) -> T:
        return asyncio.run_coroutine_threadsafe(coro, self._loop).result()

    def stop(self) -> None:
        self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join(timeout=5)
        self._loop.close()


async def _scan(timeout: float) -> list[tuple[str, str | None]]:
    bleak = _import_bleak()
    devices = await bleak.BleakScanner.discover(timeout=timeout, service_uuids=[DOWNLOAD_SERVICE_UUID])
    return [(d.address, d.name) for d in devices]


def find_ble_devices(timeout: float = 10.0) -> list[tuple[str, str | None]]:
    """Scan for testers that advertise the download service; returns ``(address, name)`` pairs."""
    return asyncio.run(_scan(timeout))


def find_ble_device(timeout: float = 10.0) -> str:
    """Return the address of the one tester in range, or raise :class:`TransportError`."""
    devices = find_ble_devices(timeout)
    if not devices:
        raise TransportError("No tester found over Bluetooth. Is Bluetooth switched on in the tester's settings?")
    if len(devices) > 1:
        found = ", ".join(f"{address} ({name})" for address, name in devices)
        raise TransportError(f"Several testers found: {found}. Select one with --address.")
    return devices[0][0]


class BleTransport:
    """Synchronous BLE connection to a tester (bleak runs in a background thread)."""

    def __init__(self, address: str, timeout: float = 10.0, connect_timeout: float = 20.0) -> None:
        self._bleak = _import_bleak()
        self._timeout = timeout
        self._loop = _LoopThread()
        self._client: Any = None
        self._downloader: BleDownloader | None = None
        self._clock_values: asyncio.Queue[bytes] | None = None
        try:
            self._loop.run(self._connect(address, connect_timeout))
        except BaseException:
            self._loop.stop()
            raise

    async def _connect(self, address: str, connect_timeout: float) -> None:
        device = await self._bleak.BleakScanner.find_device_by_address(address, timeout=connect_timeout)
        if device is None:
            raise TransportError(f"Tester {address} not found over Bluetooth.")
        client = self._bleak.BleakClient(device, timeout=connect_timeout)
        await client.connect()
        self._client = client
        try:
            await self._acquire_mtu(client)
            downloader = BleDownloader(self._write, block_size_for_mtu(client.mtu_size), self._timeout)
            await client.start_notify(CONTROL_POINT_UUID, lambda _, value: downloader.on_control(value))
            await client.start_notify(DATA_UUID, lambda _, value: downloader.on_data(value))
            self._downloader = downloader
            clock_values: asyncio.Queue[bytes] = asyncio.Queue()
            await client.start_notify(CLOCK_UUID, lambda _, value: clock_values.put_nowait(bytes(value)))
            self._clock_values = clock_values
        except BaseException:
            await client.disconnect()
            raise

    @staticmethod
    async def _acquire_mtu(client: Any) -> None:
        # BlueZ negotiates the MTU on connect but bleak only reads it on demand.
        acquire = getattr(getattr(client, "_backend", None), "_acquire_mtu", None)
        if acquire is not None:
            with contextlib.suppress(Exception):  # fall back to the default MTU
                await acquire()

    async def _write(self, data: bytes) -> None:
        await self._client.write_gatt_char(CONTROL_POINT_UUID, data, response=False)

    async def _clock(self, request: bytes) -> bytes:
        assert self._clock_values is not None
        while not self._clock_values.empty():
            self._clock_values.get_nowait()  # drop stale notifications
        await self._client.write_gatt_char(CLOCK_UUID, request, response=False)
        try:
            return await asyncio.wait_for(self._clock_values.get(), self._timeout)
        except asyncio.TimeoutError as exc:
            raise TransportError(f"No clock notification within {self._timeout}s.") from exc

    def clock(self, request: bytes) -> bytes:
        """Write a clock command and return the clock notification that answers it."""
        if self._clock_values is None:
            raise TransportError("Not connected.")
        return self._loop.run(self._clock(request))

    def download(self, request: bytes, progress: Callable[[int, int], None] | None = None) -> bytes:
        if self._downloader is None:
            raise TransportError("Not connected.")
        return self._loop.run(self._downloader.download(request, progress))

    def close(self) -> None:
        if self._client is not None:
            try:
                self._loop.run(self._client.disconnect())
            finally:
                self._client = None
        self._loop.stop()

    def __enter__(self) -> BleTransport:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()


class Mft167xBleClient:
    """Client for a tester connected over Bluetooth Low Energy.

    Offers the read and clock methods of :class:`~mft167x.protocol.Mft167xClient`.
    Writing or deleting projects is not available over Bluetooth.
    """

    def __init__(self, address: str | None = None, timeout: float = 10.0, *, transport: Any = None) -> None:
        """Connect to ``address`` (default: the one tester in range), or use ``transport``.

        ``transport`` must provide ``download(request) -> bytes``,
        ``clock(request) -> bytes`` and ``close()``; tests pass a fake here.
        """
        if transport is None:
            transport = BleTransport(address or find_ble_device(), timeout=timeout)
        self._transport = transport

    def close(self) -> None:
        self._transport.close()

    def __enter__(self) -> Mft167xBleClient:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    def _download(self, request: bytes, what: str) -> dict[str, Any]:
        try:
            payload = self._transport.download(request)
        except TransportError as exc:
            raise ProtocolError(f"Error while reading {what}: {exc}") from exc
        return decode_avro_container(payload)

    def read_project_list(self) -> dict[str, Any]:
        """Return the decoded project list, the same data as ``RLP`` over USB."""
        return self._download(size_request(), "the project list")

    def read_project(self, project_code: str) -> dict[str, Any]:
        """Return one complete project, the same data as ``QRP`` over USB."""
        return self._download(size_request(project_code), f"project {project_code!r}")

    def identify(self) -> DeviceInfo:
        """Identify the tester from the identification line embedded in the project list."""
        version = self.read_project_list().get("data", {}).get("version")
        if not version:
            raise ProtocolError("The project list holds no identification line (data.version).")
        return parse_identification(version)

    def _clock(self, request: bytes) -> int:
        try:
            return parse_clock(self._transport.clock(request))
        except TransportError as exc:
            raise ProtocolError(f"Error while accessing the tester clock: {exc}") from exc

    def read_time(self) -> datetime:
        """Read the tester clock, like ``XG`` over USB (naive datetime, as shown on the tester)."""
        return from_tester_seconds(self._clock(clock_read_request()))

    def write_time(self, when: datetime | None = None) -> None:
        """Set the tester clock (default: now), like ``XS`` over USB.

        The tester answers with its new clock value, which is checked against
        the value sent.
        """
        seconds = to_tester_seconds(when)
        answer = self._clock(clock_set_request(seconds))
        if abs(answer - seconds) > 2:
            raise ProtocolError(
                f"The tester did not take the new time: sent {from_tester_seconds(seconds)}, "
                f"tester reports {from_tester_seconds(answer)}."
            )
