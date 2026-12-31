import json
import os
from pathlib import Path
import subprocess
import sys
import shutil
from unittest.mock import patch
import tempfile
import unittest
from convert import convert
from sync import REMOTE, digest, transfer


class Transfer(unittest.TestCase):
    def test_convert(self):
        data={'users':[dict(id=1,role=1,email='test@example.org',status=1,quota=500001,password='secret')],
              'usage':[dict(id=2,user_id=1,model_name='test',prompt_tokens=10,completion_tokens=7,quota=5,created_at=123)],
              'tokens':[{'key':'secret'}]}
        result=convert(data,'newapi')
        self.assertNotIn('secret',str(result))
        self.assertEqual(result['usage'][0]['input_tokens'],10)
        u=result['users'][0]
        self.assertEqual(u['balance'],'1.00000200')
        u['id']=3
        self.assertEqual(convert({'users':[u]},'sub2api')['users'][0]['quota'],500001)
        u['balance']='1.000001'
        with self.assertRaises(ValueError):convert({'users':[u]},'sub2api')
        data['users'][0]['role']=10
        with self.assertRaises(ValueError):convert(data,'newapi')

    @unittest.skipUnless(shutil.which('rsync'),'rsync required')
    def test_delta_transport(self):
        with tempfile.TemporaryDirectory() as home:
            root=Path(home)
            # Run both sides of rsync in a disposable home, without contacting SSH.
            ssh=root/'ssh'
            ssh.write_text("""#!/bin/sh
cd "$HOME" || exit 1
while [ "$1" != fixture ]; do [ "$#" -gt 0 ] || exit 2; shift; done
shift
exec sh -c "$*"
""")
            ssh.chmod(0o700)
            files=['.env','docker-compose.yml','newapi_data.tar','newapi_logs.tar']
            for path in files:(root/path).write_bytes(os.urandom(65536))
            with patch.dict(os.environ,HOME=home,PATH=home+os.pathsep+os.environ['PATH']):
                for phase,name in enumerate(['seed.json','manifest.json']):
                    with (root/files[-1]).open('ab') as f:f.write(b'delta')
                    report=root/name
                    report.write_text(json.dumps({'format':phase,'engine':'newapi','files':{k:digest(root/k) for k in files}}))
                    transfer(root,'fixture','demo',digest(report))
                    self.assertEqual(digest(root/'.relay-transfers'/'demo'/name),digest(report))

    def test_links(self):
        src=dict(users=[dict(id=i,role=1,status=1,email=str(i)+'@example.org',quota=0) for i in (1,2)],
                 channels=[dict(id=1,type=1,name='route',key='private')],
                 tokens=[dict(id=3,user_id=1,name='primary',key='private')],
                 plans=[dict(id=4,name='basic',currency='USD',price='10.00',days=30)],
                 subscriptions=[dict(id=5,user_id=1,plan_id=4,start=1,end=2,status='expired')],
                 bills=[dict(id=6,token_id=3,user_id=1,subscription_id=5,channel_id=1,currency='USD',amount='0.125',created_at=1,status='paid')])
        out=convert(src,'newapi')
        self.assertEqual(out['bills'][0]['tokens_ref'],out['tokens'][0]['source_ref'])
        self.assertEqual(out['bills'][0]['subscriptions_ref'],out['subscriptions'][0]['source_ref'])
        self.assertNotIn('private',str(out))
        src['bills'][0]['user_id']=2
        with self.assertRaises(ValueError):convert(src,'newapi')

    def test_publish(self):
        with tempfile.TemporaryDirectory() as home:
            job=Path(home)/'.relay-transfers'/'test'
            job.mkdir(parents=True)
            job.parent.chmod(0o700)
            job.chmod(0o700)
            archive=job/'data.tar'
            archive.write_bytes(b'ok')
            tmp=job/'incoming-manifest.json'
            tmp.write_text(json.dumps({'files':{'data.tar':digest(archive)}}))
            sha=digest(tmp)
            for value,success in [(b'partial',False),(b'ok',True)]:
                archive.write_bytes(value)
                proc=subprocess.run([sys.executable,'-c',REMOTE,'test'],env={**os.environ,'HOME':home},
                                    input=json.dumps(['manifest.json',sha]),text=True,capture_output=True)
                self.assertEqual(proc.returncode==0,success,proc.stderr)
                self.assertEqual((job/'manifest.json').exists(),success)


if __name__=='__main__':unittest.main()
