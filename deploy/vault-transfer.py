import hashlib
import os
from pathlib import Path
import sys
import socket

sys.path.insert(0, str(Path(__file__).resolve().parent / 'lib'))
import paramiko

host, action, digest, *args = sys.argv[1:]
user, addr = host.split('@')
with paramiko.SSHClient() as client:
    client.load_host_keys('known_hosts')
    with socket.create_connection((addr, 22), timeout=15) as sock:
        client.connect(addr, username=user, sock=sock, key_filename='identity',
                       allow_agent=False, look_for_keys=False, timeout=20)
        transport = client.get_transport()
        transport.set_keepalive(10)
        channel = transport.open_session(timeout=20)
        channel.settimeout(90)
        command = action + ' ' + digest
        if action == 'put':
            with open(args[0], 'rb') as src:
                size = os.fstat(src.fileno()).st_size
                checksum = hashlib.file_digest(src, 'sha256').hexdigest()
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
                    if dst.tell() + len(chunk) > 128*1024*1024:
                        raise ValueError('Oversize')
                    dst.write(chunk)
        status = channel.recv_exit_status()
        sys.exit(10 if status == 1 and action == 'get' else status)
