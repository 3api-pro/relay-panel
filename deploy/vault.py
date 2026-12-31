"""Restricted SSH command for isolated encrypted backup repositories."""
import hashlib
import fcntl
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

LIMIT = 128 * 1024 * 1024
ROOT = Path('/var/lib/relayvault/objects')


BLOCK = 4 * 1024**2


def piece(root, request, limit):
    mode, digest, length, checksum, index = request.groups()
    size, offset = int(length), int(index) * BLOCK
    if not 32 < size <= limit or offset >= size:
        return 5
    archive = root / (digest + '.rpb')
    staging = root / '.partial'
    tag = root / '.checksum'
    with (root / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if archive.exists() or len(list(root.glob('*.rpb'))) >= 3 or shutil.disk_usage(root).free < 8 * 1024**3 + limit:
            return 4
        if mode == 'begin':
            if not tag.exists() or tag.read_text() != checksum or not staging.exists() or staging.stat().st_size != size:
                staging.unlink(missing_ok=True)
                with staging.open('xb') as f:
                    f.truncate(size)
                tag.write_text(checksum)
            return 0
        if not tag.exists() or tag.read_text() != checksum or staging.stat().st_size != size:
            return 6
        if mode == 'seal':
            with staging.open('rb') as f:
                if hashlib.file_digest(f, 'sha256').hexdigest() != checksum:
                    return 6
                os.fsync(f.fileno())
            staging.rename(archive)
            tag.unlink()
            return 0
        count = min(BLOCK, size-offset)
        with staging.open('r+b') as f:
            f.seek(offset)
            print(hashlib.sha256(f.read(count)).hexdigest(), flush=True)
            fcntl.flock(lock, fcntl.LOCK_UN)
            data = sys.stdin.buffer.read(count+1)
            if not data:
                return 0
            if len(data) != count:
                return 6
            fcntl.flock(lock, fcntl.LOCK_EX)
            if not staging.exists() or not os.path.samestat(os.fstat(f.fileno()), staging.stat()):
                return 6
            f.seek(offset)
            f.write(data)
            f.flush()
            return 0


def main():
    os.umask(0o077)
    os.nice(15)
    command = os.environ.get('SSH_ORIGINAL_COMMAND', '')
    scope = re.fullmatch(r'engine([1-4]) (.+)', command)
    root = ROOT if not scope else ROOT.parent / ('engine' + scope[1])
    limit = LIMIT if not scope else 1536 * 1024**2
    if scope:
        parts = re.fullmatch(r'(begin|part|seal) ([0-9a-f]{64}) ([0-9]{1,10}) ([0-9a-f]{64}) ([0-9]{1,3})',scope[2])
        if parts:
            return piece(root, parts, limit)
    match = re.fullmatch(r'(put|get|commit) ([0-9a-f]{64})(?: ([0-9]{1,10}) ([0-9a-f]{64}))?', scope[2] if scope else command)
    if not match:
        return 2
    action, digest, length, expected = match.groups()
    with (root / '.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 7
        obj = root / (digest + '.rpb')
        if action == 'get':
            if not obj.is_file():
                return 11
            with obj.open('rb') as f:
                # An open inode stays readable even when retention removes its name.
                fcntl.flock(lock, fcntl.LOCK_UN)
                shutil.copyfileobj(f, sys.stdout.buffer)
            return 0
        if action == 'commit':
            if not obj.is_file():
                return 3
            obj.touch()
            prior = sorted((p for p in root.glob('*.rpb') if p != obj), key=lambda p: p.stat().st_mtime, reverse=True)
            for old in prior[1 if scope else 6:]:
                if re.fullmatch(r'[0-9a-f]{64}\.rpb', old.name):
                    old.unlink()
            return 0
        if obj.exists() or len(list(root.glob('*.rpb'))) >= (3 if scope else 10) or shutil.disk_usage(root).free < 8 * 1024**3 + limit:
            return 4
        with tempfile.NamedTemporaryFile(dir=root) as f:
            check = hashlib.sha256()
            size = 0
            while chunk := sys.stdin.buffer.read(65536):
                size += len(chunk)
                if size > limit:
                    return 5
                check.update(chunk)
                f.write(chunk)
            if size <= 32 or str(size) != length or check.hexdigest() != expected:
                return 6
            f.flush()
            os.fsync(f.fileno())
            os.link(f.name, obj)
    return 0


if __name__ == '__main__':
    sys.exit(main())
