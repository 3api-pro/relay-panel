import { readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, like } from 'drizzle-orm';
import { sites, appSettings, operators } from '../db/schema.js';
import { saveState } from '../db/state.js';
import { addDaysStr, beijingTodayStr, type CrmDeps } from '../customers/service.js';
import { queueNotification } from '../notifications/service.js';
import { writeAudit } from '../audit.js';
import { round, date } from './books.js';
import { books, journal, journalKey, lockSite } from './book-store.js';
import { prefix, command, state, execute, overview } from './settlement.js';

export function parseRates(xml: string) {
  const day = date.parse(xml.match(/<Cube\s+time=['"]([\d-]+)['"]/)?.[1]);
  const entries = new Map<string, number>([['EUR', 1]]);
  for (const m of xml.matchAll(/<Cube\s+currency=['"]([A-Z]{3})['"]\s+rate=['"]([\d.]+)['"]/g)) {
    const n = Number(m[2]);
    if (!(n > 0 && n < 1e9)) throw new Error();
    entries.set(m[1]!, n);
  }
  const usd = entries.get('USD');
  if (!usd || usd < 0.1 || usd > 10 || entries.size < 3) throw new Error();
  entries.delete('USD');
  return { day, rates: [...entries].map(([currency, n]) => ({ currency, amount: round(usd / n) })) };
}
async function fetchRates() {
  const r = await fetch('https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml', {
    signal: AbortSignal.timeout(12000),
    redirect: 'error',
  });
  if (!r.ok) throw new Error();
  return parseRates(await r.text());
}
export async function automate(deps: CrmDeps, fx = fetchRates) {
  if (deps.config.demo) return;
  const db = deps.db,
    today = beijingTodayStr(),
    day = addDaysStr(today, -1);
  const prefs = await db.orm
    .select()
    .from(appSettings)
    .where(like(appSettings.key, prefix + '%'));
  let feed: ReturnType<typeof fetchRates> | undefined;
  for (const pref of prefs) {
    const id = Number(pref.key.slice(prefix.length));
    const sub = await state(db, id);
    if (!sub.owner || !(sub.config.fx || sub.config.inbox || sub.config.brief)) continue;
    const [site] = await db.orm
      .select()
      .from(sites)
      .where(and(eq(sites.id, id), eq(sites.status, 'active')));
    const [root] = await db.orm
      .select({ id: operators.id })
      .from(operators)
      .where(and(eq(operators.id, sub.owner), eq(operators.role, 'root'), eq(operators.status, 'active')));
    if (!site || !root) continue;
    const errors: string[] = [];
    if (sub.config.fx && sub.fxDay !== today)
      try {
        const { rates, day: asOf } = await (feed ??= fx());
        if (asOf > today || asOf < addDaysStr(today, -7)) throw new Error();
        await lockSite(db, id, async (tx) => {
          const live = await state(tx, id);
          if (
            !live.config.fx ||
            live.owner !== root.id ||
            live.fxDay === today ||
            live.closed.some((c) => asOf.startsWith(c.month))
          )
            return;
          const items = await journal(tx, id);
          const added = rates.filter(
            (r) =>
              r.amount > 0 &&
              !items.some(
                (i) =>
                  i.ref === 'ECB:' + asOf + ':' + r.currency ||
                  (i.kind === 'fx' && i.day === asOf && i.currency === r.currency),
              ),
          );
          for (const r of added)
            items.push({
              ...r,
              kind: 'fx',
              ref: 'ECB:' + asOf + ':' + r.currency,
              actor: 'system:ecb',
              rate: 1,
              day: asOf,
              time: Date.now(),
            });
          if (added.length) {
            await saveState(tx, journalKey(id), { items });
            await writeAudit(tx, {
              actor: 'system:ecb',
              siteId: id,
              action: 'settle.fx',
              payload: { asOf, count: added.length },
              ok: true,
            });
          }
          await saveState(tx, pref.key, { ...live, fxDay: asOf });
        });
      } catch {
        errors.push('ECB');
      }
    if (sub.config.inbox)
      try {
        const dir = process.env.RELAY_BILL_INBOX || join(deps.config.updateDirectory, 'bill-inbox');
        if (!dir || !/^[a-z0-9-]+$/.test(site.slug)) throw new Error();
        const file = join(dir, site.slug + '.json'),
          info = await lstat(file);
        if (!info.isFile() || info.size > 1048576) throw new Error();
        const c = command.parse({ op: 'import', rows: JSON.parse(await readFile(file, 'utf8')) });
        await execute(db, site, 'system:inbox', root.id, c, true);
      } catch {
        errors.push('JSON');
      }
    await lockSite(db, id, async (tx) => {
      const live = await state(tx, id);
      if (live.owner !== root.id) return;
      let dirty = live.error !== errors.join(', ');
      live.error = errors.join(', ');
      if (live.config.brief && live.last !== day) {
        const [b] = await books(tx, id, [day]);
        if (b) {
          const view = overview(live, day.slice(0, 7), [b]);
          const alert = view.alerts.length || b.profit === null || b.issues.includes('mismatch');
          await queueNotification(tx, deps.config, {
            operatorId: root.id,
            category: 'alerts',
            key: pref.key + '.' + day,
            subject: site.slug + (alert ? ' · 利润异常预警' : ' · 每日经营简报'),
            body:
              day +
              ' USD · 收入 ' +
              (b.charge ?? '待核') +
              ' · 成本 ' +
              (b.cost ?? '待核') +
              ' · 毛利 ' +
              (b.profit ?? '待核') +
              ' · 应收 ' +
              view.ar +
              ' · 应付 ' +
              view.ap +
              ' · 月净现金流 ' +
              view.net +
              ' · ' +
              b.issues.join(', '),
          });
          live.last = day;
          dirty = true;
        }
      }
      if (dirty) await saveState(tx, pref.key, live);
    });
  }
}
