"""Send a warm seed, then a stopped export to the same SSH host and job. Retry with identical arguments."""
import argparse
import json
import re
import shlex
import subprocess
from pathlib import Path
from migrate import CONFIG, VOLUMES, digest, require

REMOTE = """
import os,sys,json,hashlib,fcntl,stat
from pathlib import Path
os.umask(0o077)
root=Path.home()/'.relay-transfers'
job=root/sys.argv[1]
for d in (root,job):
    d.mkdir(mode=0o700,exist_ok=True)
    if d.is_symlink() or d.stat().st_uid!=os.getuid() or d.stat().st_mode&0o077:sys.exit('Unsafe transfer directory')
lock=job/'.lock'
with lock.open('a') as f:
    fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
    if (job/'manifest.json').exists():sys.exit('Already finalized')
    print('READY',flush=True)
    line=sys.stdin.readline()
    if not line:sys.exit(1)
    name,sha=json.loads(line)
    report=job/('incoming-'+name)
    def verify(p,expected):
        if p.is_symlink() or not p.is_file():sys.exit('Missing file')
        with p.open('rb') as stream:
            if hashlib.file_digest(stream,'sha256').hexdigest()!=expected:sys.exit('Digest mismatch')
    verify(report,sha)
    for path,expected in json.loads(report.read_text())['files'].items():
        verify(job/path,expected)
    report.rename(job/name)
    print(job,sha,flush=True)
"""


def transfer(bundle, host, job, sha):
    require(re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}', host) and
            re.fullmatch('[a-z0-9][a-z0-9_-]{0,47}', job), 'Use SSH alias and safe job ID')
    name = 'manifest.json' if (bundle/'manifest.json').exists() else 'seed.json'
    report = bundle/name
    require(not report.is_symlink() and digest(report) == sha, 'Check source digest')
    meta = json.loads(report.read_text())
    require(meta['format'] == int(name == 'manifest.json'), 'Wrong phase')
    paths = CONFIG + [v+'.tar' for v in VOLUMES[meta['engine']]]
    require(set(meta['files']) == set(paths), 'Unexpected filenames')
    ssh = ['ssh','-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oForwardAgent=no']
    dest = host+':.relay-transfers/'+job+'/'
    with subprocess.Popen([*ssh,host,'python3 -c '+shlex.quote(REMOTE)+' '+job],
                          stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as proc:
        require(proc.stdout.readline().strip() == 'READY', 'Remote unavailable or completed')
        base = ['rsync','--partial-dir=.partial','--checksum','--no-whole-file','--chmod=u=rw,go=',
                '--stats','-e',' '.join(ssh)]
        for path in paths:
            require(not (bundle/path).is_symlink() and (bundle/path).is_file(),'Invalid file')
        subprocess.run([*base,*[str(bundle/p) for p in paths],dest],check=True)
        subprocess.run([*base,str(report),dest+'incoming-'+name],check=True)
        proc.stdin.write(json.dumps([name,sha])+'\n')
        proc.stdin.flush()
        print(proc.stdout.read())
        require(proc.wait()==0,'Remote verification failed')


if __name__ == '__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle',type=Path)
    parser.add_argument('host',help='Trusted SSH alias, Python 3.11+ and rsync required')
    parser.add_argument('job')
    parser.add_argument('sha256')
    args=parser.parse_args()
    transfer(args.bundle.resolve(),args.host,args.job,args.sha256)
