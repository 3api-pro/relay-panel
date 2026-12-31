"""Build a verified updater archive from a clean checkout and its compiled files."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile


def git(*args):
    return subprocess.check_output(['git', *args])


def digest(data):
    return hashlib.sha256(data).hexdigest()


root = Path.cwd()
version = json.loads(Path('package.json').read_text())['version']
if sys.argv[1:] != ['v' + version] or git('status', '--porcelain').strip():
    sys.exit('Expected a clean tree and a tag matching package.json')
prefix = 'relay-panel-' + version + '/'
name = 'relay-panel-v' + version
out = root / 'dist'
out.mkdir(exist_ok=True)
source = out / (name + '-source.tar.gz')
bundle = out / (name + '-bundle.zip')
git('archive', '--format=tar.gz', '--prefix=' + prefix, '-o', str(source), 'HEAD')
paths = [Path(p.decode()) for p in git('ls-files', '-z').split(b'\0') if p]
paths += sorted(p for p in Path('packages').glob('*/dist/**/*') if p.is_file() and not p.name.endswith(('.d.ts', '.d.ts.map')))
files = {}
with zipfile.ZipFile(bundle, 'w', zipfile.ZIP_STORED) as archive:
    for path in paths:
        if path.is_symlink() or not path.resolve().is_relative_to(root) or any(
            part in {'.env', '.git', 'node_modules', 'data'} or part.endswith(('.p8', '.pem', '.key'))
            for part in path.parts
        ):
            sys.exit('Unexpected release path: ' + str(path))
        data = path.read_bytes()
        files[path.as_posix()] = digest(data)
        archive.writestr(zipfile.ZipInfo(prefix + path.as_posix()), data)
    manifest = dict(version=version, commit=git('rev-parse', 'HEAD').decode().strip(),
                    updateProtocol=1, files=files)
    archive.writestr(zipfile.ZipInfo(prefix + 'release-manifest.json'), json.dumps(manifest, sort_keys=True))
with tempfile.TemporaryDirectory() as tmp:
    subprocess.run(['node', '--input-type=module', '-e', """
        import { extractBundle, verifyBundle } from './packages/orchestrator/dist/system/update-package.js';
        const [zip, dest, version] = process.argv.slice(1);
        const files = await extractBundle(zip, dest, version);
        await verifyBundle(dest, process.cwd(), version, files);
    """, str(bundle), tmp, version], check=True)
(out / 'SHA256SUMS.txt').write_text(''.join(
    digest(p.read_bytes()) + '  ' + p.name + '\n' for p in (source, bundle)
))
