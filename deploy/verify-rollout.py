"""Exercise the two verified bundles on the same disposable database. Never read live settings."""
from pathlib import Path
from tempfile import TemporaryDirectory
import http.cookiejar
import json
import os
import secrets
import socket
import subprocess
import sys
import time
import urllib.request

old, new = map(lambda s: Path(s).resolve(strict=True),sys.argv[1:])
with TemporaryDirectory() as temp:
    root=Path(temp)
    copies=[]
    for i, archive in enumerate([old,new]):
        dest=root/str(i)
        version=archive.name.removeprefix('relay-panel-v').removesuffix('-bundle.zip')
        subprocess.run(['node','--input-type=module','-e',"""
            import {extractBundle, verifyBundle} from './packages/orchestrator/dist/system/update-package.js'
            const [file, dest, version] = process.argv.slice(1)
            const files = await extractBundle(file,dest,version)
            await verifyBundle(dest,process.cwd(),version,files)
        """,str(archive),str(dest),version],check=True)
        subprocess.run(['npm','ci','--omit=dev','--ignore-scripts','--no-fund','--no-audit'],cwd=dest,check=True)
        copies.append(dest)
    secret=secrets.token_hex(32)
    login={'email':'check@rollout.test','password':secrets.token_hex(20)}
    for index in (0,1,0,1):
        folder=copies[index]
        version=json.loads((folder/'package.json').read_text())['version']
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0))
            port=sock.getsockname()[1]
        env={'PATH':os.environ['PATH'],'HOME':temp,'RP_HOST':'127.0.0.1','PORT':str(port),
             'RP_LOCAL_PROVISION_ENABLED':'0','RP_DB':'pglite:./db','RP_SECRET_KEY':secret,
             'RP_WEB_DIST':str(folder/'packages/web/dist')}
        if not (root/'db').exists():
            env.update(RP_ADMIN_EMAIL=login['email'],RP_ADMIN_PASSWORD=login['password'])
        proc=subprocess.Popen(['node',folder/'packages/orchestrator/dist/index.js'],env=env,cwd=temp,stdout=subprocess.DEVNULL)
        try:
            api=urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
            def request(path, data=None, method=None):
                return json.load(api.open(urllib.request.Request('http://127.0.0.1:'+str(port)+path,
                    method=method,data=json.dumps(data).encode() if data is not None else None,
                    headers={'Content-Type':'application/json'}),timeout=60))
            for n in range(180):
                if proc.poll() is not None:raise RuntimeError('Server exited')
                try:
                    if request('/readyz')['ok']:break
                except OSError:pass
                time.sleep(.25)
            request('/api/auth/login',login)
            assert request('/api/auth/me')['role']=='root'
            path='/api/auth/dashboard/own'
            layout={'order':['grid','stats','alerts','operations'],'pin':'rollout','stats':True,'grid':True,'alerts':True,'operations':False,'interval':30}
            if not (root/'initialized').exists():
                request(path,layout,'PUT')
                assert request('/api/admin/operations/backup',{})['status']=='success'
                (root/'initialized').touch()
            assert request(path)['layout']==layout
            assert request('/api/admin/operations/backups')['backups'][0]['status']=='succeeded'
            print('Login, preference and backup continuity OK',version,flush=True)
        finally:
            proc.terminate()
            proc.wait(timeout=60)
