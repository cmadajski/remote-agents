#!/usr/bin/python3
"""Foreground-only Tailscale Serve gate for the personal HTTP debug build."""
import argparse
import asyncio
from functools import partial
from ipaddress import IPv4Address, IPv4Network
import json
import os
import signal
import subprocess

TAILSCALE = '/usr/bin/tailscale'
TAILNET = IPv4Network('100.64.0.0/10')
LOOPBACK = '127.0.0.1'


def allowed(header, phone, host):
    # Only the first line added by Serve counts. Never search client data for a match.
    if len(header) > 108 or not header.endswith(b'\r\n'):
        return False
    fields = header[:-2].split(b' ')
    return (len(fields) == 6 and fields[:4] == [b'PROXY', b'TCP4', str(phone).encode(), str(host).encode()]
            and all(p.isdigit() and 1 <= int(p) <= 65535 for p in fields[4:]))


async def copy(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()


async def forward(reader, client, *, phone, host, backend, stop):
    upstream = None
    tasks = []
    try:
        header = await asyncio.wait_for(reader.readuntil(b'\r\n'), 3)
        if not allowed(header, phone, host) or stop.is_set():
            return
        response, upstream = await asyncio.wait_for(asyncio.open_connection(LOOPBACK, backend), 3)
        if stop.is_set():
            return
        tasks = [asyncio.create_task(copy(reader, upstream)), asyncio.create_task(copy(response, client)),
                 asyncio.create_task(stop.wait())]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    except (OSError, EOFError, asyncio.LimitOverrunError):
        pass
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if upstream:
            upstream.close()
        client.close()


async def probe(port, source, host):
    reader, writer = await asyncio.open_connection(LOOPBACK, port)
    try:
        writer.write(f'PROXY TCP4 {source} {host} 40000 8787\r\n'.encode() +
                     b'GET /api/v1/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
        return await asyncio.wait_for(reader.readline(), 3)
    except ConnectionResetError:
        return b''
    finally:
        writer.close()


def occupied(config):
    return '8787' in config.get('TCP', {}) or any(occupied(child) for child in config.get('Foreground', {}).values())


async def serve(phone, host, pidfd):
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        loop.add_signal_handler(sig, stop.set)
    loop.add_reader(pidfd, stop.set)
    handler = partial(forward, phone=phone, host=host, backend=8080, stop=stop)
    async with await asyncio.start_server(handler, LOOPBACK, 0) as guard:
        port = guard.sockets[0].getsockname()[1]
        if await probe(port, '192.0.2.1', host) or not (await probe(port, phone, host)).startswith(b'HTTP/1.1 401 '):
            raise SystemExit('Expected rejected peer and authenticated Relay on loopback. Not forwarding.')
        if stop.is_set():
            return
        print('Starting Pixel-only TCP 8787 for up to 90 minutes. Ctrl+C stops forwarding.', flush=True)
        child = await asyncio.create_subprocess_exec(TAILSCALE, 'serve', '--tcp=8787', '--proxy-protocol=1',
                                                     f'tcp://{LOOPBACK}:{port}', stdin=subprocess.DEVNULL)
        exited = asyncio.create_task(child.wait())
        stopping = asyncio.create_task(stop.wait())
        try:
            await asyncio.wait((exited, stopping), timeout=90 * 60, return_when=asyncio.FIRST_COMPLETED)
            if exited.done() and child.returncode and not stop.is_set():
                raise SystemExit('Tailscale Serve exited. Check the mapping and permissions.')
        finally:
            stop.set()
            loop.remove_reader(pidfd)
            guard.close()
            if child.returncode is None:
                child.terminate()
                try:
                    await asyncio.wait_for(child.wait(), 5)
                except TimeoutError:
                    child.kill()
                    await child.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--phone', type=IPv4Address, required=True, help='verified phone Tailscale IPv4')
    parser.add_argument('--backend-pid', type=int, required=True, help='PID of Relay on 127.0.0.1:8080')
    args = parser.parse_args()
    if os.geteuid() == 0 or args.backend_pid <= 1:
        parser.error('Run unprivileged and specify the Relay backend PID.')
    host = IPv4Address(subprocess.check_output([TAILSCALE, 'ip', '-4'], text=True).strip())
    if args.phone == host or args.phone not in TAILNET or host not in TAILNET:
        parser.error('Expected two distinct Tailscale IPv4 addresses.')
    pidfd = os.pidfd_open(args.backend_pid)
    try:
        status = json.loads(subprocess.check_output([TAILSCALE, 'serve', 'status', '--json']))
        if occupied(status):
            parser.error('Port 8787 already has a Serve mapping.')
        asyncio.run(serve(args.phone, host, pidfd))
    finally:
        os.close(pidfd)


if __name__ == '__main__':
    main()
