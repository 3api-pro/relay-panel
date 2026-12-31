import hashlib
import os
from pathlib import Path
import sys
import socket

sys.path.insert(0, str(Path(__file__).resolve().parent / 'lib'))
import paramiko

host, action, digest, *args = sys.argv[1:]
scope = os.environ.get('RP_ENGINE_SLOT', '')
if scope and scope not in ('1','2','3','4'):
    raise ValueError('Invalid engine slot')
user, addr = host.split('@')
def upload(index):
    with open(args[0], 'rb') as f:
        f.seek(index*4194304)
        data = f.read(4194304)
    for attempt in range(4):
        try:
            with paramiko.SSHClient() as c:
                c.load_host_keys('known_hosts')
                c.connect(addr, username=user, key_filename='identity', allow_agent=False, look_for_keys=False, timeout=20)
                with c.get_transport().open_session(timeout=20) as ch:
                    ch.settimeout(120)
                    ch.exec_command(f'engine{scope} part {digest} {size} {checksum} {index}')
                    prior = ch.makefile('rb').readline(66).strip()
                    if len(prior) != 64:
                        raise ValueError('Invalid response')
                    if prior != hashlib.sha256(data).hexdigest().encode():
                        ch.sendall(data)
                    ch.shutdown_write()
                    if ch.recv_exit_status() == 0:
                        return
        except (OSError, EOFError, paramiko.SSHException, ValueError):
            continue
    raise RuntimeError('Chunk failed')


with paramiko.SSHClient() as client:
    client.load_host_keys('known_hosts')
    with socket.create_connection((addr, 22), timeout=15) as sock:
        client.connect(addr, username=user, sock=sock, key_filename='identity',
                       allow_agent=False, look_for_keys=False, timeout=20)
        transport = client.get_transport()
        transport.set_keepalive(10)
        channel = transport.open_session(timeout=20)
        channel.settimeout(90)
        command = ('engine' + scope + ' ' if scope else '') + action + ' ' + digest
        if action == 'put':
            with open(args[0], 'rb') as src:
                size = os.fstat(src.fileno()).st_size
                checksum = hashlib.file_digest(src, 'sha256').hexdigest()
                if scope:
                    from concurrent.futures import ThreadPoolExecutor
                    channel.exec_command(f'engine{scope} begin {digest} {size} {checksum} 0')
                    channel.shutdown_write()
                    if channel.recv_exit_status():
                        raise RuntimeError('Cannot start upload')
                    with ThreadPoolExecutor(max_workers=4) as pool:
                        list(pool.map(upload, range((size+4194303)//4194304)))
                    channel = transport.open_session(timeout=20)
                    channel.exec_command(f'engine{scope} seal {digest} {size} {checksum} 0')
                    channel.shutdown_write()
                    sys.exit(channel.recv_exit_status())
                channel.exec_command(f'{command} {size} {checksum}')
                src.seek(0)
                while chunk := src.read(16384):
                    channel.sendall(chunk)
        else:
            channel.exec_command(command)
        channel.shutdown_write()
        if action == 'get':
            with open(args[0], 'xb') as dst:
                while chunk := channel.recv(65536):
                    if dst.tell() + len(chunk) > (1536 if scope else 128)*1024*1024:
                        raise ValueError('Oversize')
                    dst.write(chunk)
        status = channel.recv_exit_status()
        sys.exit(10 if status == 11 and action == 'get' else status)
