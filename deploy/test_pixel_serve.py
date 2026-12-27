"""Local gate checks. No tailscale calls, external listeners or credentials."""
import asyncio
from functools import partial
from unittest import IsolatedAsyncioTestCase

from pixel_serve import LOOPBACK, forward, occupied, probe

PHONE = '100.64.0.2'
HOST = '100.64.0.1'
HEADER = f'PROXY TCP4 {PHONE} {HOST} 40000 8787\r\n'.encode()


class GateTest(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.hits = 0
        self.stop = asyncio.Event()

        async def backend(reader, writer):
            self.hits += 1
            try:
                if (await reader.readuntil(b'\r\n\r\n')).startswith(b'GET /api/v1/health '):
                    writer.write(b'HTTP/1.1 401 Unauthorized\r\n\r\n')
                else:
                    writer.write(b'HTTP/1.1 101 Switching Protocols\r\n\r\n')
                    while data := await reader.read(8192):
                        writer.write(data)
                        await writer.drain()
            finally:
                writer.close()

        server = await self.enterAsyncContext(await asyncio.start_server(backend, LOOPBACK, 0))
        handler = partial(forward, phone=PHONE, host=HOST, backend=server.sockets[0].getsockname()[1], stop=self.stop)
        gate = await self.enterAsyncContext(await asyncio.start_server(handler, LOOPBACK, 0))
        self.port = gate.sockets[0].getsockname()[1]

    def test_no_mapping_replacement(self):
        self.assertFalse(occupied({'TCP': {'443': {}}}))
        self.assertTrue(occupied({'TCP': {'8787': {}}}))
        self.assertTrue(occupied({'Foreground': {'session': {'TCP': {'8787': {}}}}}))

    async def test_bad_peers_cannot_supply_their_own_header(self):
        self.assertFalse(await probe(self.port, '100.64.0.3', HOST))
        for bad in [HEADER.replace(b'.2 ', b'.3 '), HEADER.replace(b'.1 ', b'.9 '), HEADER.replace(b'TCP4', b'TCP6'),
                    HEADER.replace(b'40000', b'65536'), b'PROXY UNKNOWN\r\n', b'x' * 109 + b'\r\n']:
            reader, writer = await asyncio.open_connection(LOOPBACK, self.port)
            writer.write(bad + HEADER + b'GET / HTTP/1.1\r\n\r\n')
            try:
                self.assertFalse(await asyncio.wait_for(reader.read(1), 2))
            except ConnectionResetError:
                pass
            finally:
                writer.close()
        self.assertEqual(self.hits, 0)
        self.assertTrue((await probe(self.port, PHONE, HOST)).startswith(b'HTTP/1.1 401 '))
        self.assertEqual(self.hits, 1)

    async def test_fragmented_header_upgrade_and_stop(self):
        async with asyncio.timeout(3):
            reader, writer = await asyncio.open_connection(LOOPBACK, self.port)
            try:
                writer.write(HEADER[:10])
                await asyncio.sleep(0.01)
                writer.write(HEADER[10:] + b'GET /events HTTP/1.1\r\nUpgrade: websocket\r\n\r\n')
                self.assertTrue((await reader.readuntil(b'\r\n\r\n')).startswith(b'HTTP/1.1 101 '))
                payload = b'\x00\xff\x80' * 30000
                writer.write(payload)
                self.assertEqual(await reader.readexactly(len(payload)), payload)
                self.stop.set()
                self.assertFalse(await reader.read(1))
            finally:
                writer.close()
