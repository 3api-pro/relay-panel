import hashlib
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest


@unittest.skipIf(os.name == 'nt', 'Linux receiver')
class Vault(unittest.TestCase):
    def test_resume_and_namespace(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'engine1').mkdir()
            (root/'objects').mkdir()
            data = b'x' * 4194304 + b'last'
            sha = hashlib.sha256(data).hexdigest()
            key = 'a'*64
            def run(action, index=0, body=b''):
                command = f'engine1 {action} {key} {len(data)} {sha} {index}'
                return subprocess.run([sys.executable, '-c',
                    "import vault,sys;vault.ROOT=vault.Path(sys.argv[1])/'objects';sys.exit(vault.main())", folder],
                    cwd=Path(__file__).parent, input=body, capture_output=True,
                    env={**os.environ,'SSH_ORIGINAL_COMMAND':command, 'PYTHONDONTWRITEBYTECODE':'1'})
            self.assertEqual(run('begin').returncode,0)
            self.assertNotEqual(run('part',1,b'oversize').returncode,0)
            self.assertEqual(run('part',1,b'last').returncode,0)
            self.assertNotEqual(run('seal').returncode,0)
            self.assertEqual(run('begin').returncode,0)
            self.assertEqual(run('part',1).stdout.strip(),hashlib.sha256(b'last').hexdigest().encode())
            self.assertEqual(run('part',0,data[:-4]).returncode,0)
            self.assertEqual(run('seal').returncode,0)
            self.assertEqual((root/'engine1'/(key+'.rpb')).read_bytes(),data)
            self.assertFalse(any((root/'objects').iterdir()))
