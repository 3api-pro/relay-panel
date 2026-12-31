import { state } from './settlement.js';
import { books, journal, clientFor, collectDay } from './book-store.js';
import { closeDay, type Posting } from './books.js';
import type { SiteRow } from '../db/schema.js';
import type { CrmDeps } from '../customers/service.js';
export async function period(deps: CrmDeps, site: SiteRow, days: string[], compact = false) {
  const { config, db } = deps;
  const items = await journal(db, site.id);
  let rows = await books(db, site.id, days, compact);
  if (config.demo) {
    const client = await clientFor(deps, site);
    rows = [];
    for (const day of days) {
      const raw = await collectDay(client, site, day, []);
      const base = { actor: 'demo', day, rate: 1, time: Date.now(), currency: 'USD' };
      const sample: Posting[] =
        site.engine === 'newapi'
          ? raw.parts.map((p) => ({
              ...base,
              kind: 'purchase',
              ref: day + '-' + p.channel,
              channel: p.channel,
              amount: 0.7,
            }))
          : [];
      const booked = closeDay(raw, sample, site.engine);
      sample.push({
        ...base,
        kind: 'statement',
        ref: 'demo-' + day,
        amount: (booked.charge ?? 0) + (day.endsWith('01') ? 1 : 0),
        cost: booked.cost ?? 0,
      });
      items.push(...sample);
      rows.push(closeDay(raw, sample, site.engine));
    }
  }
  const financial = await state(db, site.id);
  if (config.demo && days.length) {
    const day = days[0]!;
    financial.debts.push(
      { ref: 'DEMO-AR', day, due: day, amount: 100, side: 'ar', party: 'Acme' },
      { ref: 'DEMO-AP', day, due: day, amount: 40, side: 'ap', party: 'Upstream' },
    );
    financial.payments.push(
      { ref: 'DEMO-1', invoice: 'DEMO-AR', day, amount: 75 },
      { ref: 'DEMO-2', invoice: 'DEMO-AP', day, amount: 30 },
    );
    items.push({
      kind: 'fx',
      day,
      rate: 1,
      time: Date.now(),
      ref: 'sample',
      currency: 'CNY',
      amount: 0.14,
      actor: 'demo',
    });
  }
  return { items, rows, financial };
}
