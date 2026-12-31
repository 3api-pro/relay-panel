import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
const file = resolve('deploy/.env.quick');
function compose(...args) {
  const result = spawnSync('docker', ['compose', ...args], { stdio: 'inherit' });
  if (result.status !== 0)
    throw Error('Docker Compose unavailable or deployment failed / 请检查 Docker Compose 与运行日志');
}
compose('version');
if (!existsSync(file)) {
  const email = process.env.RP_ADMIN_EMAIL || 'admin@localhost.test';
  if (!/^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9.-]+\.[A-Za-z]+$/.test(email)) throw Error('Invalid admin email');
  writeFileSync(
    file,
    'RP_ADMIN_EMAIL=' +
      email +
      '\nRP_ADMIN_PASSWORD=' +
      randomBytes(24).toString('hex') +
      '\nRP_SECRET_KEY=' +
      randomBytes(32).toString('hex') +
      '\n',
    { flag: 'wx', mode: 0o600 },
  );
}
for (const key of ['RP_ADMIN_PASSWORD', 'RP_ADMIN_EMAIL', 'RP_SECRET_KEY']) delete process.env[key];
const base = ['--env-file', file, '-f', 'deploy/compose.quick.yml'];
compose(...base, 'config', '--quiet');
compose(...base, 'up', '-d', '--build', '--wait', '--wait-timeout', '180');
console.log(
  'http://127.0.0.1:' +
    (process.env.RP_PORT || 7100) +
    ' · 初始账号与加密密钥请妥善保管 / Keep credentials and encryption key safe: ' +
    file,
);
