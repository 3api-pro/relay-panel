// Run "npm run setup" from a source checkout or release bundle.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, access, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { createServer } from 'node:net';
const root = fileURLToPath(new URL('../', import.meta.url));
const home = resolve(process.env.RELAY_HOME || join(homedir(), '.relay-panel'));
async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 12)) throw Error('需要 Node.js 22.12+ / Node.js 22.12+ required');
  const cli = process.env.npm_execpath;
  if (!cli || !existsSync(cli)) throw Error('请使用 npm run setup / Start with npm run setup');
  const port = Number(process.env.PORT || 7100);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('PORT 无效 / Invalid port');
  if (process.env.RP_DB || process.env.RP_SECRET_KEY || process.env.RP_DEPLOYMENT_MODE === 'saas')
    throw Error(
      '检测到已有部署参数，请使用原启动命令 / Existing deployment settings detected. Use the original launcher.',
    );
  await new Promise((ok, bad) => {
    const probe = createServer();
    probe.once('error', () => bad(Error('端口被占用，请设置 PORT / Port unavailable. Set PORT')));
    probe.listen(port, '127.0.0.1', () => probe.close(ok));
  });
  await mkdir(home, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32' && (await stat(home)).mode & 0o077)
    throw Error('请使用仅当前用户可访问的数据目录 / Choose a private RELAY_HOME');
  const key = join(home, 'master'),
    fresh = !existsSync(join(home, 'data', 'orchestrator-db'));
  if (!existsSync(key) && !fresh) throw Error('主密钥缺失，请恢复原文件 / Restore the original master key');
  if (process.argv.includes('--check')) {
    console.log('OK · Node.js / npm / 127.0.0.1:' + port + ' · ' + home);
    return;
  }
  const bundle = existsSync(join(root, 'release-manifest.json'));
  function npm(...args) {
    const { RP_ADMIN_PASSWORD, RP_ADMIN_EMAIL, ...env } = process.env;
    const r = spawnSync(process.execPath, [cli, ...args], { env, cwd: root, stdio: 'inherit' });
    if (r.status !== 0) throw Error('依赖安装或构建失败 / Install or build failed');
  }
  if (!existsSync(join(root, 'node_modules', 'fastify')) || process.argv.includes('--rebuild')) {
    npm('ci', bundle ? '--omit=dev' : '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund');
  }
  const main = join(root, 'packages/orchestrator/dist/system/supervisor.js');
  if (
    !bundle &&
    (!existsSync(main) ||
      !existsSync(join(root, 'packages/web/dist/index.html')) ||
      process.argv.includes('--rebuild'))
  )
    npm('run', 'build');
  await access(main);
  await access(join(root, 'packages/web/dist/index.html'));
  if (fresh || process.argv.includes('--bootstrap')) {
    let email = process.env.RP_ADMIN_EMAIL,
      password = process.env.RP_ADMIN_PASSWORD;
    if (!email || !password) {
      if (!process.stdin.isTTY)
        throw Error(
          '首次启动请用交互终端，或设置 RP_ADMIN_EMAIL 和 RP_ADMIN_PASSWORD / Initial administrator required',
        );
      const out = new Writable({
        write(_chunk, _enc, done) {
          done();
        },
      });
      const rl = createInterface({ input: process.stdin, output: out, terminal: true });
      try {
        process.stdout.write('管理员邮箱 / Admin email: ');
        email = (await rl.question('')).trim();
        process.stdout.write('\n管理员密码（隐藏，至少 12 位）/ Password (hidden, 12+ chars): ');
        password = await rl.question('');
        process.stdout.write('\n再次输入 / Confirm: ');
        if (password !== (await rl.question(''))) throw Error('密码不一致 / Passwords differ');
      } finally {
        rl.close();
        console.log();
      }
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.trim().length < 12 || password !== password.trim())
      throw Error('请检查邮箱与密码 / Invalid email or password');
    process.env.RP_ADMIN_EMAIL = email;
    process.env.RP_ADMIN_PASSWORD = password;
  }
  if (!existsSync(key)) await writeFile(key, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  const secret = await readFile(key, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(secret)) throw Error('主密钥损坏 / Invalid master key');
  process.chdir(home);
  Object.assign(process.env, {
    RP_HOST: '127.0.0.1',
    RP_DB: 'pglite:./data/orchestrator-db',
    RP_SECRET_KEY: secret,
    RP_BACKUP_INTERVAL_MS: process.env.RP_BACKUP_INTERVAL_MS ?? '86400000',
    RP_UPDATE_NPM_CLI: cli,
    RP_UPDATE_DIRECTORY: './data/panel-updates',
    RP_SITES_ROOT: join(home, 'sites'),
    RP_DEPLOYMENT_MODE: 'self-hosted',
    RP_SIGNUP_MODE: 'closed',
  });
  console.log('启动中 / Starting · http://127.0.0.1:' + port + ' · ' + home);
  await import('../packages/orchestrator/dist/system/supervisor.js');
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
