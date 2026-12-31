import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
const file = resolve('deploy/.env.quick');
function compose(...args) {
  const result = spawnSync('docker', ['compose', ...args], { stdio: 'inherit' });
  if (result.status !== 0)
    throw Error('Docker Compose unavailable or deployment failed / 请检查 Docker Compose 与运行日志');
}
const log = resolve('deploy/.env.quick.results');
function report() {
  const results = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
  const ready = results.filter((x) => x.endsWith(' ready')).length;
  console.log(
    JSON.stringify({
      firstReadyAttempt: ready ? results.findIndex((x) => x.endsWith(' ready')) + 1 : null,
      last30Attempts: results.slice(-30).length,
      last30Ready: results.slice(-30).filter((x) => x.endsWith(' ready')).length,
      failuresByStep: Object.fromEntries(
        ['docker', 'daemon', 'configuration', 'build', 'http'].map((step) => [
          step,
          results.filter((x) => x.endsWith(' ' + step + ' failed')).length,
        ]),
      ),
      attempts: results.length,
      ready,
      successRate: results.length ? ready / results.length : null,
    }),
  );
}
if (process.argv.includes('--stats')) {
  report();
  process.exit(0);
}
let ready = false,
  step = 'docker';
process.on('exit', () => {
  try {
    appendFileSync(log, new Date().toISOString() + (ready ? ' ready' : ' ' + step + ' failed') + '\n', {
      mode: 0o600,
    });
    if (!ready)
      console.warn(
        '3API · ' + step + ' · https://github.com/3api-pro/relay-panel/issues/new?template=install.yml',
      );
    report();
  } catch {
    console.warn('Local installation statistics unavailable');
  }
});
compose('version');
step = 'daemon';
if (spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'ignore' }).status !== 0)
  throw Error('Docker daemon unavailable / 请先启动 Docker 并确认当前用户有权限');
if (
  process.env.RP_PORT &&
  (!/^\d+$/.test(process.env.RP_PORT) || +process.env.RP_PORT < 1 || +process.env.RP_PORT > 65535)
)
  throw Error('Invalid RP_PORT / 端口必须在 1–65535 之间');
step = 'configuration';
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
      '\nRP_BACKUP_KEY=' +
      randomBytes(32).toString('hex') +
      '\n',
    { flag: 'wx', mode: 0o600 },
  );
}
for (const key of ['RP_ADMIN_PASSWORD', 'RP_ADMIN_EMAIL', 'RP_SECRET_KEY']) delete process.env[key];
const base = ['--env-file', file, '-f', 'deploy/compose.quick.yml'];
compose(...base, 'config', '--quiet');
step = 'build';
compose(...base, 'up', '-d', '--build', '--wait', '--wait-timeout', '180');
step = 'http';
const response = await fetch('http://127.0.0.1:' + (process.env.RP_PORT || 7100) + '/readyz', {
  redirect: 'error',
  signal: AbortSignal.timeout(10000),
});
if (!response.ok) throw Error('Readiness check failed / 服务尚未就绪');
await response.body?.cancel();
ready = true;
console.log(
  'http://127.0.0.1:' +
    (process.env.RP_PORT || 7100) +
    ' · 初始账号与加密密钥请妥善保管 / Keep credentials and encryption key safe: ' +
    file,
);

console.log('3API Relay Panel · '+ 'http://127.0.0.1:'+(process.env.RP_PORT||7100)+'/login')
console.log('接入首个站点 / Connect your first site · http://127.0.0.1:'+(process.env.RP_PORT||7100)+'/sites?adopt=1')
console.log('安装反馈 / Installation feedback · https://github.com/3api-pro/relay-panel/issues/new?template=install.yml')

console.log('自愿匿名确认安装 / Optional installation confirmation · https://panel.3api.pro/welcome?installed=1')
