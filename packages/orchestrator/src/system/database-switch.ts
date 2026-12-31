import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { makeDb } from '../db/client.js';
import { atomicJson } from './update-manager.js';
import type { Config } from '../config.js';
import { createHash } from 'node:crypto';
export function identity(password: string, mfa: string | null) {
  return createHash('sha256')
    .update(JSON.stringify([password, mfa]))
    .digest('hex');
}
export async function databaseSwitch(config: Config, dir: string) {
  const file = resolve(dir, 'database.json');
  let state = { current: '', previous: '', phase: 'idle', backupId: 0 };
  try {
    state = JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const url = (name: string) => {
    if (!name) return config.dbUrl;
    if (!/^recovery_[a-f0-9]{32}$/.test(name)) throw Error('Invalid target');
    if (config.dbUrl.startsWith('pglite:')) return 'pglite:' + resolve(config.backupDirectory, name, 'database');
    const d = new URL(config.dbUrl);
    d.pathname = '/' + name;
    d.searchParams.delete('database');
    d.searchParams.delete('dbname');
    return d.href;
  };
  const save = async (next: typeof state) => {
    await atomicJson(file, next);
    state = next;
  };
  let busy = false;
  return {
    get busy() {
      return busy;
    },
    status: () => state,
    async env() {
      if (!state.current) return {};
      const target = url(state.current);
      if (target.startsWith('pglite:')) await stat(resolve(target.slice(7), 'PG_VERSION'));
      return { RP_DB: target };
    },
    async start(
      input: { name: string; actor: string; fingerprint: string },
      ops: {
        backup(): Promise<number>;
        stop(): Promise<void>;
        boot(): Promise<void>;
        activate(): Promise<unknown>;
        resume(): Promise<unknown>;
        fatal(): void;
      },
    ) {
      if (busy || config.demo || config.backupExcludeTables.length || !input.name || input.name === state.current)
        throw Error('Unavailable');
      const target = url(input.name);
      busy = true;
      const prior = state;
      try {
        await save({ ...prior, phase: 'checking' });
      } catch (e) {
        busy = false;
        throw e;
      }
      setTimeout(async () => {
        let stopped = false,
          backupId = 0;
        try {
          if (target.startsWith('pglite:')) await stat(resolve(target.slice(7), 'PG_VERSION'));
          const candidate = await makeDb(target);
          try {
            const [root] = await candidate.query<{ password_hash: string; mfa_secret: string | null }>(
              "select password_hash,mfa_secret from operators where role='root' and status='active' and email=$1",
              [input.actor],
            );
            if (!root || identity(root.password_hash, root.mfa_secret) !== input.fingerprint)
              throw Error('Account changed');
            await candidate.exec('DELETE FROM sessions; DELETE FROM auth_tokens;');
          } finally {
            await candidate.close();
          }
          backupId = await ops.backup();
          if (!backupId) throw Error('Missing backup');
          await ops.stop();
          stopped = true;
          state = { current: input.name, previous: prior.current, phase: 'checking', backupId };
          await ops.boot();
          await save({ ...state, phase: 'active' });
          await ops.activate();
        } catch {
          try {
            if (stopped) await ops.stop();
            await save({ ...prior, backupId, phase: 'failed' });
            if (stopped) {
              await ops.boot();
              await ops.activate();
            } else await ops.resume();
          } catch {
            ops.fatal();
          }
        } finally {
          busy = false;
        }
      }, 250);
      return true;
    },
  };
}
