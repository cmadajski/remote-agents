"""One Phase 2D request per isolated container exec. Never run on the host."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import resource
import socket
import stat
import subprocess
import sys


REQUEST_LIMIT = 128 * 1024
TEXT_LIMIT = 16384


def require(condition):
    if not condition:
        raise ValueError


def check_runtime(mode, host_net):
    require(mode in ('ro', 'rw', 'test') and re.fullmatch(r'net:\[[0-9]+\]', host_net))
    require(sys.version_info[:2] == (3, 13) and sys.flags.isolated and sys.flags.no_site
            and sys.flags.dont_write_bytecode)
    require(os.getcwd() == '/work' and os.getuid() == os.geteuid() == os.getgid() == os.getegid() == 1000)
    status = dict(line.split(':', 1) for line in Path('/proc/self/status').read_text().splitlines())
    require(int(status['NoNewPrivs']) == 1 and int(status['Seccomp']) == 2)
    require(all(int(status[key], 16) == 0 for key in ('CapInh', 'CapEff', 'CapBnd', 'CapPrm', 'CapAmb')))
    require(':container_t:s0:c' in Path('/proc/self/attr/current').read_text())
    require(os.readlink('/proc/self/ns/net') != host_net)
    require(all(name == 'lo' for _, name in socket.if_nameindex()))
    require(not Path('/proc/net/route').read_text().splitlines()[1:])
    require(not any(key.lower().endswith('_proxy') or key in
                    {'SSH_AUTH_SOCK', 'RELAY_TOKEN', 'GITHUB_TOKEN', 'CONTAINER_HOST'} for key in os.environ))

    for path in ('/work/.git', '/run/secrets', '/run/podman/podman.sock', '/run/docker.sock',
                 '/run/user/1000/podman/podman.sock', '/run/dbus/system_bus_socket', '/dev/fuse', '/dev/dri'):
        try:
            os.lstat(path)
        except FileNotFoundError:
            continue
        raise ValueError

    cg = Path('/sys/fs/cgroup')
    quota, period = map(int, (cg / 'cpu.max').read_text().split())
    require(quota * 2 == period and period > 0)
    require(int((cg / 'pids.max').read_text()) == 32)
    require(int((cg / 'memory.max').read_text()) == 128 * 1024**2)
    require(int((cg / 'memory.swap.max').read_text()) <= 32 * 1024**2)
    require(resource.getrlimit(resource.RLIMIT_FSIZE) == (1048576, 1048576))
    require(resource.getrlimit(resource.RLIMIT_CORE) == (0, 0))
    mounts = {fields[4]: set(fields[5].split(',')) for fields in
              (line.split() for line in Path('/proc/self/mountinfo').read_text().splitlines())}
    require('ro' in mounts['/'] and ('rw' if mode == 'rw' else 'ro') in mounts['/work'])
    require(not any(path.startswith('/work/') for path in mounts))
    for path in ('/tmp', '/work'):
        require({'noexec', 'nodev', 'nosuid'} <= mounts[path])
    tmp = os.statvfs('/tmp')
    require(0 < tmp.f_blocks * tmp.f_frsize <= 16 * 1024**2)


def unique_object(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs))
    return obj


@contextmanager
def directory(parts):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open('/work', flags)
    try:
        for part in parts:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def read_current(parent, name):
    try:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return None, 0o600
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == 1000)
    require(not info.st_mode & (stat.S_ISUID | stat.S_ISGID) and info.st_size <= TEXT_LIMIT)
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(fd, 'rb') as source:
        require(os.path.samestat(info, os.fstat(fd)))
        data = source.read(TEXT_LIMIT + 1)
    require(len(data) == info.st_size and b'\0' not in data)
    return data.decode('utf-8'), 0o600 | (info.st_mode & stat.S_IXUSR)


def replace_file(parent, name, data, mode):
    temp = '.relay-' + os.urandom(16).hex()
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    try:
        with os.fdopen(fd, 'wb') as output:
            output.write(data)
            output.flush()
            os.fchmod(fd, mode)
            os.fsync(fd)
        os.replace(temp, name, src_dir_fd=parent, dst_dir_fd=parent)
    except Exception:
        os.unlink(temp, dir_fd=parent)
        raise


def run_tests():
    # Python 3.13 unittest exits nonzero on empty discovery. The host must
    # tear down the entire container after this last operation, even on timeout.
    try:
        with directory(['tests']):
            result = subprocess.run(
                ['/usr/local/bin/python3', '-I', '-B', '-S', '-m', 'unittest', 'discover', '-s', 'tests'],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                env={}, timeout=5)
        if result.returncode == 0:
            return True, 'passed'
    except (OSError, subprocess.TimeoutExpired):
        pass
    return False, 'failed'


def main():
    mode, host_net = sys.argv[1:]
    check_runtime(mode, host_net)
    raw = sys.stdin.buffer.read(REQUEST_LIMIT)
    require(len(raw) < REQUEST_LIMIT)
    request = json.loads(raw.decode('utf-8'), object_pairs_hook=unique_object)
    require(isinstance(request, dict) and request.keys() == {'name', 'args'})
    name, args = request['name'], request['args']
    require(isinstance(args, dict))
    if name == 'probe':
        require(not args)
        return True, 'ready'
    if mode == 'test':
        require(name == 'project_test' and not args)
        return run_tests()
    if name == 'project_write':
        require(mode == 'rw' and args.keys() == {'path', 'content'})
        require(isinstance(args['content'], str))
        data = args['content'].encode('utf-8')
        require(len(data) <= TEXT_LIMIT and b'\0' not in data)
    else:
        require(name == 'project_read' and args.keys() == {'path'})

    path = args['path']
    require(isinstance(path, str) and len(path) <= 256)
    parts = path.split('/')
    require(1 <= len(parts) <= 16)
    require(all(re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}', part) for part in parts))
    # The host serializes requests under the workspace lease. No project code
    # runs between validating the old file and replacing its directory entry.
    with directory(parts[:-1]) as parent:
        text, permissions = read_current(parent, parts[-1])
        if name == 'project_read':
            require(text is not None)
            return True, text
        replace_file(parent, parts[-1], data, permissions)
        return True, 'written'


try:
    ok, text = main()
except Exception:
    ok, text = False, 'rejected'
sys.stdout.write(json.dumps({'ok': ok, 'text': text}, separators=(',', ':')))
