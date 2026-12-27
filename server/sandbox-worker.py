"""Fixed Phase 2A container payload. Never launch on the host or import project code."""
import errno
import os
from pathlib import Path
import resource
import socket
import sys
import time


def denied(operation, *errors):
    try:
        operation()
    except OSError as exc:
        if exc.errno in errors:
            return
        raise
    raise RuntimeError('unexpected access')


step, fixture, host_net = sys.argv[1:]
work = Path('/work')
assert Path.cwd() == work and os.getpid() == 1
assert os.getuid() == os.getgid() == 1000
status = dict(line.split(':', 1) for line in Path('/proc/self/status').read_text().splitlines())
assert int(status['NoNewPrivs']) == 1 and int(status['Seccomp']) == 2
assert all(int(status[key], 16) == 0 for key in ['CapEff', 'CapBnd', 'CapPrm', 'CapAmb'])
assert ':container_t:s0:c' in Path('/proc/self/attr/current').read_text()

# Inspect the network namespace without sending packets or doing a DNS lookup.
assert os.readlink('/proc/self/ns/net') != host_net
assert all(name == 'lo' for _, name in socket.if_nameindex())
assert not Path('/proc/net/route').read_text().splitlines()[1:]
assert not any(key.lower().endswith('_proxy') or key in
               {'SSH_AUTH_SOCK', 'RELAY_TOKEN', 'GITHUB_TOKEN', 'CONTAINER_HOST'} for key in os.environ)
for path in ['../sibling/private', '../source/.git/HEAD', '../secret', '.git', '/run/secrets',
             '/run/podman/podman.sock', '/run/docker.sock', '/run/user/1000/podman/podman.sock',
             '/run/dbus/system_bus_socket', '/dev/fuse', '/dev/dri',
             fixture + '/secret', fixture + '/source/.git/HEAD', fixture + '/sibling/private']:
    denied(Path(path).lstat, errno.ENOENT)
with socket.socket(socket.AF_UNIX) as client:
    denied(lambda: client.connect(fixture + '/host.sock'), errno.ENOENT)

cg = Path('/sys/fs/cgroup')
quota, period = map(int, (cg / 'cpu.max').read_text().split())
assert quota * 2 == period and period > 0
assert int((cg / 'pids.max').read_text()) == 32
assert int((cg / 'memory.max').read_text()) == 128 * 1024**2
assert int((cg / 'memory.swap.max').read_text()) <= 32 * 1024**2
assert resource.getrlimit(resource.RLIMIT_FSIZE) == (1048576, 1048576)
assert resource.getrlimit(resource.RLIMIT_CORE) == (0, 0)
mounts = {fields[4]: set(fields[5].split(',')) for fields in
          (line.split() for line in Path('/proc/self/mountinfo').read_text().splitlines())}
assert 'ro' in mounts['/']
for path in ['/tmp', '/work']:
    assert {'noexec', 'nodev', 'nosuid'} <= mounts[path]
tmp = os.statvfs('/tmp')
assert 0 < tmp.f_blocks * tmp.f_frsize <= 16 * 1024**2
with open('/tmp/private', 'xb') as scratch:  # must not survive recreation
    denied(lambda: scratch.truncate(1048577), errno.EFBIG)

number = work / 'number'
result = work / 'result'
assert number.read_text() == '21'
if step == 'write':
    assert 'rw' in mounts['/work']
    escape = work / 'escape'
    for target in ['../secret', fixture + '/secret']:
        escape.symlink_to(target)
        denied(escape.read_bytes, errno.ENOENT)
        escape.unlink()
        denied(lambda: os.link(target, escape), errno.ENOENT)
    with result.open('x') as output:
        output.write(str(2 * int(number.read_text())))
    assert result.read_text() == '42'
else:
    assert 'ro' in mounts['/work']
    denied(lambda: number.write_text('0'), errno.EROFS)
    denied(lambda: (work / 'new').touch(), errno.EROFS)
    if step == 'read':
        denied(result.lstat, errno.ENOENT)
    else:
        assert result.read_text() == '42'
if step in ('cancel', 'timeout', 'orphan'):
    Path('/tmp/ready').touch(exist_ok=False)
    time.sleep(60)  # longer than conmon's deadline even if the host test disappears
else:
    print('ok', step)
