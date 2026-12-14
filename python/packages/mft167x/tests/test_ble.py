"""Tests for the BLE download protocol with a simulated tester (no Bluetooth hardware)."""

from __future__ import annotations

import asyncio
import io
import struct
from typing import Any, ClassVar

import fastavro
import pytest

import mft167x.ble as ble_module
from mft167x.ble import (
    CLOCK_UUID,
    CONTROL_POINT_UUID,
    DATA_UUID,
    DOWNLOAD_SERVICE_UUID,
    BleDownloader,
    BleTransport,
    Mft167xBleClient,
    block_request,
    block_size_for_mtu,
    clock_read_request,
    clock_set_request,
    find_ble_device,
    find_ble_devices,
    parse_clock,
    parse_size_reply,
    size_request,
)
from mft167x.protocol import ProtocolError, from_tester_seconds, to_tester_seconds
from mft167x.transport import TransportError

SCHEMA = {
    "type": "record",
    "name": "Export",
    "fields": [{"name": "data", "type": {"type": "map", "values": "string"}}],
}


def avro_export(version: str = "FLUKE1674FC,1.3.1,5,1,5580930,6952014", filler: int = 2000) -> bytes:
    buf = io.BytesIO()
    fastavro.writer(buf, SCHEMA, [{"data": {"version": version, "filler": "x" * filler}}])
    return buf.getvalue()


class SimulatedTester:
    """Answers control point writes like a 1674 FC with firmware 1.3.1.

    Every command is acknowledged with ``01 <op>`` and then completed with
    ``02 <op> ...``. Data blocks are split into ``chunk`` sized notifications;
    with ``data_first`` they arrive before the completion reply.
    """

    def __init__(self, exports: dict[bytes, bytes], chunk: int = 180, data_first: bool = False) -> None:
        self.exports = exports
        self.chunk = chunk
        self.data_first = data_first
        self.prepared = b""
        self.writes: list[bytes] = []
        self.downloader: BleDownloader | None = None

    async def write(self, command: bytes) -> None:
        self.writes.append(command)
        assert self.downloader is not None
        dl = self.downloader
        op = command[0]
        dl.on_control(bytes([0x01, op]))
        if op in (0x80, 0x84):
            if command not in self.exports:
                dl.on_control(bytes([0x03, op]))
                return
            self.prepared = self.exports[command]
            dl.on_control(bytes([0x02, op]) + struct.pack("<I", len(self.prepared)))
        elif op == 0x82:
            _, offset, length = struct.unpack("<BII", command)
            block = self.prepared[offset : offset + length]
            chunks = [block[i : i + self.chunk] for i in range(0, len(block), self.chunk)]
            if not self.data_first:
                dl.on_control(bytes([0x02, op]))
            for c in chunks:
                await asyncio.sleep(0)
                dl.on_data(c)
            if self.data_first:
                dl.on_control(bytes([0x02, op]))


def run_download(tester: SimulatedTester, request: bytes, block_size: int = 500) -> bytes:
    async def go() -> bytes:
        dl = BleDownloader(tester.write, block_size=block_size, reply_timeout=1.0)
        tester.downloader = dl
        return await dl.download(request)

    return asyncio.run(go())


def test_commands() -> None:
    assert size_request() == b"\x80"
    assert size_request("00000004") == b"\x8400000004"
    assert block_request(1000, 500) == bytes.fromhex("82 e8 03 00 00 f4 01 00 00")
    assert parse_size_reply(bytes.fromhex("02 80 06 06 00 00")) == 1542
    with pytest.raises(ProtocolError):
        parse_size_reply(b"\x02\x80")
    assert block_size_for_mtu(23) == 20
    assert block_size_for_mtu(512) == 500
    assert block_size_for_mtu(247) == 244


@pytest.mark.parametrize("data_first", [False, True])
def test_download_project_list(data_first: bool) -> None:
    export = avro_export()
    tester = SimulatedTester({b"\x80": export}, data_first=data_first)
    assert run_download(tester, size_request()) == export
    assert tester.writes[0] == b"\x80"
    blocks = [struct.unpack("<BII", w)[1:] for w in tester.writes[1:]]
    assert blocks[0] == (0, 500)
    assert sum(length for _, length in blocks) == len(export)


def test_download_with_small_mtu() -> None:
    export = avro_export(filler=100)
    tester = SimulatedTester({b"\x80": export}, chunk=20)
    assert run_download(tester, size_request(), block_size=20) == export
    assert all(struct.unpack("<BII", w)[2] <= 20 for w in tester.writes[1:])


def test_rejected_command() -> None:
    tester = SimulatedTester({})
    with pytest.raises(ProtocolError, match="rejected"):
        run_download(tester, size_request("nope"))


def test_stalled_data_times_out() -> None:
    class Silent(SimulatedTester):
        async def write(self, command: bytes) -> None:
            assert self.downloader is not None
            if command[0] == 0x80:
                self.downloader.on_control(bytes([0x02, 0x80]) + struct.pack("<I", 100))
            else:
                self.downloader.on_control(bytes([0x02, 0x82]))  # completion, but no data

    with pytest.raises(TransportError, match="stalled"):
        run_download(Silent({}), size_request())


def test_no_reply_times_out() -> None:
    async def write(command: bytes) -> None:
        pass

    async def go() -> None:
        await BleDownloader(write, reply_timeout=0.05).download(size_request())

    with pytest.raises(TransportError, match="No reply"):
        asyncio.run(go())


class FakeBleTransport:
    def __init__(self, exports: dict[bytes, bytes], clock: int = 1797211374, accepts_time: bool = True) -> None:
        self.exports = exports
        self.closed = False
        self.clock_value = clock
        self.accepts_time = accepts_time

    def clock(self, request: bytes) -> bytes:
        if request[0] == 0x01 and self.accepts_time:
            self.clock_value = struct.unpack_from("<Q", request, 1)[0]
        return struct.pack("<Q", self.clock_value)

    def download(self, request: bytes) -> bytes:
        if request not in self.exports:
            raise TransportError("rejected")
        return self.exports[request]

    def close(self) -> None:
        self.closed = True


def test_client_reads_and_identifies() -> None:
    project = avro_export(filler=10)
    transport = FakeBleTransport({b"\x80": avro_export(), b"\x8400000004": project})
    with Mft167xBleClient(transport=transport) as client:
        info = client.identify()
        assert info.name == "FLUKE1674FC"
        assert info.version == "1.3.1"
        assert info.protocol_version == 5
        assert info.serial_number == "6952014"
        assert client.read_project("00000004")["data"]["filler"] == "x" * 10
        with pytest.raises(ProtocolError, match="project 'missing'"):
            client.read_project("missing")
        assert client.read_time() == from_tester_seconds(1797211374)
        client.write_time()
        assert abs(transport.clock_value - to_tester_seconds()) <= 2
    assert transport.closed


def test_clock_commands() -> None:
    assert clock_read_request() == b"\x00"
    assert clock_set_request(1797211374) == bytes.fromhex("01 ee 44 1f 6b 00 00 00 00")
    assert parse_clock(bytes.fromhex("ee 44 1f 6b 00 00 00 00")) == 1797211374
    with pytest.raises(ProtocolError, match="too short"):
        parse_clock(b"\x01")


def test_write_time_detects_ignored_value() -> None:
    client = Mft167xBleClient(transport=FakeBleTransport({}, accepts_time=False))
    with pytest.raises(ProtocolError, match="did not take"):
        client.write_time()


def test_clock_transport_error_becomes_protocol_error() -> None:
    class NoClock(FakeBleTransport):
        def clock(self, request: bytes) -> bytes:
            raise TransportError("No clock notification")

    with pytest.raises(ProtocolError, match="clock"):
        Mft167xBleClient(transport=NoClock({})).read_time()


def test_client_identify_without_version() -> None:
    transport = FakeBleTransport({b"\x80": avro_export(version="")})
    with pytest.raises(ProtocolError, match="identification"):
        Mft167xBleClient(transport=transport).identify()


def test_reply_skips_noise_and_late_replies() -> None:
    export = avro_export(filler=10)

    async def go() -> bytes:
        dl: BleDownloader

        async def write(command: bytes) -> None:
            if command[0] == 0x80:
                dl.on_control(b"")  # empty notification
                dl.on_control(bytes([0x02, 0x82]))  # late reply to an earlier block request
                dl.on_control(bytes([0x02, 0x80]) + struct.pack("<I", len(export)))
            else:
                _, offset, length = struct.unpack("<BII", command)
                dl.on_data(export[offset : offset + length])
                dl.on_control(bytes([0x02, 0x82]))

        dl = BleDownloader(write, reply_timeout=1.0)
        return await dl.download(size_request())

    assert asyncio.run(go()) == export


def test_unexpected_status_is_reported() -> None:
    async def go() -> None:
        dl: BleDownloader

        async def write(command: bytes) -> None:
            dl.on_control(bytes([0x07, command[0]]))

        dl = BleDownloader(write, reply_timeout=1.0)
        await dl.download(size_request())

    with pytest.raises(ProtocolError, match="Unexpected reply"):
        asyncio.run(go())


class FakeBleak:
    """Stand-in for the bleak module; the client answers like a tester."""

    devices: ClassVar[list[tuple[str, str | None]]] = [("00:16:A4:00:00:01", "1674FC")]
    exports: ClassVar[dict[bytes, bytes]] = {}
    mtu = 512
    clock = 1797211374
    connected: ClassVar[list[bool]] = []

    class _Device:
        def __init__(self, address: str, name: str | None) -> None:
            self.address = address
            self.name = name

    class BleakScanner:
        @staticmethod
        async def discover(timeout: float, service_uuids: list[str]) -> list[Any]:
            assert service_uuids == [DOWNLOAD_SERVICE_UUID]
            return [FakeBleak._Device(a, n) for a, n in FakeBleak.devices]

        @staticmethod
        async def find_device_by_address(address: str, timeout: float) -> Any:
            for a, n in FakeBleak.devices:
                if a == address:
                    return FakeBleak._Device(a, n)
            return None

    class BleakClient:
        def __init__(self, device: Any, timeout: float) -> None:
            self.mtu_size = 23
            self.callbacks: dict[str, Any] = {}
            self.prepared = b""

            class Backend:
                async def _acquire_mtu(inner) -> None:
                    self.mtu_size = FakeBleak.mtu

            self._backend = Backend()

        async def connect(self) -> None:
            FakeBleak.connected.append(True)

        async def disconnect(self) -> None:
            FakeBleak.connected.append(False)

        async def start_notify(self, uuid: str, callback: Any) -> None:
            self.callbacks[uuid] = callback

        async def write_gatt_char(self, uuid: str, data: bytes, response: bool) -> None:
            assert response is False
            if uuid == CLOCK_UUID:
                if data[0] == 0x01:
                    FakeBleak.clock = struct.unpack_from("<Q", data, 1)[0]
                self.callbacks[CLOCK_UUID](None, bytearray(struct.pack("<Q", FakeBleak.clock)))
                return
            assert uuid == CONTROL_POINT_UUID
            control = self.callbacks[CONTROL_POINT_UUID]
            op = data[0]
            control(None, bytearray([0x01, op]))
            if op in (0x80, 0x84):
                if data not in FakeBleak.exports:
                    control(None, bytearray([0x03, op]))
                    return
                self.prepared = FakeBleak.exports[data]
                control(None, bytearray([0x02, op]) + struct.pack("<I", len(self.prepared)))
            else:
                _, offset, length = struct.unpack("<BII", data)
                assert length <= self.mtu_size - 3
                self.callbacks[DATA_UUID](None, bytearray(self.prepared[offset : offset + length]))
                control(None, bytearray([0x02, op]))


@pytest.fixture()
def fake_bleak(monkeypatch: pytest.MonkeyPatch) -> type[FakeBleak]:
    FakeBleak.devices = [("00:16:A4:00:00:01", "1674FC")]
    FakeBleak.exports = {b"\x80": avro_export()}
    FakeBleak.mtu = 512
    FakeBleak.clock = 1797211374
    FakeBleak.connected = []
    monkeypatch.setattr(ble_module, "_import_bleak", lambda: FakeBleak)
    return FakeBleak


def test_scan(fake_bleak: type[FakeBleak]) -> None:
    assert find_ble_devices(timeout=0.1) == [("00:16:A4:00:00:01", "1674FC")]
    assert find_ble_device(timeout=0.1) == "00:16:A4:00:00:01"

    fake_bleak.devices = []
    with pytest.raises(TransportError, match="No tester found"):
        find_ble_device(timeout=0.1)

    fake_bleak.devices = [("A", "1674FC"), ("B", "1673FC")]
    with pytest.raises(TransportError, match="Several testers"):
        find_ble_device(timeout=0.1)


@pytest.mark.parametrize("mtu", [512, 23])
def test_client_over_fake_bleak(fake_bleak: type[FakeBleak], mtu: int) -> None:
    fake_bleak.mtu = mtu
    with Mft167xBleClient(timeout=1.0) as client:
        assert client.identify().serial_number == "6952014"
        assert client.read_time() == from_tester_seconds(1797211374)
        client.write_time()
        assert abs(fake_bleak.clock - to_tester_seconds()) <= 2
        with pytest.raises(ProtocolError, match="rejected"):
            client.read_project("nope")
    assert fake_bleak.connected == [True, False]


def test_transport_unknown_address(fake_bleak: type[FakeBleak]) -> None:
    with pytest.raises(TransportError, match="not found"):
        BleTransport("11:22:33:44:55:66", connect_timeout=0.1)
    assert fake_bleak.connected == []


def test_transport_disconnects_when_setup_fails(fake_bleak: type[FakeBleak], monkeypatch: pytest.MonkeyPatch) -> None:
    async def broken(self: Any, uuid: str, callback: Any) -> None:
        raise TransportError("notify failed")

    monkeypatch.setattr(FakeBleak.BleakClient, "start_notify", broken)
    with pytest.raises(TransportError, match="notify failed"):
        BleTransport("00:16:A4:00:00:01")
    assert fake_bleak.connected == [True, False]
