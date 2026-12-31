"""Restricted SSH command for a single encrypted panel backup repository."""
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


def main():
    os.umask(0o077)
    os.nice(15)
    match = re.fullmatch(r'(put|get|commit) ([0-9a-f]{64})(?: ([0-9]{1,9}) ([0-9a-f]{64}))?', os.environ.get('SSH_ORIGINAL_COMMAND', ''))
    if not match:
        return 2
    action, digest, length, expected = match.groups()
    with (ROOT / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        obj = ROOT / (digest + '.rpb')
        if action == 'get':
            if not obj.is_file():
                return 1
            with obj.open('rb') as f:
                shutil.copyfileobj(f, sys.stdout.buffer)
            return 0
        if action == 'commit':
            if not obj.is_file():
                return 3
            obj.touch()
            prior = sorted((p for p in ROOT.glob('*.rpb') if p != obj), key=lambda p: p.stat().st_mtime, reverse=True)
            for old in prior[6:]:
                if re.fullmatch(r'[0-9a-f]{64}\.rpb', old.name):
                    old.unlink()
            return 0
        if obj.exists() or len(list(ROOT.glob('*.rpb'))) >= 10 or shutil.disk_usage(ROOT).free < 5 * 1024**3:
            return 4
        with tempfile.NamedTemporaryFile(dir=ROOT) as f:
            check = hashlib.sha256()
            size = 0
            while chunk := sys.stdin.buffer.read(65536):
                size += len(chunk)
                if size > LIMIT:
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
