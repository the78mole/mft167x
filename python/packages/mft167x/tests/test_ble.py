"""Tests for the BLE download protocol with a simulated tester (no Bluetooth hardware)."""

from __future__ import annotations

import asyncio
import io
import struct

import fastavro
import pytest

from mft167x.ble import (
    BleDownloader,
    Mft167xBleClient,
    block_request,
    block_size_for_mtu,
    parse_size_reply,
    size_request,
)
from mft167x.protocol import ProtocolError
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
    def __init__(self, exports: dict[bytes, bytes]) -> None:
        self.exports = exports
        self.closed = False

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
        with pytest.raises(ProtocolError, match="Bluetooth"):
            client.read_time()
        with pytest.raises(ProtocolError, match="Bluetooth"):
            client.write_time()
    assert transport.closed


def test_client_identify_without_version() -> None:
    transport = FakeBleTransport({b"\x80": avro_export(version="")})
    with pytest.raises(ProtocolError, match="identification"):
        Mft167xBleClient(transport=transport).identify()
